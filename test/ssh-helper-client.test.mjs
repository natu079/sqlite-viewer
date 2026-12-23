import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import * as esbuild from "esbuild";

if (spawnSync("python3", ["--version"]).status !== 0) {
  console.log("python3 not available, skipping ssh helper client test");
  process.exit(0);
}

const root = fileURLToPath(new URL("..", import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-viewer-ssh-client-test-"));
const outputFile = path.join(tempDir, "sshHelperClient.cjs");
const dbPath = path.join(tempDir, "client-test.sqlite");

function spawnAsDuplex(command) {
  const child = spawn("/bin/sh", ["-c", command], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  const duplex = new Duplex({
    read() {},
    write(chunk, encoding, callback) {
      child.stdin.write(chunk, encoding, callback);
    },
    final(callback) {
      child.stdin.end(callback);
    },
    destroy(error, callback) {
      try {
        child.kill();
      } catch {
        // ignore
      }
      callback(error);
    },
  });
  child.stdout.on("data", (data) => duplex.push(data));
  child.stdout.on("end", () => duplex.push(null));
  child.on("close", (code) => duplex.emit("close", code));
  duplex.stderr = child.stderr;
  return duplex;
}

async function main() {
  const db = new DatabaseSync(dbPath);
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, name TEXT, data BLOB)");
  const insert = db.prepare("INSERT INTO t(name, data) VALUES (?, ?)");
  for (let i = 1; i <= 5; i++) {
    insert.run(`row ${i}`, new Uint8Array([i, i + 1, i + 2]));
  }
  db.close();

  await esbuild.build({
    entryPoints: [path.join(root, "src/sshHelperClient.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: outputFile,
    logLevel: "silent",
    external: ["vscode"],
  });

  // external vscode は型のみなので実行時には参照されない想定
  let writtenScriptPath = null;
  let retained = 0;
  let released = 0;
  const access = {
    sftp: {
      async writeFile(remotePath, data, _options, callback) {
        try {
          await fs.promises.writeFile(remotePath, data);
          writtenScriptPath = remotePath;
          callback(null);
        } catch (error) {
          callback(error);
        }
      },
      createReadStream() {
        throw new Error("not used");
      },
      unlink(remotePath, callback) {
        fs.promises.unlink(remotePath).then(() => callback(null), (error) => callback(error));
      },
      rmdir(remotePath, callback) {
        fs.promises.rmdir(remotePath).then(() => callback(null), (error) => callback(error));
      },
    },
    exec: async (command) => spawnAsDuplex(command),
    retain: () => {
      retained++;
    },
    release: () => {
      released++;
    },
  };

  const require = createRequire(import.meta.url);
  const { SshHelperClient } = require(outputFile);
  const logs = [];
  const output = { appendLine: (line) => logs.push(line) };
  const context = { extensionUri: { fsPath: root } };

  let client = null;
  try {
    client = await SshHelperClient.start(context, dbPath, access, output);
    assert.equal(retained, 1);
    assert.ok(writtenScriptPath && path.basename(writtenScriptPath) === "helper.py");
    assert.ok(!writtenScriptPath.startsWith("/tmp/.natunoa-sqlite-viewer-helper-"));

    const schema = await client.call("getSchema");
    assert.equal(schema.objects.length, 1);
    assert.equal(schema.objects[0].name, "t");

    const page = await client.call("getPage", {
      table: "t",
      page: 1,
      pageSize: 3,
    });
    assert.equal(page.rows.length, 3);
    assert.equal(page.hasMore, true);
    assert.deepEqual(page.rows[0][2], {
      t: "blob",
      v: null,
      len: 3,
      hex: "010203",
    });

    const count = await client.call("countRows", { table: "t" });
    assert.deepEqual(count, { count: 5, capped: false });

    const query = await client.call("runQuery", {
      sql: "SELECT id, name FROM t ORDER BY id DESC LIMIT 2",
    });
    assert.deepEqual(query.columns, ["id", "name"]);
    assert.equal(query.rows.length, 2);
    assert.equal(query.rows[0][1].v, "row 5");

    await assert.rejects(
      () => client.call("runQuery", { sql: "DELETE FROM t" }),
      /readonly|read-only/i
    );

    console.log("ssh helper client test passed");
  } finally {
    client?.dispose();
    assert.equal(released, 1);
    if (writtenScriptPath) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(writtenScriptPath), false);
      fs.rmSync(path.dirname(writtenScriptPath), { recursive: true, force: true });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  fs.rmSync(tempDir, { recursive: true, force: true });
  process.exitCode = 1;
});
