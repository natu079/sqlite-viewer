import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";

const workerPath = fileURLToPath(new URL("../dist/dbWorker.js", import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-viewer-test-"));
const dbPath = path.join(tempDir, "test.sqlite");

function createFixture() {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec(`
    CREATE TABLE items(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL,
      payload BLOB,
      notes TEXT
    );
    CREATE INDEX idx_items_price ON items(price);
    CREATE TABLE kv(
      key TEXT,
      sub INTEGER,
      value TEXT,
      PRIMARY KEY(key, sub)
    ) WITHOUT ROWID;
    CREATE VIEW item_count AS SELECT COUNT(*) AS n FROM items;
  `);

  const insert = db.prepare(
    "INSERT INTO items(name, price, payload, notes) VALUES (?, ?, ?, ?)"
  );
  const longNote = "あ".repeat(5000);
  db.exec("BEGIN");
  for (let i = 0; i < 30_000; i++) {
    const blob =
      i % 100 === 0
        ? new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17])
        : null;
    insert.run(
      `item ${i}`,
      i + 0.5,
      blob,
      i % 1000 === 0 ? longNote : `note ${i}`
    );
  }
  db.exec("COMMIT");
  db.exec("INSERT INTO kv VALUES ('a', 1, 'x'), ('b', 2, NULL)");
  db.close();
}

function startWorker() {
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
  createFixture();
  const { call, close } = startWorker();
  try {
    const schema = await call("getSchema");
    assert.equal(schema.objects.length, 3);
    assert.deepEqual(
      schema.objects.map((object) => `${object.kind}:${object.name}`),
      ["table:items", "table:kv", "view:item_count"]
    );
    const items = schema.objects[0];
    assert.deepEqual(
      items.columns.map((column) => column.name),
      ["id", "name", "price", "payload", "notes"]
    );

    // ページ取得 + 長い TEXT / BLOB のプレビュー
    const firstPage = await call("getPage", {
      table: "items",
      page: 1,
      pageSize: 200,
    });
    assert.equal(firstPage.rows.length, 200);
    assert.equal(firstPage.hasMore, true);
    assert.equal(firstPage.offset, 0);
    assert.deepEqual(firstPage.rows[0][0], { t: "int", v: 1 });
    assert.deepEqual(firstPage.rows[0][4], {
      t: "text",
      v: "あ".repeat(1000),
      len: 5000,
      trunc: true,
    });
    assert.equal(firstPage.rows[0][3].t, "blob");
    assert.equal(firstPage.rows[0][3].len, 17);
    assert.equal(firstPage.rows[0][3].hex, "0102030405060708090a0b0c0d0e0f10");

    const secondPage = await call("getPage", {
      table: "items",
      page: 2,
      pageSize: 200,
    });
    assert.equal(secondPage.offset, 200);
    assert.equal(secondPage.rows[0][0].v, 201);

    // 並べ替え
    const sorted = await call("getPage", {
      table: "items",
      page: 1,
      pageSize: 5,
      sort: { column: "price", direction: "desc" },
    });
    assert.deepEqual(
      sorted.rows.map((row) => row[0].v),
      [30000, 29999, 29998, 29997, 29996]
    );
    assert.equal(sorted.hasMore, true);

    // 件数の上限打ち切り
    const capped = await call("countRows", { table: "items", cap: 1000 });
    assert.deepEqual(capped, { count: 1000, capped: true });
    const exact = await call("countRows", { table: "kv" });
    assert.deepEqual(exact, { count: 2, capped: false });

    // WITHOUT ROWID / ビュー
    const kvPage = await call("getPage", { table: "kv", page: 1, pageSize: 10 });
    assert.equal(kvPage.rows.length, 2);
    assert.equal(kvPage.hasMore, false);
    assert.deepEqual(kvPage.rows[1][2], { t: "null", v: null });

    const viewPage = await call("getPage", {
      table: "item_count",
      page: 1,
      pageSize: 10,
    });
    assert.equal(viewPage.rows.length, 1);
    assert.equal(viewPage.rows[0][0].v, 30000);

    // 任意 SQL: 同名の列も取りこぼさない / 上限で打ち切り
    const duplicateColumns = await call("runQuery", {
      sql: "SELECT a.id AS x, b.id AS x FROM items a JOIN items b ON a.id = b.id WHERE a.id <= 2 ORDER BY a.id",
    });
    assert.deepEqual(duplicateColumns.columns, ["x", "x"]);
    assert.equal(duplicateColumns.rows.length, 2);
    assert.deepEqual(
      duplicateColumns.rows[0].map((cell) => cell.v),
      [1, 1]
    );

    const truncated = await call("runQuery", {
      sql: "SELECT id FROM items",
      maxRows: 10,
    });
    assert.equal(truncated.rows.length, 10);
    assert.equal(truncated.truncated, true);

    // 読み取り専用
    await assert.rejects(
      () => call("runQuery", { sql: "DELETE FROM items" }),
      /readonly/i
    );
    await assert.rejects(
      () => call("runQuery", { sql: "SELECT * FROM missing_table" }),
      /no such table/i
    );
    await assert.rejects(
      () => call("getPage", { table: "missing_table", page: 1, pageSize: 10 }),
      /見つかりません/
    );

    console.log("worker smoke test passed");
  } finally {
    await close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  fs.rmSync(tempDir, { recursive: true, force: true });
  process.exitCode = 1;
});
