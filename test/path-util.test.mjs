import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const output = path.join(os.tmpdir(), `sqlite-viewer-path-util-${process.pid}.cjs`);

try {
  await esbuild.build({
    entryPoints: [path.join(root, "src/pathUtil.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile: output,
    logLevel: "silent",
  });
  const require = createRequire(import.meta.url);
  const { resolveDbFsPath } = require(output);

  const cases = [
    // 通常の POSIX パス
    [
      { scheme: "vscode-remote", path: "/home/user/test.db", fsPath: "/home/user/test.db" },
      "linux",
      "/home/user/test.db",
    ],
    // Windows クライアント経由でドライブ文字が付いたリモートパス
    [
      { scheme: "vscode-remote", path: "/c:/home/user/test.db", fsPath: "c:/home/user/test.db" },
      "linux",
      "/home/user/test.db",
    ],
    [
      { scheme: "file", path: "/c:/home/user/test.db", fsPath: "C:\\home\\user\\test.db" },
      "linux",
      "/home/user/test.db",
    ],
    // 通常の Windows パスはそのまま
    [
      { scheme: "file", path: "/C:/Users/user/test.db", fsPath: "C:\\Users\\user\\test.db" },
      "win32",
      "C:\\Users\\user\\test.db",
    ],
    // POSIX のファイル名に含まれるバックスラッシュは変更しない
    [
      { scheme: "file", path: "/home/user/a\\b.db", fsPath: "/home/user/a\\b.db" },
      "linux",
      "/home/user/a\\b.db",
    ],
  ];

  for (const [uri, platform, expected] of cases) {
    assert.equal(resolveDbFsPath(uri, platform), expected);
  }
  console.log("path util test passed");
} finally {
  fs.rmSync(output, { force: true });
}
