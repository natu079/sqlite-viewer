import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-viewer-virtual-test-"));
const output = path.join(tempDir, "databaseSource.cjs");

const stubSource = `
module.exports = {
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  workspace: {
    fs: {
      stat: (...args) => globalThis.__vscodeFsStub.stat(...args),
      readFile: (...args) => globalThis.__vscodeFsStub.readFile(...args),
    },
  },
};
`;

try {
  await esbuild.build({
    entryPoints: [path.join(root, "src/databaseSource.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: output,
    logLevel: "silent",
    plugins: [
      {
        name: "vscode-stub",
        setup(build) {
          build.onResolve({ filter: /^vscode$/ }, () => ({
            path: "vscode",
            namespace: "stub",
          }));
          build.onLoad({ filter: /.*/, namespace: "stub" }, () => ({
            contents: stubSource,
            loader: "js",
          }));
        },
      },
    ],
  });

  const require = createRequire(import.meta.url);
  const { prepareDatabase, MAX_VIRTUAL_DB_BYTES } = require(output);

  const context = {
    globalStorageUri: { fsPath: path.join(tempDir, "storage") },
  };
  const logs = [];
  const outputChannel = {
    appendLine(line) {
      logs.push(line);
    },
  };

  const uri = {
    scheme: "ssh",
    authority: "example-host",
    path: "/home/appuser/data/test.sqlite3",
    fsPath: "\\home\\appuser\\data\\test.sqlite3",
    toString() {
      return "ssh://example-host/home/appuser/data/test.sqlite3";
    },
  };

  let readCalls = 0;
  let mtime = 1000;
  let content = Buffer.from("remote-sqlite-bytes-v1");
  globalThis.__vscodeFsStub = {
    async stat() {
      return { size: content.length, mtime, ctime: mtime, type: 1 };
    },
    async readFile() {
      readCalls++;
      return new Uint8Array(content);
    },
  };

  // 初回: 取得してキャッシュ
  const first = await prepareDatabase(context, uri, outputChannel);
  assert.equal(readCalls, 1);
  assert.equal(first.file.name, "test.sqlite3");
  assert.equal(first.file.sizeBytes, content.length);
  assert.equal(fs.readFileSync(first.localPath).toString(), content.toString());
  assert.ok(first.localPath.startsWith(context.globalStorageUri.fsPath));

  // 同じサイズ・mtime ならキャッシュ利用
  const second = await prepareDatabase(context, uri, outputChannel);
  assert.equal(readCalls, 1);
  assert.equal(second.localPath, first.localPath);

  // 更新されていたら再取得
  mtime = 2000;
  content = Buffer.from("remote-sqlite-bytes-v2");
  globalThis.__vscodeFsStub.stat = async () => ({
    size: content.length,
    mtime,
    ctime: mtime,
    type: 1,
  });
  const third = await prepareDatabase(context, uri, outputChannel);
  assert.equal(readCalls, 2);
  assert.equal(fs.readFileSync(third.localPath).toString(), content.toString());

  // SFTP ストリームが使える場合は readFile (バッファ一括) を使わず直接キャッシュへ書く
  const streamUri = {
    ...uri,
    path: "/home/appuser/data/stream-test.sqlite3",
    toString() {
      return "ssh://example-host/home/appuser/data/stream-test.sqlite3";
    },
  };
  const streamContent = Buffer.from("streamed-sqlite-bytes-0123456789");
  globalThis.__vscodeFsStub.stat = async () => ({
    size: streamContent.length,
    mtime: 3000,
    ctime: 3000,
    type: 1,
  });
  const progressEvents = [];
  const sftp = {
    createReadStream(remotePath) {
      assert.equal(remotePath, "/home/appuser/data/stream-test.sqlite3");
      return Readable.from([
        streamContent.subarray(0, 10),
        streamContent.subarray(10),
      ]);
    },
  };
  const streamed = await prepareDatabase(
    context,
    streamUri,
    outputChannel,
    (info) => progressEvents.push(info),
    { getSftp: async () => sftp }
  );
  assert.equal(readCalls, 2);
  assert.equal(fs.readFileSync(streamed.localPath).toString(), streamContent.toString());
  assert.ok(progressEvents.some((event) => event.phase === "fetch"));
  assert.equal(
    progressEvents[progressEvents.length - 1].loaded,
    streamContent.length
  );

  // ディレクトリはエラー
  globalThis.__vscodeFsStub.stat = async () => ({
    size: 0,
    mtime,
    ctime: mtime,
    type: 2,
  });
  await assert.rejects(
    () => prepareDatabase(context, uri, outputChannel),
    /ディレクトリ/
  );

  // サイズ上限
  globalThis.__vscodeFsStub.stat = async () => ({
    size: MAX_VIRTUAL_DB_BYTES + 1,
    mtime,
    ctime: mtime,
    type: 1,
  });
  await assert.rejects(
    () => prepareDatabase(context, uri, outputChannel),
    /Remote - SSH/
  );

  console.log("virtual source test passed");
} finally {
  fs.rmSync(tempDir, { recursive: true, force: true });
}
