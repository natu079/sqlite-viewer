import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import * as vscode from "vscode";
import type { DbClient } from "./dbClient";
import { resolveDbFsPath } from "./pathUtil";
import type { DbSchema, FileInfo } from "./protocol";
import { SshHelperClient, type SshFsAccess, type SshStream } from "./sshHelperClient";

export interface PreparedDatabase {
  /** Webview に表示するファイル情報 */
  file: FileInfo;
  /** ローカルワーカーで開く場合のファイルパス */
  localPath?: string;
  /** リモートヘルパーなど、任意の DbClient を使う場合 */
  client?: DbClient;
  /** すでに取得済みのスキーマ (リモートヘルパーの疎通確認を兼ねる) */
  schema?: DbSchema;
}

export interface PrepareProgressInfo {
  phase: "connect" | "fetch" | "buffered";
  loaded: number;
  total: number;
}

export type PrepareProgressHandler = (info: PrepareProgressInfo) => void;

export interface PrepareOptions {
  /** テスト用: SFTP ストリームを直接注入する */
  getSftp?: (uri: vscode.Uri) => Promise<SshFsAccess["sftp"] | null>;
}

/** 仮想ファイルシステムから丸ごと読み込むフォールバックの最大サイズ (512 MiB) */
export const MAX_VIRTUAL_DB_BYTES = 512 * 1024 * 1024;

const CACHE_DIR_NAME = "virtual-fs-cache";
const SSHFS_EXTENSION_IDS = ["Kelvin.vscode-sshfs", "DavidLouda.vscode-sshfs-plus"];
const HELPER_HANDSHAKE_TIMEOUT_MS = 15000;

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

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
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

async function fileInfoFromVirtualUri(uri: vscode.Uri): Promise<FileInfo> {
  let stat: vscode.FileStat;
  try {
    stat = await vscode.workspace.fs.stat(uri);
  } catch (error) {
    throw new Error(
      `ファイルにアクセスできません (${uri.scheme}): ${toMessage(error)}`
    );
  }
  if (stat.type & vscode.FileType.Directory) {
    throw new Error("ディレクトリはデータベースとして開けません");
  }
  return {
    path: uri.toString(),
    name: path.posix.basename(uri.path) || "database.sqlite",
    sizeBytes: stat.size,
    mtimeMs: stat.mtime,
  };
}

/**
 * SSH FS (Kelvin.vscode-sshfs) の内部セッションと SFTP / exec を取得する。
 * 取得できない場合は null を返し、workspace.fs のフォールバックを使う。
 */
async function getSshFsAccess(
  uri: vscode.Uri,
  output: vscode.OutputChannel
): Promise<SshFsAccess | null> {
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
          getFs?: (uri: vscode.Uri) => { sftp?: SshFsAccess["sftp"] } | null;
          createFileSystem?: (authority: string) => Promise<{ sftp?: SshFsAccess["sftp"] }>;
          connectionManager?: {
            getActiveConnections?: () => Array<Record<string, unknown>>;
            update?: (connection: unknown, updater: (connection: Record<string, unknown>) => void) => void;
          };
        };
      };
      const manager = mod?.MANAGER;
      if (!manager) continue;
      let sshFs = manager.getFs?.(uri) ?? null;
      if (!sshFs && manager.createFileSystem) {
        sshFs = await manager.createFileSystem(uri.authority);
      }
      const sftp = sshFs?.sftp;
      if (
        !sftp ||
        typeof sftp.createReadStream !== "function" ||
        typeof sftp.writeFile !== "function"
      ) {
        continue;
      }

      const connectionManager = manager.connectionManager;
      const connections = connectionManager?.getActiveConnections?.() ?? [];
      const connection =
        connections.find(
          (candidate) =>
            Array.isArray(candidate.filesystems) &&
            candidate.filesystems.includes(sshFs)
        ) ??
        connections.find(
          (candidate) =>
            (candidate.actualConfig as { name?: string } | undefined)?.name ===
              uri.authority ||
            (candidate.config as { name?: string } | undefined)?.name === uri.authority
        ) ??
        null;

      const client = connection?.client as
        | {
            exec?: (
              command: string,
              callback: (error: Error | undefined, stream: SshStream) => void
            ) => void;
          }
        | undefined;

      const exec = client?.exec
        ? (command: string): Promise<SshStream> =>
            new Promise<SshStream>((resolve, reject) => {
              try {
                client.exec!(command, (error, stream) => {
                  if (error) reject(error);
                  else resolve(stream);
                });
              } catch (error) {
                reject(error);
              }
            })
        : null;

      const retain = (): void => {
        if (connection && connectionManager?.update) {
          connectionManager.update(connection, (c) => {
            c.pendingUserCount = Number(c.pendingUserCount ?? 0) + 1;
          });
        }
      };
      const release = (): void => {
        if (connection && connectionManager?.update) {
          connectionManager.update(connection, (c) => {
            c.pendingUserCount = Math.max(0, Number(c.pendingUserCount ?? 0) - 1);
          });
        }
      };

      output.appendLine(
        `[sshfs] access ready (${id})${exec ? " with exec" : " without exec"}`
      );
      return { sftp, exec, retain, release };
    } catch (error) {
      output.appendLine(
        `[sshfs] access unavailable (${id}): ${toMessage(error)}`
      );
    }
  }
  return null;
}

async function prepareWithSshHelper(
  context: vscode.ExtensionContext,
  uri: vscode.Uri,
  output: vscode.OutputChannel,
  access: SshFsAccess,
  onProgress?: PrepareProgressHandler
): Promise<PreparedDatabase | null> {
  if (!access.exec) return null;
  onProgress?.({ phase: "connect", loaded: 0, total: 0 });
  let client: SshHelperClient | null = null;
  try {
    const file = await fileInfoFromVirtualUri(uri);
    client = await SshHelperClient.start(
      context,
      uri.path,
      access,
      output
    );
    const schema = await withTimeout(
      client.call<DbSchema>("getSchema"),
      HELPER_HANDSHAKE_TIMEOUT_MS,
      "リモート SQLite ヘルパーの応答がありません"
    );
    return { client, schema, file };
  } catch (error) {
    client?.dispose();
    output.appendLine(
      `[ssh-helper] unavailable, falling back to copy: ${toMessage(error)}`
    );
    return null;
  }
}

async function streamSftpToFile(
  sftp: SshFsAccess["sftp"],
  remotePath: string,
  destinationPath: string,
  totalSize: number,
  onProgress?: PrepareProgressHandler
): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const input = sftp.createReadStream(remotePath, {
      autoClose: true,
    }) as NodeJS.ReadableStream & { destroy?: (error?: Error) => void };
    const output = fs.createWriteStream(destinationPath, { mode: 0o600 });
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
  options: PrepareOptions = {},
  access: SshFsAccess | null = null
): Promise<PreparedDatabase> {
  const file = await fileInfoFromVirtualUri(uri);
  const totalSize = file.sizeBytes;

  const cacheDir = path.join(context.globalStorageUri.fsPath, CACHE_DIR_NAME);
  await fs.promises.mkdir(cacheDir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(cacheDir, 0o700).catch(() => {});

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
      meta.size === totalSize &&
      meta.mtime === file.mtimeMs &&
      cacheStat.size === totalSize;
  } catch {
    cacheValid = false;
  }

  if (!cacheValid) {
    const sftp = options.getSftp
      ? await options.getSftp(uri)
      : access?.sftp ?? null;

    if (sftp) {
      output.appendLine(
        `[fetch:sftp] ${uri.toString()} (${formatBytes(totalSize)})`
      );
      const tmpPath = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
      try {
        await streamSftpToFile(
          sftp,
          uri.path,
          tmpPath,
          totalSize,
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
      if (totalSize > MAX_VIRTUAL_DB_BYTES) {
        throw new Error(
          `仮想ファイルシステム (${uri.scheme}) のファイルは ${formatBytes(totalSize)} あります。` +
            `${formatBytes(MAX_VIRTUAL_DB_BYTES)} を超えるファイルは、Remote - SSH のリモート拡張ホストで開いてください。`
        );
      }
      output.appendLine(
        `[fetch] ${uri.toString()} (${formatBytes(totalSize)})`
      );
      onProgress?.({ phase: "buffered", loaded: 0, total: totalSize });
      const data = await vscode.workspace.fs.readFile(uri);
      await fs.promises.writeFile(cachePath, data, { mode: 0o600 });
      onProgress?.({ phase: "buffered", loaded: totalSize, total: totalSize });
    }

    await fs.promises.writeFile(
      metaPath,
      JSON.stringify({
        uri: uri.toString(),
        size: totalSize,
        mtime: file.mtimeMs,
      }),
      { mode: 0o600 }
    );
    await fs.promises.chmod(cachePath, 0o600).catch(() => {});
  } else {
    output.appendLine(`[cache] hit ${cachePath}`);
  }

  return { localPath: cachePath, file };
}

/**
 * 開こうとしている URI に応じて、SQLite を操作するバックエンドを準備する。
 *
 * - `file://`: 通常のローカルパスをワーカーで開く
 * - `vscode-remote://`: リモート拡張ホスト上では実ファイルをそのまま利用
 * - `ssh://` (SSH FS): リモートの Python SQLite ヘルパーへ問い合わせる。
 *   ヘルパーが使えない場合のみ SFTP ストリーム / workspace.fs でコピーする。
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

  let access: SshFsAccess | null = null;
  if (uri.scheme === "ssh" && !options.getSftp) {
    access = await getSshFsAccess(uri, output);
    if (access) {
      const helper = await prepareWithSshHelper(
        context,
        uri,
        output,
        access,
        onProgress
      );
      if (helper) return helper;
    }
  }

  return await prepareVirtualFile(
    context,
    uri,
    output,
    onProgress,
    options,
    access
  );
}
