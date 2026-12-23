import * as path from "node:path";
import { Worker } from "node:worker_threads";
import type { DbClient } from "./dbClient";
import type { WorkerMethod, WorkerRequest, WorkerResponse } from "./protocol";

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

/**
 * 拡張ホスト側からワーカースレッドへ SQLite 操作を依頼するクライアント。
 * 同期 API の node:sqlite をワーカー内で動かすことで、
 * 大きなテーブルでも拡張ホスト (UI スレッド) をブロックしない。
 */
export class DbWorkerClient implements DbClient {
  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private disposed = false;
  private fatalError: Error | null = null;

  constructor(dbPath: string) {
    const workerPath = path.join(__dirname, "dbWorker.js");
    this.worker = new Worker(workerPath, { workerData: { dbPath } });

    this.worker.on("message", (message: WorkerResponse) => {
      if (!message || typeof message !== "object") return;
      const call = this.pending.get(message.id);
      if (!call) return;
      this.pending.delete(message.id);
      if (message.ok) {
        call.resolve(message.result);
      } else {
        call.reject(new Error(message.error));
      }
    });

    this.worker.on("error", (error) => {
      this.failAll(error instanceof Error ? error : new Error(String(error)));
    });

    this.worker.on("exit", (code) => {
      if (this.disposed) return;
      this.failAll(new Error(`データベースワーカーが終了しました (code ${code})`));
    });
  }

  call<T>(method: WorkerMethod, params?: unknown): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error("データベースセッションは閉じられています"));
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      const request: WorkerRequest = { id, method, params };
      try {
        this.worker.postMessage(request);
      } catch (error) {
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.failAll(new Error("データベースセッションは閉じられています"));
    try {
      const request: WorkerRequest = { id: 0, method: "shutdown" };
      this.worker.postMessage(request);
    } catch {
      // ignore
    }
    void this.worker.terminate().catch(() => {});
  }

  private failAll(error: Error): void {
    if (!this.fatalError) this.fatalError = error;
    const calls = [...this.pending.values()];
    this.pending.clear();
    for (const call of calls) call.reject(error);
  }
}
