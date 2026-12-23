import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const helperPath = path.join(root, "remote", "sqlite_helper.py");

if (spawnSync("python3", ["--version"]).status !== 0) {
  console.log("python3 not available, skipping remote helper test");
  process.exit(0);
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-viewer-helper-test-"));
const dbPath = path.join(tempDir, "helper-test.sqlite");

function createFixture() {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE items(
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      price REAL,
      payload BLOB,
      notes TEXT
    );
    CREATE TABLE kv(
      key TEXT,
      sub INTEGER,
      value TEXT,
      PRIMARY KEY(key, sub)
    ) WITHOUT ROWID;
    CREATE VIEW item_count AS SELECT COUNT(*) AS n FROM items;
  `);
  const insert = db.prepare(
    "INSERT INTO items(id, name, price, payload, notes) VALUES (?, ?, ?, ?, ?)"
  );
  const note = "あ".repeat(5000);
  insert.run(1, "item 1", 1.5, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]), note);
  insert.run(2, "item 2", 2.25, null, "short");
  insert.run(3, "item 3", null, null, null);
  insert.run(9223372036854775807n, "big id", 0.0, null, "");
  db.exec("INSERT INTO kv VALUES ('a', 1, 'x'), ('b', 2, NULL)");
  db.close();
}

function startHelper() {
  const child = spawn("python3", ["-u", helperPath], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  let buffer = "";
  let stderr = "";
  const pending = new Map();
  let nextId = 1;

  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      const call = pending.get(message.id);
      if (!call) continue;
      pending.delete(message.id);
      if (message.ok) call.resolve(message.result);
      else call.reject(new Error(message.error));
    }
  });
  child.on("exit", (code) => {
    for (const call of pending.values()) {
      call.reject(new Error(`helper exited (${code}): ${stderr}`));
    }
    pending.clear();
  });

  const call = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  const close = async () => {
    try {
      await call("shutdown");
    } catch {
      // ignore
    }
    child.kill();
  };
  return { call, close };
}

async function main() {
  createFixture();
  const helper = startHelper();
  try {
    await helper.call("open", { path: dbPath });
    const schema = await helper.call("getSchema", undefined);
    assert.equal(schema.objects.length, 3);
    assert.deepEqual(
      schema.objects.map((object) => `${object.kind}:${object.name}`),
      ["table:items", "table:kv", "view:item_count"]
    );
    assert.deepEqual(
      schema.objects[0].columns.map((column) => column.name),
      ["id", "name", "price", "payload", "notes"]
    );
    assert.equal(schema.objects[0].columns[0].pk, 1);

    const page = await helper.call("getPage", {
      table: "items",
      page: 1,
      pageSize: 2,
    });
    assert.equal(page.rows.length, 2);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.rows[0][0], { t: "int", v: 1 });
    assert.equal(page.rows[0][4].len, 5000);
    assert.equal(page.rows[0][4].trunc, true);
    assert.equal(page.rows[0][4].v.length, 1000);
    assert.deepEqual(page.rows[0][3], {
      t: "blob",
      v: null,
      len: 17,
      hex: "0102030405060708090a0b0c0d0e0f10",
    });
    assert.deepEqual(page.rows[1][4], {
      t: "text",
      v: "short",
      len: 5,
      trunc: false,
    });

    const bigPage = await helper.call("getPage", {
      table: "items",
      page: 1,
      pageSize: 10,
      sort: { column: "id", direction: "asc" },
    });
    const bigRow = bigPage.rows.find((row) => row[1].v === "big id");
    assert.deepEqual(bigRow[0], { t: "int", v: "9223372036854775807" });

    const sorted = await helper.call("getPage", {
      table: "items",
      page: 1,
      pageSize: 2,
      sort: { column: "price", direction: "desc" },
    });
    assert.deepEqual(
      sorted.rows.map((row) => row[0].v),
      [2, 1]
    );

    const count = await helper.call("countRows", { table: "items", cap: 2 });
    assert.deepEqual(count, { count: 2, capped: true });
    const exact = await helper.call("countRows", { table: "kv" });
    assert.deepEqual(exact, { count: 2, capped: false });

    const viewPage = await helper.call("getPage", {
      table: "item_count",
      page: 1,
      pageSize: 10,
    });
    assert.equal(viewPage.rows[0][0].v, 4);

    const query = await helper.call("runQuery", {
      sql: "SELECT id, name, payload FROM items WHERE id <= 2 ORDER BY id",
    });
    assert.deepEqual(query.columns, ["id", "name", "payload"]);
    assert.equal(query.rows.length, 2);
    assert.deepEqual(query.rows[0][2], {
      t: "blob",
      v: null,
      len: 17,
      hex: "0102030405060708090a0b0c0d0e0f10",
    });

    const duplicate = await helper.call("runQuery", {
      sql: "SELECT a.id AS x, b.id AS x FROM items a JOIN items b ON a.id = b.id WHERE a.id = 1",
    });
    assert.deepEqual(duplicate.columns, ["x", "x"]);
    assert.deepEqual(
      duplicate.rows[0].map((cell) => cell.v),
      [1, 1]
    );

    const truncated = await helper.call("runQuery", {
      sql: "SELECT id FROM items",
      maxRows: 2,
    });
    assert.equal(truncated.rows.length, 2);
    assert.equal(truncated.truncated, true);

    await assert.rejects(
      () => helper.call("runQuery", { sql: "DELETE FROM items" }),
      /readonly|read-only/i
    );
    await assert.rejects(
      () => helper.call("getPage", { table: "missing", page: 1, pageSize: 10 }),
      /見つかりません/
    );
    await assert.rejects(
      () => helper.call("runQuery", { sql: "SELECT * FROM missing" }),
      /no such table/i
    );

    console.log("remote helper test passed");
  } finally {
    await helper.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  fs.rmSync(tempDir, { recursive: true, force: true });
  process.exitCode = 1;
});
