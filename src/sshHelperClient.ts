import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import * as vscode from "vscode";
import type { DbClient } from "./dbClient";
import type { WorkerMethod } from "./protocol";

export type SshStream = NodeJS.ReadWriteStream & {
  stderr?: NodeJS.ReadableStream;
  destroy?: (error?: Error) => void;
  close?: () => void;
  end?: () => void;
};

export interface SshFsAccess {
  sftp: {
    writeFile(
      remotePath: string,
      data: Buffer,
      options: { mode?: number },
      callback: (error: Error | null) => void
    ): void;
    createReadStream(
      remotePath: string,
      options?: { autoClose?: boolean; start?: number; end?: number }
    ): NodeJS.ReadableStream;
    unlink?: (remotePath: string, callback: (error: Error | null) => void) => void;
    rmdir?: (remotePath: string, callback: (error: Error | null) => void) => void;
  };
  exec: ((command: string) => Promise<SshStream>) | null;
  retain: () => void;
  release: () => void;
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function uploadSftpFile(
  sftp: SshFsAccess["sftp"],
  remotePath: string,
  data: Buffer
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    try {
      sftp.writeFile(remotePath, data, { mode: 0o600 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

/**
 * リモートでコマンドを実行し、標準出力を集めて返す (mktemp 用)。
 * セキュリティ上、シェルメタ文字を含むパスが返ってきた場合は拒否する。
 */
async function runRemoteCapture(
  access: SshFsAccess,
  command: string,
  timeoutMs = 5000
): Promise<{ stdout: string; stderr: string }> {
  if (!access.exec) throw new Error("SSH exec が利用できません");
  const stream = await access.exec(command);
  return await new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stream.destroy?.();
      reject(new Error("SSH コマンドがタイムアウトしました"));
    }, timeoutMs);
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve({ stdout, stderr });
    };
    stream.on("data", (chunk: Buffer | string) => {
      stdout += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    stream.stderr?.on("data", (chunk: Buffer | string) => {
      stderr += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
    });
    stream.on("error", (error: Error) =>
      finish(error instanceof Error ? error : new Error(String(error)))
    );
    stream.on("close", () => finish());
    stream.end?.();
  });
}

/**
 * Windows ローカル側で SSH FS の仮想ファイルを開く場合に、
 * リモートホスト上で Python 製の SQLite ヘルパーを起動して
 * SQL 操作だけをやり取りするクライアント。
 * データベース本体のダウンロードは不要。
 */
export class SshHelperClient implements DbClient {
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private disposed = false;
  private stderrTail = "";
  private readonly releaseConnection: () => void;
  private readonly cleanupRemote: () => void;
  private readonly stream: SshStream;

  private constructor(
    stream: SshStream,
    releaseConnection: () => void,
    cleanupRemote: () => void
  ) {
    this.stream = stream;
    this.releaseConnection = releaseConnection;
    this.cleanupRemote = cleanupRemote;
    stream.on("data", (chunk: Buffer | string) => {
      this.handleData(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
    });
    stream.on("error", (error: Error) => this.failAll(error));
    stream.on("close", () => {
      if (!this.disposed) {
        this.failAll(
          new Error(
            `リモート SQLite ヘルパーが終了しました${
              this.stderrTail ? `: ${this.stderrTail}` : ""
            }`
          )
        );
      }
    });
    if (stream.stderr) {
      stream.stderr.on("data", (chunk: Buffer | string) => {
        const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        this.stderrTail = (this.stderrTail + text).slice(-500);
      });
    }
  }

  static async start(
    context: vscode.ExtensionContext,
    remotePath: string,
    access: SshFsAccess,
    output: vscode.OutputChannel
  ): Promise<SshHelperClient> {
    if (!access.exec) {
      throw new Error("SSH exec が利用できません");
    }
    const helperLocalPath = path.join(
      context.extensionUri.fsPath,
      "remote",
      "sqlite_helper.py"
    );
    const script = await fs.promises.readFile(helperLocalPath);

    // 予測可能な /tmp 直下の名前を避け、所有者のみアクセス可能な一時ディレクトリを使う
    let tempDir = "";
    try {
      const capture = await runRemoteCapture(access, "mktemp -d");
      tempDir = capture.stdout.trim();
      if (
        !/^\/[A-Za-z0-9._/@+-]+$/.test(tempDir) ||
        tempDir.includes("..")
      ) {
        throw new Error("安全な一時ディレクトリを作成できませんでした");
      }
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }

    const remoteScript = `${tempDir}/helper.py`;
    let cleanedUp = false;
    const cleanupRemote = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (!access.sftp.unlink) return;
      access.sftp.unlink(remoteScript, () => {
        access.sftp.rmdir?.(tempDir, () => {});
      });
    };

    try {
      await uploadSftpFile(access.sftp, remoteScript, script);
    } catch (error) {
      cleanupRemote();
      throw error;
    }

    access.retain();
    let stream: SshStream;
    try {
      const command = `env PYTHONIOENCODING=utf-8 python3 -u ${shellSingleQuote(remoteScript)}`;
      stream = await access.exec(command);
    } catch (error) {
      access.release();
      cleanupRemote();
      throw error;
    }

    const client = new SshHelperClient(stream, access.release, cleanupRemote);
    try {
      await client.rawCall("open", { path: remotePath });
    } catch (error) {
      client.dispose();
      throw error;
    }
    output.appendLine(`[ssh-helper] started (${remoteScript})`);
    return client;
  }

  call<T>(method: WorkerMethod, params?: unknown): Promise<T> {
    return this.rawCall(method, params) as Promise<T>;
  }

  private rawCall(method: string, params?: unknown): Promise<unknown> {
    if (this.disposed) {
      return Promise.reject(new Error("リモート接続は閉じられています"));
    }
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      const line = `${JSON.stringify({ id, method, params })}\n`;
      try {
        this.stream.write(line, (error?: Error | null) => {
          if (!error) return;
          const call = this.pending.get(id);
          if (call) {
            this.pending.delete(id);
            call.reject(error);
          }
        });
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private handleData(text: string): void {
    this.buffer += text;
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = this.buffer.slice(0, newlineIndex).trim();
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line) this.handleLine(line);
      newlineIndex = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object") return;
      message = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof message.id === "number" ? message.id : -1;
    const call = this.pending.get(id);
    if (!call) return;
    this.pending.delete(id);
    if (message.ok) {
      call.resolve(message.result);
    } else {
      call.reject(new Error(String(message.error ?? "リモート SQLite エラー")));
    }
  }

  private failAll(error: Error): void {
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) call.reject(error);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error("リモート接続は閉じられています"));
    try {
      this.stream.write(
        `${JSON.stringify({ id: 0, method: "shutdown" })}\n`
      );
    } catch {
      // ignore
    }
    try {
      this.stream.end?.();
      this.stream.destroy?.();
    } catch {
      // ignore
    }
    this.releaseConnection();
    this.cleanupRemote();
  }
}
