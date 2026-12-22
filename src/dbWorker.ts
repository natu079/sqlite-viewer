import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import type { StatementSync } from "node:sqlite";
import type {
  CellData,
  ColumnInfo,
  CountParams,
  CountResult,
  DbSchema,
  PageParams,
  PageResult,
  QueryParams,
  QueryResult,
  SchemaObject,
  WorkerRequest,
  WorkerResponse,
} from "./protocol";

const TEXT_PREVIEW_CHARS = 1000;
const BLOB_PREVIEW_BYTES = 16;
const QUERY_TEXT_PREVIEW_CHARS = 2000;
const MAX_PAGE_SIZE = 1000;
const MAX_QUERY_ROWS = 500;
const DEFAULT_COUNT_CAP = 100_000;
const MAX_COUNT_CAP = 1_000_000;

let db: DatabaseSync | null = null;
let cachedSchema: DbSchema | null = null;

function getDb(): DatabaseSync {
  if (db) return db;
  const data = workerData as { dbPath?: unknown } | undefined;
  if (!data || typeof data.dbPath !== "string" || data.dbPath.length === 0) {
    throw new Error("データベースのパスが指定されていません");
  }
  const connection = new DatabaseSync(data.dbPath, { readOnly: true });
  try {
    // 読み取り専用ビューアーとして徹底する
    connection.exec("PRAGMA query_only = ON");
    connection.exec("PRAGMA busy_timeout = 3000");
  } catch (error) {
    try {
      connection.close();
    } catch {
      // ignore
    }
    throw error;
  }
  db = connection;
  return connection;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function nowMs(): number {
  return performance.now();
}

function getPragma(connection: DatabaseSync, pragma: string): unknown {
  try {
    const row = connection.prepare(`PRAGMA ${pragma}`).get() as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const values = Object.values(row);
    return values.length > 0 ? values[0] : null;
  } catch {
    return null;
  }
}

function readSchema(): DbSchema {
  const connection = getDb();
  const versionRow = connection
    .prepare("SELECT sqlite_version() AS v")
    .get() as { v?: unknown } | undefined;

  const rawObjects = connection
    .prepare(
      `SELECT type, name, sql
         FROM sqlite_master
        WHERE type IN ('table', 'view')
          AND name NOT LIKE 'sqlite_%'
        ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END,
                 name COLLATE NOCASE`
    )
    .all() as Array<{ type?: unknown; name?: unknown; sql?: unknown }>;

  const columnStmt = connection.prepare(
    `SELECT *
       FROM pragma_table_xinfo(?)
      ORDER BY cid`
  );

  const objects: SchemaObject[] = [];

  for (const raw of rawObjects) {
    const type = raw.type === "view" ? "view" : "table";
    const name = String(raw.name ?? "");
    const sql = raw.sql == null ? null : String(raw.sql);
    if (!name) continue;

    let columns: ColumnInfo[] = [];
    try {
      const rawColumns = columnStmt.all(name) as Array<Record<string, unknown>>;
      columns = rawColumns
        .map((col) => ({
          name: String(col.name ?? ""),
          type: col.type == null ? "" : String(col.type),
          notNull: Number(col.notnull ?? 0) !== 0,
          pk: Number(col.pk ?? 0),
          defaultValue: col.dflt_value == null ? null : String(col.dflt_value),
          hidden: Number(col.hidden ?? 0),
        }))
        // hidden === 1 は仮想テーブルの隠し列。生成列 (2, 3) は表示する。
        .filter((col) => col.name.length > 0 && col.hidden !== 1);
    } catch {
      columns = [];
    }

    const withoutRowid =
      type === "table" && /\bWITHOUT\s+ROWID\b/i.test(sql ?? "");
    let rowidAlias: string | null = null;
    if (type === "table" && !withoutRowid) {
      const pkColumns = columns.filter((col) => col.pk > 0);
      if (
        pkColumns.length === 1 &&
        pkColumns[0] !== undefined &&
        /^INTEGER$/i.test(pkColumns[0].type.trim())
      ) {
        rowidAlias = pkColumns[0].name;
      }
    }

    objects.push({
      kind: type,
      name,
      sql,
      columns,
      withoutRowid,
      rowidAlias,
    });
  }

  const pageSize = Number(getPragma(connection, "page_size") ?? 0);
  const encoding = String(getPragma(connection, "encoding") ?? "");
  const journalModeRaw = getPragma(connection, "journal_mode");
  const applicationId = Number(getPragma(connection, "application_id") ?? 0);
  const userVersion = Number(getPragma(connection, "user_version") ?? 0);

  return {
    sqliteVersion: String(versionRow?.v ?? ""),
    pageSize: Number.isFinite(pageSize) ? pageSize : 0,
    encoding,
    journalMode: journalModeRaw == null ? null : String(journalModeRaw),
    applicationId: Number.isFinite(applicationId) ? applicationId : 0,
    userVersion: Number.isFinite(userVersion) ? userVersion : 0,
    objects,
  };
}

function closeConnection(): void {
  if (!db) return;
  try {
    db.close();
  } catch {
    // ignore
  }
  db = null;
}

function getSchema(): DbSchema {
  try {
    // 更新 (リフレッシュ) 時は接続を開き直し、ファイル差し替えにも追従する
    closeConnection();
    const schema = readSchema();
    cachedSchema = schema;
    return schema;
  } catch (error) {
    closeConnection();
    cachedSchema = null;
    throw error;
  }
}

function findObject(name: string, reloadFirst: boolean): SchemaObject {
  if (!cachedSchema || reloadFirst) getSchema();

  let found = cachedSchema?.objects.find((obj) => obj.name === name);
  if (!found && !reloadFirst) {
    // 別の接続でスキーマが変わった可能性があるので一度だけ読み直す
    getSchema();
    found = cachedSchema?.objects.find((obj) => obj.name === name);
  }
  if (found) return found;
  throw new Error(`テーブルまたはビューが見つかりません: ${name}`);
}

function toBigIntJsonValue(value: unknown): number | string | null {
  if (typeof value === "bigint") {
    if (
      value >= BigInt(Number.MIN_SAFE_INTEGER) &&
      value <= BigInt(Number.MAX_SAFE_INTEGER)
    ) {
      return Number(value);
    }
    return value.toString();
  }
  if (typeof value === "number") return value;
  if (typeof value === "string") return value;
  return null;
}

function numericLength(value: unknown): number | undefined {
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.length > 0) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function convertPageRow(row: Record<string, unknown>, columnCount: number): CellData[] {
  const cells: CellData[] = [];
  for (let i = 0; i < columnCount; i++) {
    const type = String(row[`t${i}`] ?? "null");
    const value = row[`v${i}`];
    const len = numericLength(row[`l${i}`]);
    const hex = row[`h${i}`];

    switch (type) {
      case "null":
        cells.push({ t: "null", v: null });
        break;
      case "integer":
        cells.push({ t: "int", v: toBigIntJsonValue(value) });
        break;
      case "real": {
        const num = typeof value === "number" ? value : Number(value);
        cells.push({ t: "real", v: Number.isFinite(num) ? num : String(value ?? "") });
        break;
      }
      case "text": {
        const text = value == null ? "" : String(value);
        const fullLength = len ?? text.length;
        cells.push({
          t: "text",
          v: text,
          len: fullLength,
          trunc: fullLength > text.length,
        });
        break;
      }
      case "blob":
        cells.push({
          t: "blob",
          v: null,
          len: len ?? 0,
          hex: typeof hex === "string" ? hex : "",
        });
        break;
      default:
        cells.push({ t: "text", v: value == null ? "" : String(value) });
        break;
    }
  }
  return cells;
}

function convertGenericValue(value: unknown): CellData {
  if (value === null || value === undefined) {
    return { t: "null", v: null };
  }
  if (typeof value === "bigint") {
    return { t: "int", v: toBigIntJsonValue(value) };
  }
  if (typeof value === "number") {
    return { t: Number.isInteger(value) ? "int" : "real", v: value };
  }
  if (typeof value === "string") {
    const text =
      value.length > QUERY_TEXT_PREVIEW_CHARS
        ? value.slice(0, QUERY_TEXT_PREVIEW_CHARS)
        : value;
    return {
      t: "text",
      v: text,
      len: value.length,
      trunc: value.length > QUERY_TEXT_PREVIEW_CHARS,
    };
  }
  if (value instanceof Uint8Array) {
    const preview = value.subarray(0, BLOB_PREVIEW_BYTES);
    return {
      t: "blob",
      v: null,
      len: value.byteLength,
      hex: Buffer.from(preview).toString("hex"),
    };
  }
  return { t: "text", v: String(value) };
}

function parseIntParam(value: unknown, fallback: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.trunc(n);
}

function parsePageParams(raw: unknown): PageParams {
  if (!raw || typeof raw !== "object") {
    throw new Error("ページ取得のパラメーターが不正です");
  }
  const obj = raw as Record<string, unknown>;
  const table = typeof obj.table === "string" ? obj.table : "";
  if (!table) throw new Error("テーブル名が指定されていません");

  let sort: PageParams["sort"] = null;
  if (obj.sort && typeof obj.sort === "object") {
    const rawSort = obj.sort as Record<string, unknown>;
    const column = typeof rawSort.column === "string" ? rawSort.column : "";
    const direction = rawSort.direction === "desc" ? "desc" : "asc";
    if (column) sort = { column, direction };
  }

  return {
    table,
    page: Math.max(1, parseIntParam(obj.page, 1)),
    pageSize: Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, parseIntParam(obj.pageSize, 200))
    ),
    sort,
  };
}

function getPage(rawParams: unknown): PageResult {
  const params = parsePageParams(rawParams);
  const connection = getDb();
  const object = findObject(params.table, false);

  const pageSize = params.pageSize;
  const page = params.page;
  const offset = (page - 1) * pageSize;

  if (object.columns.length === 0) {
    return {
      table: object.name,
      page,
      pageSize,
      offset,
      rows: [],
      hasMore: false,
      durationMs: 0,
    };
  }

  // 大きな TEXT / BLOB をそのまま転送しないよう、SQL 側でプレビュー用に切り出す
  const selectParts: string[] = [];
  object.columns.forEach((column, index) => {
    const ident = quoteIdent(column.name);
    const typeExpr = `typeof(${ident})`;
    selectParts.push(
      `CASE WHEN ${typeExpr} IN ('integer', 'real') THEN ${ident} ` +
        `WHEN ${typeExpr} = 'blob' THEN NULL ` +
        `ELSE substr(${ident}, 1, ${TEXT_PREVIEW_CHARS}) END AS v${index}`,
      `${typeExpr} AS t${index}`,
      `length(${ident}) AS l${index}`,
      `CASE WHEN ${typeExpr} = 'blob' THEN lower(hex(substr(${ident}, 1, ${BLOB_PREVIEW_BYTES}))) ELSE NULL END AS h${index}`
    );
  });

  let orderBy = "";
  if (params.sort) {
    const sortColumn = object.columns.find(
      (column) => column.name === params.sort?.column
    );
    if (!sortColumn) {
      throw new Error(`列が見つかりません: ${params.sort.column}`);
    }
    orderBy = ` ORDER BY ${quoteIdent(sortColumn.name)} ${
      params.sort.direction === "desc" ? "DESC" : "ASC"
    }`;
  }

  const sql =
    `SELECT ${selectParts.join(", ")} ` +
    `FROM ${quoteIdent(object.name)}${orderBy} LIMIT ? OFFSET ?`;

  const started = nowMs();
  const stmt = connection.prepare(sql);
  if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(true);
  const rawRows = stmt.all(pageSize + 1, offset) as Array<Record<string, unknown>>;

  const hasMore = rawRows.length > pageSize;
  const limited = hasMore ? rawRows.slice(0, pageSize) : rawRows;
  const rows = limited.map((row) => convertPageRow(row, object.columns.length));

  return {
    table: object.name,
    page,
    pageSize,
    offset,
    rows,
    hasMore,
    durationMs: nowMs() - started,
  };
}

function countRows(rawParams: unknown): CountResult {
  if (!rawParams || typeof rawParams !== "object") {
    throw new Error("件数取得のパラメーターが不正です");
  }
  const obj = rawParams as Record<string, unknown>;
  const table = typeof obj.table === "string" ? obj.table : "";
  if (!table) throw new Error("テーブル名が指定されていません");
  const cap = Math.min(
    MAX_COUNT_CAP,
    Math.max(1, parseIntParam((rawParams as CountParams).cap, DEFAULT_COUNT_CAP))
  );

  const connection = getDb();
  const object = findObject(table, false);
  // LIMIT 付きのサブクエリで上限まで数える。巨大テーブルでも待たされない。
  const stmt = connection.prepare(
    `SELECT COUNT(*) AS n FROM (SELECT 1 FROM ${quoteIdent(object.name)} LIMIT ?)`
  );
  const row = stmt.get(cap + 1) as { n?: unknown } | undefined;
  const count = Number(row?.n ?? 0);
  if (count > cap) return { count: cap, capped: true };
  return { count: Number.isFinite(count) ? count : 0, capped: false };
}

function runQuery(rawParams: unknown): QueryResult {
  if (!rawParams || typeof rawParams !== "object") {
    throw new Error("クエリのパラメーターが不正です");
  }
  const params = rawParams as Partial<QueryParams>;
  const sql = typeof params.sql === "string" ? params.sql.trim() : "";
  if (!sql) throw new Error("SQL を入力してください");
  const maxRows = Math.min(
    MAX_QUERY_ROWS,
    Math.max(1, parseIntParam(params.maxRows, MAX_QUERY_ROWS))
  );

  const connection = getDb();
  const started = nowMs();

  let stmt: StatementSync;
  try {
    stmt = connection.prepare(sql);
  } catch (error) {
    throw new Error(errorMessage(error));
  }

  let columns: string[] = [];
  try {
    const statementWithColumns = stmt as StatementSync & {
      columns?: () => Array<{ name?: unknown }>;
    };
    if (typeof statementWithColumns.columns === "function") {
      const info = statementWithColumns.columns();
      if (Array.isArray(info)) {
        columns = info.map((column) => String(column.name ?? ""));
      }
    }
  } catch {
    columns = [];
  }

  if (typeof stmt.setReadBigInts === "function") stmt.setReadBigInts(true);

  // 同名の列 (JOIN したときの id など) を取りこぼさないよう、対応していれば配列で受け取る
  const statementWithArrays = stmt as StatementSync & {
    setReturnArrays?: (enabled: boolean) => void;
  };
  const useArrays =
    columns.length > 0 && typeof statementWithArrays.setReturnArrays === "function";
  if (useArrays) statementWithArrays.setReturnArrays?.(true);

  const rows: CellData[][] = [];
  let truncated = false;

  const iterator = stmt.iterate();
  if (useArrays) {
    for (const rawRow of iterator as Iterable<unknown>) {
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      const values = Array.isArray(rawRow) ? rawRow : [];
      rows.push(
        columns.map((_, index) => convertGenericValue(values[index]))
      );
    }
  } else {
    for (const row of iterator as Iterable<Record<string, unknown>>) {
      if (columns.length === 0) {
        columns = Object.keys(row);
      }
      if (rows.length >= maxRows) {
        truncated = true;
        break;
      }
      rows.push(
        columns.map((columnName) => convertGenericValue(row[columnName]))
      );
    }
  }

  return {
    columns,
    rows,
    truncated,
    durationMs: nowMs() - started,
  };
}

function dispatch(method: unknown, params: unknown): unknown {
  switch (method) {
    case "getSchema":
      return getSchema();
    case "getPage":
      return getPage(params);
    case "countRows":
      return countRows(params);
    case "runQuery":
      return runQuery(params);
    default:
      throw new Error(`未対応の操作です: ${String(method)}`);
  }
}

function shutdown(): void {
  closeConnection();
}

const port = parentPort;

if (port) {
  port.on("message", (message: WorkerRequest) => {
    if (!message || typeof message !== "object") return;
    if (message.method === "shutdown") {
      shutdown();
      port.close();
      return;
    }
    try {
      const result = dispatch(message.method, message.params);
      const response: WorkerResponse = { id: message.id, ok: true, result };
      port.postMessage(response);
    } catch (error) {
      const response: WorkerResponse = {
        id: message.id,
        ok: false,
        error: errorMessage(error),
      };
      port.postMessage(response);
    }
  });

  process.on("exit", shutdown);
}
