import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

const workerPath = fileURLToPath(new URL("../dist/dbWorker.js", import.meta.url));

function parseArgs(argv) {
  let rows = 100_000_000;
  let dbPath = path.resolve(".bench/huge.sqlite");
  let keep = false;
  for (const arg of argv) {
    if (arg === "--keep") keep = true;
    else if (arg.startsWith("--path=")) dbPath = path.resolve(arg.slice("--path=".length));
    else if (arg.startsWith("--rows=")) rows = Number(arg.slice("--rows=".length));
    else if (/^\d+$/.test(arg)) rows = Number(arg);
  }
  if (!Number.isSafeInteger(rows) || rows < 1) {
    throw new Error(`行数が不正です: ${rows}`);
  }
  return { rows, dbPath, keep };
}

function formatMs(ms) {
  if (ms >= 1000) return `${(ms / 1000).toFixed(2)} 秒 (${Math.round(ms).toLocaleString("ja-JP")} ms)`;
  return `${ms.toFixed(1)} ms`;
}

function formatBytes(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = units[0];
  for (const next of units) {
    unit = next;
    if (value < 1024) break;
    value /= 1024;
  }
  return `${value.toFixed(2)} ${unit}`;
}

function removeDbFiles(dbPath) {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) {
    fs.rmSync(`${dbPath}${suffix}`, { force: true });
  }
}

function createHugeDatabase(rows, dbPath) {
  const parent = path.dirname(dbPath);
  fs.mkdirSync(parent, { recursive: true });
  const tempDir = path.join(parent, "tmp");
  fs.mkdirSync(tempDir, { recursive: true });
  // SQLite の一時ファイルが容量の小さい /tmp を圧迫しないようにする
  process.env.SQLITE_TMPDIR = tempDir;
  process.env.TMPDIR = tempDir;

  removeDbFiles(dbPath);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = OFF;
    PRAGMA synchronous = OFF;
    PRAGMA temp_store = FILE;
    PRAGMA cache_size = -131072;
    PRAGMA locking_mode = EXCLUSIVE;

    CREATE TABLE big (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      category INTEGER NOT NULL,
      value REAL NOT NULL,
      note TEXT
    );
    CREATE TABLE digits(d INTEGER PRIMARY KEY);
    INSERT INTO digits VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
  `);

  // 1 バッチ 1,000 万行。digits を高い桁から並べることで id 昇順に挿入する
  // (rowid 昇順の追記になり、巨大でも高速に構築できる)。
  const batchSize = 10_000_000;
  const insertSqlFor = (base) => `
    INSERT INTO big(id, name, category, value, note)
    SELECT
      ${base} + 1 + off,
      'item ' || (${base} + 1 + off),
      (${base} + off) % 17,
      (${base} + off) * 0.25,
      CASE WHEN (${base} + off) % 1000 = 0 THEN 'note-' || (${base} + off) ELSE NULL END
    FROM (
      SELECT d0.d + 10*d1.d + 100*d2.d + 1000*d3.d + 10000*d4.d
             + 100000*d5.d + 1000000*d6.d AS off
      FROM digits d6, digits d5, digits d4, digits d3, digits d2, digits d1, digits d0
      LIMIT ?
    )
  `;
  const totalStart = performance.now();

  for (let base = 0; base < rows; base += batchSize) {
    const count = Math.min(batchSize, rows - base);
    const start = performance.now();
    // base はループ内の安全な整数。SQL に整数リテラルとして埋め込み、
    // 数値が REAL 扱いになって "item 1.0" のようになるのを避ける。
    db.prepare(insertSqlFor(base)).run(count);
    const elapsed = performance.now() - start;
    const done = Math.min(base + count, rows);
    console.log(
      `  insert ${done.toLocaleString("ja-JP")} / ${rows.toLocaleString("ja-JP")} rows ` +
        `(${formatMs(elapsed)})`
    );
  }

  const indexStart = performance.now();
  db.exec("CREATE INDEX idx_big_category ON big(category)");
  console.log(`  create index idx_big_category (${formatMs(performance.now() - indexStart)})`);

  db.exec("DROP TABLE digits");
  db.close();
  fs.rmSync(tempDir, { recursive: true, force: true });

  const size = fs.statSync(dbPath).size;
  console.log(
    `  generated ${rows.toLocaleString("ja-JP")} rows, ${formatBytes(size)} ` +
      `in ${formatMs(performance.now() - totalStart)}`
  );
  return size;
}

function startWorker(dbPath) {
  const worker = new Worker(workerPath, { workerData: { dbPath } });
  const pending = new Map();
  let nextId = 1;
  worker.on("message", (message) => {
    const call = pending.get(message.id);
    if (!call) return;
    pending.delete(message.id);
    if (message.ok) call.resolve(message.result);
    else call.reject(new Error(message.error));
  });
  worker.on("error", (error) => {
    for (const call of pending.values()) call.reject(error);
    pending.clear();
  });

  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, method, params });
    });

  const close = async () => {
    worker.postMessage({ id: 0, method: "shutdown" });
    await new Promise((resolve) => worker.once("exit", resolve));
  };

  return { call, close };
}

async function main() {
  const { rows, dbPath, keep } = parseArgs(process.argv.slice(2));
  console.log(`=== huge SQLite benchmark: ${rows.toLocaleString("ja-JP")} rows ===`);
  console.log(`db: ${dbPath}`);
  console.log("generating...");
  const sizeBytes = createHugeDatabase(rows, dbPath);

  const results = [];
  const run = async (label, fn, note = "") => {
    const started = performance.now();
    const value = await fn();
    const elapsed = performance.now() - started;
    results.push({ label, elapsed, note });
    console.log(`- ${label}: ${formatMs(elapsed)}${note ? ` — ${note}` : ""}`);
    return value;
  };

  const openedAt = performance.now();
  const { call, close } = startWorker(dbPath);
  const schema = await call("getSchema");
  const openMs = performance.now() - openedAt;
  results.push({
    label: "ワーカー起動 + スキーマ取得",
    elapsed: openMs,
    note: `SQLite ${schema.sqliteVersion}, ${schema.objects.length} objects`,
  });
  console.log(`- ワーカー起動 + スキーマ取得: ${formatMs(openMs)}`);

  try {
    const firstPage = await run(
      "初回ページ (200 行, page=1)",
      () => call("getPage", { table: "big", page: 1, pageSize: 200 }),
      "server query time"
    );
    if (firstPage.rows.length !== 200 || !firstPage.hasMore) {
      throw new Error("unexpected first page result");
    }
    results[results.length - 1].note =
      `rows=${firstPage.rows.length}, query=${firstPage.durationMs.toFixed(1)} ms`;

    const secondPage = await run(
      "2 ページ目 (200 行, page=2)",
      () => call("getPage", { table: "big", page: 2, pageSize: 200 }),
      "server query time"
    );
    results[results.length - 1].note =
      `first id=${secondPage.rows[0][0].v}, query=${secondPage.durationMs.toFixed(1)} ms`;

    const count = await run(
      "上限付き件数 (cap=100000)",
      () => call("countRows", { table: "big", cap: 100000 }),
      "server query time"
    );
    const expectedCount = Math.min(rows, 100000);
    if (count.count !== expectedCount || count.capped !== rows > 100000) {
      throw new Error("unexpected count result");
    }

    const fullCount = await run(
      "参考: 全件 COUNT(*)",
      () => call("runQuery", { sql: "SELECT COUNT(*) AS n FROM big" }),
      "server query time"
    );
    results[results.length - 1].note = `count=${fullCount.rows[0][0].v}`;

    const sortedAsc = await run(
      "インデックス列で並べ替え (category ASC)",
      () =>
        call("getPage", {
          table: "big",
          page: 1,
          pageSize: 200,
          sort: { column: "category", direction: "asc" },
        }),
      "server query time"
    );
    results[results.length - 1].note = `first id=${sortedAsc.rows[0][0].v}, query=${sortedAsc.durationMs.toFixed(1)} ms`;

    const sortedDesc = await run(
      "インデックス列で並べ替え (category DESC)",
      () =>
        call("getPage", {
          table: "big",
          page: 1,
          pageSize: 200,
          sort: { column: "category", direction: "desc" },
        }),
      "server query time"
    );
    results[results.length - 1].note = `first id=${sortedDesc.rows[0][0].v}, query=${sortedDesc.durationMs.toFixed(1)} ms`;

    const lookupId = Math.min(98_765_432, rows);
    const lookup = await run(
      `主キー点検索 (WHERE id = ${lookupId.toLocaleString("ja-JP")})`,
      () =>
        call("runQuery", {
          sql: `SELECT * FROM big WHERE id = ${lookupId}`,
        }),
      "server query time"
    );
    results[results.length - 1].note =
      `rows=${lookup.rows.length}, query=${lookup.durationMs.toFixed(1)} ms`;

    for (const page of [5_000, 50_000, 500_000]) {
      const offset = (page - 1) * 200;
      if (offset >= rows) continue;
      const jump = await run(
        `ページジャンプ (page=${page.toLocaleString("ja-JP")}, offset=${offset.toLocaleString("ja-JP")})`,
        () => call("getPage", { table: "big", page, pageSize: 200 }),
        "server query time"
      );
      results[results.length - 1].note =
        `first id=${jump.rows[0]?.[0]?.v}, rows=${jump.rows.length}, ` +
        `hasMore=${jump.hasMore}, query=${jump.durationMs.toFixed(1)} ms`;
    }
  } finally {
    await close();
  }

  if (!keep) {
    removeDbFiles(dbPath);
    console.log("removed test database (use --keep to keep it)");
  } else {
    console.log(`kept test database: ${dbPath}`);
  }

  console.log("\n=== summary (Markdown) ===");
  console.log(`rows: ${rows.toLocaleString("ja-JP")}`);
  console.log(`file size: ${formatBytes(sizeBytes)}`);
  console.log("");
  console.log("| 操作 | 時間 | メモ |");
  console.log("| --- | --- | --- |");
  for (const item of results) {
    console.log(`| ${item.label} | ${formatMs(item.elapsed)} | ${item.note} |`);
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
