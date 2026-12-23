import type { WorkerMethod } from "./protocol";

export interface DbClient {
  call<T>(method: WorkerMethod, params?: unknown): Promise<T>;
  dispose(): void;
}
