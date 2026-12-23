import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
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

export interface PrepareProgressInfo {
  phase: "fetch" | "buffered";
  loaded: number;
  total: number;
}

export type PrepareProgressHandler = (info: PrepareProgressInfo) => void;

interface ReadableStreamLike extends NodeJS.ReadableStream {
  destroy?: (error?: Error) => void;
}

interface SftpLike {
  createReadStream(
    remotePath: string,
    options?: { autoClose?: boolean }
  ): ReadableStreamLike;
}

export interface PrepareOptions {
  getSftp?: (uri: vscode.Uri) => Promise<SftpLike | null>;
}

/** 仮想ファイルシステムから丸ごと読み込むフォールバックの最大サイズ (512 MiB) */
export const MAX_VIRTUAL_DB_BYTES = 512 * 1024 * 1024;

const CACHE_DIR_NAME = "virtual-fs-cache";
const SSHFS_EXTENSION_IDS = ["Kelvin.vscode-sshfs", "DavidLouda.vscode-sshfs-plus"];

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatBytes(bytes: number): string {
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

/**
 * SSH FS (Kelvin.vscode-sshfs) の内部 SFTP セッションを利用して、
 * バッファリングなしで直接ファイルへストリーム保存する。
 * 取得できない場合は null を返し、workspace.fs のフォールバックを使う。
 */
async function getSshFsSftp(
  uri: vscode.Uri,
  output: vscode.OutputChannel
): Promise<SftpLike | null> {
  if (uri.scheme !== "ssh") return null;
  let requireFromHere: NodeRequire;
  try {
    requireFromHere = createRequire(__filename);
  } catch {
    return null;
  }

  for (const id of SSHFS_EXTENSION_IDS) {
    const extension = vscode.extensions?.getExtension?.(id);
    if (!extension) continue;
    try {
      if (!extension.isActive) await extension.activate();
      const modulePath = path.join(extension.extensionPath, "dist", "extension.js");
      const mod = requireFromHere(modulePath) as {
        MANAGER?: {
          getFs?: (uri: vscode.Uri) => { sftp?: SftpLike } | null;
          createFileSystem?: (authority: string) => Promise<{ sftp?: SftpLike }>;
        };
      };
      const manager = mod?.MANAGER;
      if (!manager) continue;
      let sshFs = manager.getFs?.(uri) ?? null;
      if (!sshFs && manager.createFileSystem) {
        sshFs = await manager.createFileSystem(uri.authority);
      }
      const sftp = sshFs?.sftp;
      if (sftp && typeof sftp.createReadStream === "function") {
        output.appendLine(`[sshfs] direct sftp stream (${id})`);
        return sftp;
      }
    } catch (error) {
      output.appendLine(
        `[sshfs] direct sftp unavailable (${id}): ${toMessage(error)}`
      );
    }
  }
  return null;
}

async function streamSftpToFile(
  sftp: SftpLike,
  remotePath: string,
  destinationPath: string,
  totalSize: number,
  onProgress?: PrepareProgressHandler
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const input = sftp.createReadStream(remotePath, { autoClose: true });
    const output = fs.createWriteStream(destinationPath);
    let loaded = 0;
    let lastReport = 0;
    let settled = false;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      input.destroy?.();
      output.destroy();
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    input.on("data", (chunk: Buffer | string) => {
      loaded += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      const now = Date.now();
      if (now - lastReport >= 200) {
        lastReport = now;
        onProgress?.({
          phase: "fetch",
          loaded: Math.min(loaded, totalSize),
          total: totalSize,
        });
      }
    });
    input.on("error", fail);
    output.on("error", fail);
    output.on("finish", () => {
      if (settled) return;
      settled = true;
      onProgress?.({ phase: "fetch", loaded: totalSize, total: totalSize });
      resolve();
    });

    onProgress?.({ phase: "fetch", loaded: 0, total: totalSize });
    input.pipe(output);
  });
}

async function prepareVirtualFile(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  output: vscode.OutputChannel,
  onProgress?: PrepareProgressHandler,
  options: PrepareOptions = {}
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

  const cacheDir = path.join(context.globalStorageUri.fsPath, CACHE_DIR_NAME);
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
    const sftp = options.getSftp
      ? await options.getSftp(uri)
      : await getSshFsSftp(uri, output);

    if (sftp) {
      output.appendLine(
        `[fetch:sftp] ${uri.toString()} (${formatBytes(sourceStat.size)})`
      );
      const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        await streamSftpToFile(
          sftp,
          uri.path,
          tmpPath,
          sourceStat.size,
          onProgress
        );
        await fs.promises.rm(cachePath, { force: true });
        await fs.promises.rename(tmpPath, cachePath);
      } catch (error) {
        await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
        throw new Error(
          `ファイルの取得に失敗しました (${uri.scheme}): ${toMessage(error)}`
        );
      }
    } else {
      if (sourceStat.size > MAX_VIRTUAL_DB_BYTES) {
        throw new Error(
          `仮想ファイルシステム (${uri.scheme}) のファイルは ${formatBytes(sourceStat.size)} あります。` +
            `${formatBytes(MAX_VIRTUAL_DB_BYTES)} を超えるファイルは、Remote - SSH のリモート拡張ホストで開いてください。`
        );
      }
      output.appendLine(
        `[fetch] ${uri.toString()} (${formatBytes(sourceStat.size)})`
      );
      onProgress?.({
        phase: "buffered",
        loaded: 0,
        total: sourceStat.size,
      });
      // workspace.fs はスキームに応じた FileSystemProvider 経由で読み込む
      const data = await vscode.workspace.fs.readFile(uri);
      await fs.promises.writeFile(cachePath, data);
      onProgress?.({
        phase: "buffered",
        loaded: sourceStat.size,
        total: sourceStat.size,
      });
    }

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
 * - `ssh://` など仮想ファイルシステム: SFTP ストリームまたは workspace.fs で取得してキャッシュ
 */
export async function prepareDatabase(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  output: vscode.OutputChannel,
  onProgress?: PrepareProgressHandler,
  options: PrepareOptions = {}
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

  return await prepareVirtualFile(context, uri, output, onProgress, options);
}
