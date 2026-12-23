import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
import { resolveDbFsPath } from "./pathUtil";
import type { FileInfo } from "./protocol";

export interface PreparedDatabase {
  /** Worker (node:sqlite) が開くローカルパス */
  localPath: string;
  /** Webview に表示するファイル情報 */
  file: FileInfo;
}

/** 仮想ファイルシステムからコピーして開く最大サイズ (1 GiB) */
export const MAX_VIRTUAL_DB_BYTES = 1024 * 1024 * 1024;

const CACHE_DIR_NAME = "virtual-fs-cache";

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "?";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    value /= 1024;
    unit = next;
    if (value < 1024) break;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${unit}`;
}

async function prepareDirectFile(localPath: string): Promise<PreparedDatabase> {
  const stat = await fs.promises.stat(localPath);
  if (stat.isDirectory()) throw new Error("ディレクトリはデータベースとして開けません");
  return {
    localPath,
    file: {
      path: localPath,
      name: path.basename(localPath),
      sizeBytes: stat.size,
      mtimeMs: stat.mtimeMs,
    },
  };
}

async function prepareVirtualFile(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  output: vscode.OutputChannel
): Promise<PreparedDatabase> {
  let sourceStat: vscode.FileStat;
  try {
    sourceStat = await vscode.workspace.fs.stat(uri);
  } catch (error) {
    throw new Error(
      `ファイルにアクセスできません (${uri.scheme}): ${toMessage(error)}`
    );
  }

  if (sourceStat.type & vscode.FileType.Directory) {
    throw new Error("ディレクトリはデータベースとして開けません");
  }
  if (sourceStat.size > MAX_VIRTUAL_DB_BYTES) {
    throw new Error(
      `仮想ファイルシステム (${uri.scheme}) のファイルは ${formatBytes(sourceStat.size)} あります。` +
        `${formatBytes(MAX_VIRTUAL_DB_BYTES)} まで対応しています。` +
        "大きなデータベースは Remote - SSH のリモート拡張ホストで開いてください。"
    );
  }

  const cacheDir = path.join(
    context.globalStorageUri.fsPath,
    CACHE_DIR_NAME
  );
  await fs.promises.mkdir(cacheDir, { recursive: true });

  const key = crypto
    .createHash("sha256")
    .update(uri.toString())
    .digest("hex")
    .slice(0, 32);
  const cachePath = path.join(cacheDir, `${key}.sqlite`);
  const metaPath = path.join(cacheDir, `${key}.json`);

  let cacheValid = false;
  try {
    const meta = JSON.parse(
      await fs.promises.readFile(metaPath, "utf8")
    ) as { size?: number; mtime?: number };
    const cacheStat = await fs.promises.stat(cachePath);
    cacheValid =
      meta.size === sourceStat.size &&
      meta.mtime === sourceStat.mtime &&
      cacheStat.size === sourceStat.size;
  } catch {
    cacheValid = false;
  }

  if (!cacheValid) {
    output.appendLine(
      `[fetch] ${uri.toString()} (${formatBytes(sourceStat.size)})`
    );
    // workspace.fs はスキームに応じた FileSystemProvider 経由で読み込む
    const data = await vscode.workspace.fs.readFile(uri);
    await fs.promises.writeFile(cachePath, data);
    await fs.promises.writeFile(
      metaPath,
      JSON.stringify({
        uri: uri.toString(),
        size: sourceStat.size,
        mtime: sourceStat.mtime,
      })
    );
  } else {
    output.appendLine(`[cache] hit ${cachePath}`);
  }

  const name = path.posix.basename(uri.path) || "database.sqlite";
  return {
    localPath: cachePath,
    file: {
      path: uri.toString(),
      name,
      sizeBytes: sourceStat.size,
      mtimeMs: sourceStat.mtime,
    },
  };
}

/**
 * 開こうとしている URI に応じて、SQLite が読めるローカルパスを準備する。
 *
 * - `file://`: 通常のローカルパス
 * - `vscode-remote://`: リモート拡張ホスト上では実ファイルをそのまま利用
 * - `ssh://` など仮想ファイルシステム: workspace.fs で取得してキャッシュに保存
 */
export async function prepareDatabase(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  output: vscode.OutputChannel
): Promise<PreparedDatabase> {
  const directPath = resolveDbFsPath(uri);

  if (uri.scheme === "file") {
    return await prepareDirectFile(directPath);
  }

  if (uri.scheme === "vscode-remote") {
    try {
      return await prepareDirectFile(directPath);
    } catch (error) {
      // ローカル拡張ホストで Remote URI を受け取った場合などのフォールバック
      output.appendLine(
        `[warn] direct path failed (${directPath}): ${toMessage(error)}`
      );
    }
  }

  return await prepareVirtualFile(context, uri, output);
}
