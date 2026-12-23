export type CellType = "null" | "int" | "real" | "text" | "blob";

export interface CellData {
  t: CellType;
  v: string | number | null;
  /** Original length in characters (TEXT) or bytes (BLOB). */
  len?: number;
  /** True when the value was truncated for preview. */
  trunc?: boolean;
  /** First bytes of a BLOB as lowercase hex. */
  hex?: string;
}

export interface ColumnInfo {
  name: string;
  type: string;
  notNull: boolean;
  pk: number;
  defaultValue: string | null;
  hidden: number;
}

export interface SchemaObject {
  kind: "table" | "view";
  name: string;
  sql: string | null;
  columns: ColumnInfo[];
  withoutRowid: boolean;
  rowidAlias: string | null;
}

export interface DbSchema {
  sqliteVersion: string;
  pageSize: number;
  encoding: string;
  journalMode: string | null;
  applicationId: number;
  userVersion: number;
  objects: SchemaObject[];
}

export interface FileInfo {
  path: string;
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface SortSpec {
  column: string;
  direction: "asc" | "desc";
}

export interface PageParams {
  table: string;
  page: number;
  pageSize: number;
  sort?: SortSpec | null;
}

export interface PageResult {
  table: string;
  page: number;
  pageSize: number;
  offset: number;
  rows: CellData[][];
  hasMore: boolean;
  durationMs: number;
}

export interface CountParams {
  table: string;
  cap?: number;
}

export interface CountResult {
  count: number;
  capped: boolean;
}

export interface QueryParams {
  sql: string;
  maxRows?: number;
}

export interface QueryResult {
  columns: string[];
  rows: CellData[][];
  truncated: boolean;
  durationMs: number;
}

export type WorkerMethod = "getSchema" | "getPage" | "countRows" | "runQuery";

export interface WorkerRequest {
  id: number;
  method: WorkerMethod | "shutdown";
  params?: unknown;
}

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

export type HostMessage =
  | { type: "init"; schema: DbSchema; file: FileInfo }
  | { type: "initError"; message: string }
  | { type: "progress"; message: string }
  | { type: "callResult"; id: number; result: unknown }
  | { type: "callError"; id: number; message: string };
