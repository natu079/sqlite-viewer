import type {
  CellData,
  ColumnInfo,
  CountResult,
  DbSchema,
  FileInfo,
  HostMessage,
  PageResult,
  QueryResult,
  SchemaObject,
  SortSpec,
  WorkerMethod,
} from "../protocol";
import { VirtualGrid } from "./grid";
import type { GridColumn, GridSelection, GridSort } from "./grid";
import "./style.css";
import {
  columnWidth,
  createElement,
  errorText,
  formatBytes,
  formatNumber,
} from "./util";

declare function acquireVsCodeApi(): {
  postMessage(message: unknown): void;
};

const vscode = acquireVsCodeApi();

const COUNT_CAP = 100_000;
const MAX_QUERY_ROWS = 500;
const PAGE_CACHE_LIMIT = 40;

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing element #${id}`);
  return element as T;
}

const fileNameEl = byId<HTMLDivElement>("file-name");
const fileMetaEl = byId<HTMLDivElement>("file-meta");
const refreshBtn = byId<HTMLButtonElement>("refresh-btn");
const schemaFilterInput = byId<HTMLInputElement>("schema-filter");
const schemaList = byId<HTMLDivElement>("schema-list");
const tabDataBtn = byId<HTMLButtonElement>("tab-data");
const tabSqlBtn = byId<HTMLButtonElement>("tab-sql");
const tabContext = byId<HTMLSpanElement>("tab-context");
const viewData = byId<HTMLElement>("view-data");
const viewSql = byId<HTMLElement>("view-sql");
const currentTableEl = byId<HTMLSpanElement>("current-table");
const sortBadge = byId<HTMLSpanElement>("sort-badge");
const firstPageBtn = byId<HTMLButtonElement>("first-page");
const prevPageBtn = byId<HTMLButtonElement>("prev-page");
const nextPageBtn = byId<HTMLButtonElement>("next-page");
const pageInput = byId<HTMLInputElement>("page-input");
const pageSizeSelect = byId<HTMLSelectElement>("page-size");
const dataGridEl = byId<HTMLDivElement>("data-grid");
const dataOverlay = byId<HTMLDivElement>("data-overlay");
const dataEmpty = byId<HTMLDivElement>("data-empty");
const dataStatus = byId<HTMLDivElement>("data-status");
const sqlInput = byId<HTMLTextAreaElement>("sql-input");
const runQueryBtn = byId<HTMLButtonElement>("run-query");
const sqlStatus = byId<HTMLSpanElement>("sql-status");
const sqlGridEl = byId<HTMLDivElement>("sql-grid");
const sqlOverlay = byId<HTMLDivElement>("sql-overlay");
const sqlEmpty = byId<HTMLDivElement>("sql-empty");
const cellInspector = byId<HTMLElement>("cell-inspector");
const inspectorTitle = byId<HTMLSpanElement>("inspector-title");
const inspectorBody = byId<HTMLPreElement>("inspector-body");
const copyCellBtn = byId<HTMLButtonElement>("copy-cell");
const closeInspectorBtn = byId<HTMLButtonElement>("close-inspector");
const errorScreen = byId<HTMLDivElement>("error-screen");
const errorMessage = byId<HTMLPreElement>("error-message");
const retryBtn = byId<HTMLButtonElement>("retry-btn");

interface AppState {
  schema: DbSchema | null;
  file: FileInfo | null;
  selectedTable: string | null;
  expanded: Set<string>;
  sidebarFilter: string;
  tab: "data" | "sql";
  page: number;
  pageSize: number;
  sort: SortSpec | null;
  pageResult: PageResult | null;
  loadingData: boolean;
  dataError: string | null;
  counts: Map<string, CountResult>;
  countLoading: Set<string>;
  pageCache: Map<string, PageResult>;
  inFlightPages: Map<string, Promise<PageResult>>;
  pageRequestToken: number;
  queryResult: QueryResult | null;
  queryError: string | null;
  queryLoading: boolean;
  queryToken: number;
  sqlInitialized: boolean;
}

const state: AppState = {
  schema: null,
  file: null,
  selectedTable: null,
  expanded: new Set<string>(),
  sidebarFilter: "",
  tab: "data",
  page: 1,
  pageSize: 200,
  sort: null,
  pageResult: null,
  loadingData: false,
  dataError: null,
  counts: new Map<string, CountResult>(),
  countLoading: new Set<string>(),
  pageCache: new Map<string, PageResult>(),
  inFlightPages: new Map<string, Promise<PageResult>>(),
  pageRequestToken: 0,
  queryResult: null,
  queryError: null,
  queryLoading: false,
  queryToken: 0,
  sqlInitialized: false,
};

// ---------------------------------------------------------------------------
// Extension host RPC
// ---------------------------------------------------------------------------

let nextCallId = 1;
const pendingCalls = new Map<
  number,
  { resolve: (value: unknown) => void; reject: (reason: Error) => void }
>();

function call<T>(method: WorkerMethod, params?: unknown): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const id = nextCallId++;
    pendingCalls.set(id, {
      resolve: resolve as (value: unknown) => void,
      reject,
    });
    vscode.postMessage({ type: "call", id, method, params });
  });
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function quoteSqlIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function cacheKey(
  table: string,
  page: number,
  pageSize: number,
  sort: SortSpec | null
): string {
  const sortKey = sort ? `${sort.column}:${sort.direction}` : "";
  return `${table}\u0000${page}\u0000${pageSize}\u0000${sortKey}`;
}

function sameSort(a: SortSpec | null, b: SortSpec | null): boolean {
  if (!a || !b) return a === b;
  return a.column === b.column && a.direction === b.direction;
}

function runtimeTypeLabel(cell: CellData): string {
  switch (cell.t) {
    case "null":
      return "NULL";
    case "int":
      return "INTEGER";
    case "real":
      return "REAL";
    case "text":
      return "TEXT";
    case "blob":
      return "BLOB";
  }
}

function describeCell(cell: CellData): {
  body: string;
  copyText: string;
  meta: string;
} {
  switch (cell.t) {
    case "null":
      return { body: "NULL", copyText: "NULL", meta: "" };
    case "int":
    case "real": {
      const text = String(cell.v ?? "");
      return { body: text, copyText: text, meta: "" };
    }
    case "blob": {
      const length = cell.len ?? 0;
      const hex = cell.hex ?? "";
      const previewBytes = hex.length / 2;
      const tail =
        previewBytes < length
          ? `\n\n${formatNumber(length)} バイト（先頭 ${previewBytes} バイトを表示）`
          : `\n\n${formatNumber(length)} バイト`;
      return {
        body: `0x${hex}${previewBytes < length ? "…" : ""}${tail}`,
        copyText: `0x${hex}`,
        meta: `（${formatNumber(length)} バイト）`,
      };
    }
    case "text": {
      const text = String(cell.v ?? "");
      const length = cell.len ?? text.length;
      let body = text.length === 0 ? "(空文字)" : text;
      if (cell.trunc || text.length < length) {
        body += `\n\n…（全 ${formatNumber(length)} 文字のうち先頭 ${formatNumber(text.length)} 文字を表示）`;
      }
      return {
        body,
        copyText: text,
        meta: `（全 ${formatNumber(length)} 文字）`,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Inspector
// ---------------------------------------------------------------------------

let currentInspector: { copyText: string } | null = null;
let copyFeedbackTimer = 0;

function showInspector(selection: GridSelection): void {
  const described = describeCell(selection.cell);
  currentInspector = { copyText: described.copyText };
  inspectorTitle.textContent =
    `${selection.columnName} ・ ${runtimeTypeLabel(selection.cell)}${described.meta} ・ 行 ${formatNumber(selection.rowNumber)}`;
  inspectorBody.textContent = described.body;
  inspectorBody.scrollTop = 0;
  inspectorBody.scrollLeft = 0;
  copyCellBtn.textContent = "コピー";
  cellInspector.classList.remove("hidden");
}

function hideInspector(): void {
  currentInspector = null;
  cellInspector.classList.add("hidden");
  inspectorTitle.textContent = "";
  inspectorBody.textContent = "";
  copyCellBtn.textContent = "コピー";
}

function copyInspectorValue(): void {
  if (!currentInspector) return;
  vscode.postMessage({ type: "copy", text: currentInspector.copyText });
  copyCellBtn.textContent = "コピーしました";
  window.clearTimeout(copyFeedbackTimer);
  copyFeedbackTimer = window.setTimeout(() => {
    copyCellBtn.textContent = "コピー";
  }, 1200);
}

function closeInspectorAndSelection(): void {
  hideInspector();
  dataGrid.clearSelection();
  sqlGrid.clearSelection();
}

// ---------------------------------------------------------------------------
// Grids
// ---------------------------------------------------------------------------

const dataGrid = new VirtualGrid(dataGridEl, {
  onSelect: (selection) => showInspector(selection),
  onHeaderClick: (columnIndex) => handleHeaderClick(columnIndex),
});

const sqlGrid = new VirtualGrid(sqlGridEl, {
  onSelect: (selection) => showInspector(selection),
});

// ---------------------------------------------------------------------------
// Schema sidebar
// ---------------------------------------------------------------------------

function findObject(name: string): SchemaObject | undefined {
  return state.schema?.objects.find((object) => object.name === name);
}

function selectedObject(): SchemaObject | undefined {
  return state.selectedTable ? findObject(state.selectedTable) : undefined;
}

function toggleExpanded(name: string): void {
  if (state.expanded.has(name)) {
    state.expanded.delete(name);
  } else {
    state.expanded.add(name);
  }
  renderSchemaSidebar();
}

function buildSchemaItem(object: SchemaObject, filter: string): HTMLElement {
  const item = createElement("div", "schema-item");
  const isExpanded = state.expanded.has(object.name);
  const nameMatches =
    filter.length > 0 && object.name.toLowerCase().includes(filter);
  const matchedColumns =
    filter.length > 0 && !nameMatches
      ? object.columns.filter((column) =>
          column.name.toLowerCase().includes(filter)
        )
      : [];
  const showColumns = isExpanded || nameMatches || matchedColumns.length > 0;

  const row = createElement(
    "div",
    `schema-row${object.name === state.selectedTable ? " active" : ""}`
  );
  row.setAttribute("role", "treeitem");
  row.setAttribute(
    "aria-selected",
    object.name === state.selectedTable ? "true" : "false"
  );
  row.title = `${object.kind === "table" ? "テーブル" : "ビュー"}: ${object.name} (${object.columns.length} 列)`;
  row.addEventListener("click", () => selectObject(object.name));

  const twisty = createElement("span", "twisty", showColumns ? "▾" : "▸");
  twisty.title = showColumns ? "列を隠す" : "列を表示";
  twisty.addEventListener("click", (event) => {
    event.stopPropagation();
    toggleExpanded(object.name);
  });

  row.append(
    twisty,
    createElement(
      "span",
      "schema-icon",
      object.kind === "table" ? "▦" : "◫"
    ),
    createElement("span", "schema-name", object.name),
    createElement("span", "schema-count", String(object.columns.length))
  );
  item.appendChild(row);

  if (showColumns) {
    const columnList = createElement("div", "column-list");
    const columns =
      isExpanded || nameMatches ? object.columns : matchedColumns;
    for (const column of columns) {
      const columnRow = createElement("div", "column-row");
      columnRow.title = `${column.name}${column.type ? ` (${column.type})` : ""}${column.pk > 0 ? " — 主キー" : ""}`;
      columnRow.appendChild(createElement("span", "column-name", column.name));
      if (column.type) {
        columnRow.appendChild(
          createElement("span", "column-type", column.type)
        );
      }
      if (column.pk > 0) {
        columnRow.appendChild(createElement("span", "pk-badge", "PK"));
      }
      columnList.appendChild(columnRow);
    }
    item.appendChild(columnList);
  }

  return item;
}

function renderSchemaSidebar(): void {
  const schema = state.schema;
  if (!schema) {
    schemaList.replaceChildren(
      createElement("div", "schema-empty", "読み込み中…")
    );
    return;
  }

  const scrollTop = schemaList.scrollTop;
  const filter = state.sidebarFilter.trim().toLowerCase();
  const objects = schema.objects.filter((object) => {
    if (filter.length === 0) return true;
    if (object.name.toLowerCase().includes(filter)) return true;
    return object.columns.some((column) =>
      column.name.toLowerCase().includes(filter)
    );
  });

  if (objects.length === 0) {
    const message =
      schema.objects.length === 0
        ? "テーブルもビューもありません"
        : "一致する項目がありません";
    schemaList.replaceChildren(
      createElement("div", "schema-empty", message)
    );
    return;
  }

  const fragment = document.createDocumentFragment();
  const addGroup = (label: string, items: SchemaObject[]): void => {
    if (items.length === 0) return;
    fragment.appendChild(
      createElement("div", "schema-section", `${label} (${items.length})`)
    );
    for (const object of items) {
      fragment.appendChild(buildSchemaItem(object, filter));
    }
  };

  addGroup(
    "テーブル",
    objects.filter((object) => object.kind === "table")
  );
  addGroup(
    "ビュー",
    objects.filter((object) => object.kind === "view")
  );

  schemaList.replaceChildren(fragment);
  schemaList.scrollTop = scrollTop;
}

// ---------------------------------------------------------------------------
// Data view
// ---------------------------------------------------------------------------

let countTimer = 0;
let prefetchTimer = 0;

function renderFileInfo(): void {
  const file = state.file;
  const schema = state.schema;
  if (!file) return;
  fileNameEl.textContent = file.name;
  fileNameEl.title = file.path;
  const parts: string[] = [formatBytes(file.sizeBytes)];
  if (schema) {
    if (schema.sqliteVersion) parts.push(`SQLite ${schema.sqliteVersion}`);
    if (schema.encoding) parts.push(schema.encoding);
    if (schema.pageSize > 0) parts.push(`${schema.pageSize} B/page`);
    if (schema.journalMode) parts.push(schema.journalMode.toUpperCase());
  }
  fileMetaEl.textContent = parts.join(" ・ ");
}

function fetchPage(
  table: string,
  page: number,
  pageSize: number,
  sort: SortSpec | null
): Promise<PageResult> {
  const key = cacheKey(table, page, pageSize, sort);
  const cached = state.pageCache.get(key);
  if (cached) {
    // 直近使ったページをキャッシュの新しい位置へ
    state.pageCache.delete(key);
    state.pageCache.set(key, cached);
    return Promise.resolve(cached);
  }

  const existing = state.inFlightPages.get(key);
  if (existing) return existing;

  const promise = call<PageResult>("getPage", {
    table,
    page,
    pageSize,
    sort,
  })
    .then((result) => {
      state.pageCache.set(key, result);
      if (state.pageCache.size > PAGE_CACHE_LIMIT) {
        const oldest = state.pageCache.keys().next().value;
        if (oldest !== undefined) state.pageCache.delete(oldest);
      }
      return result;
    })
    .finally(() => {
      state.inFlightPages.delete(key);
    });

  state.inFlightPages.set(key, promise);
  return promise;
}

function applyPageResult(result: PageResult): void {
  const object = findObject(result.table);
  if (!object) return;
  state.pageResult = result;
  state.dataError = null;

  const columns: GridColumn[] = object.columns.map((column: ColumnInfo) => ({
    name: column.name,
    type: column.type,
    width: columnWidth(column.name, column.type),
  }));
  const sort: GridSort | null = state.sort ? { ...state.sort } : null;
  dataGrid.setData(columns, result.rows, result.offset, sort, true);
}

function scheduleCount(table: string): void {
  const object = findObject(table);
  if (!object || object.kind !== "table") return;
  if (state.counts.has(table)) return;

  window.clearTimeout(countTimer);
  countTimer = window.setTimeout(() => {
    countTimer = 0;
    if (state.selectedTable !== table || state.counts.has(table)) return;
    state.countLoading.add(table);
    renderStatusBar();
    void call<CountResult>("countRows", { table, cap: COUNT_CAP })
      .then((result) => {
        state.countLoading.delete(table);
        state.counts.set(table, result);
        if (state.selectedTable === table) renderStatusBar();
      })
      .catch(() => {
        state.countLoading.delete(table);
        if (state.selectedTable === table) renderStatusBar();
      });
  }, 250);
}

function schedulePrefetch(result: PageResult): void {
  if (!result.hasMore) return;
  window.clearTimeout(prefetchTimer);
  const table = result.table;
  const page = result.page;
  const nextPage = page + 1;
  const pageSize = result.pageSize;
  const sort: SortSpec | null = state.sort ? { ...state.sort } : null;

  prefetchTimer = window.setTimeout(() => {
    prefetchTimer = 0;
    if (state.selectedTable !== table) return;
    if (state.page !== page || state.pageSize !== pageSize) return;
    if (!sameSort(state.sort, sort)) return;
    const key = cacheKey(table, nextPage, pageSize, sort);
    if (state.pageCache.has(key) || state.inFlightPages.has(key)) return;
    void fetchPage(table, nextPage, pageSize, sort).catch(() => {});
  }, 120);
}

function loadPage(): void {
  const table = state.selectedTable;
  const object = table ? findObject(table) : undefined;
  if (!table || !object) {
    renderDataArea();
    return;
  }

  const token = ++state.pageRequestToken;
  const key = cacheKey(table, state.page, state.pageSize, state.sort);
  const cached = state.pageCache.get(key);

  hideInspector();
  dataGrid.clearSelection();
  state.dataError = null;

  if (cached) {
    state.loadingData = false;
    applyPageResult(cached);
    renderDataArea();
    scheduleCount(table);
    schedulePrefetch(cached);
    return;
  }

  state.loadingData = true;
  renderDataArea();

  void fetchPage(table, state.page, state.pageSize, state.sort)
    .then((result) => {
      if (token !== state.pageRequestToken || state.selectedTable !== table) {
        return;
      }
      state.loadingData = false;
      applyPageResult(result);
      renderDataArea();
      scheduleCount(table);
      schedulePrefetch(result);
    })
    .catch((error: unknown) => {
      if (token !== state.pageRequestToken || state.selectedTable !== table) {
        return;
      }
      state.loadingData = false;
      state.pageResult = null;
      state.dataError = errorText(error);
      dataGrid.clear();
      renderDataArea();
    });
}

function renderDataToolbar(): void {
  const object = selectedObject();
  currentTableEl.textContent = object
    ? object.name
    : state.schema && state.schema.objects.length === 0
      ? "テーブルがありません"
      : "テーブルを選択してください";
  currentTableEl.title = object ? object.name : "";

  if (state.sort) {
    sortBadge.classList.remove("hidden");
    sortBadge.textContent =
      `${state.sort.column} ${state.sort.direction === "asc" ? "↑ 昇順" : "↓ 降順"}`;
  } else {
    sortBadge.classList.add("hidden");
    sortBadge.textContent = "";
  }

  const loading = state.loadingData;
  firstPageBtn.disabled = loading || state.page <= 1;
  prevPageBtn.disabled = loading || state.page <= 1;
  nextPageBtn.disabled = loading || !state.pageResult?.hasMore;
  pageInput.disabled = loading;
  pageInput.value = String(state.page);
  pageSizeSelect.disabled = loading;
  pageSizeSelect.value = String(state.pageSize);
}

function renderStatusBar(): void {
  const table = state.selectedTable;
  const parts: string[] = [];

  if (state.loadingData) {
    parts.push("読み込み中…");
  } else if (state.dataError) {
    parts.push("読み込みに失敗しました");
  } else if (
    table &&
    state.pageResult &&
    state.pageResult.table === table
  ) {
    const count = state.pageResult.rows.length;
    if (count > 0) {
      parts.push(
        `行 ${formatNumber(state.pageResult.offset + 1)}–${formatNumber(state.pageResult.offset + count)}`
      );
    } else {
      parts.push("0 行");
    }
    const total = state.counts.get(table);
    if (total) {
      parts.push(
        total.capped
          ? `${formatNumber(total.count)}+ 行`
          : `全 ${formatNumber(total.count)} 行`
      );
    } else if (state.countLoading.has(table)) {
      parts.push("件数取得中…");
    }
    parts.push(`${state.pageResult.durationMs.toFixed(1)} ms`);
  } else if (!table && state.schema) {
    parts.push(
      state.schema.objects.length === 0
        ? "テーブルもビューもありません"
        : "テーブルを選択してください"
    );
  }

  dataStatus.textContent = parts.join(" ・ ");
}

function renderDataArea(): void {
  renderDataToolbar();
  renderStatusBar();

  dataOverlay.classList.toggle("hidden", !state.loadingData);
  dataGridEl.classList.toggle("dimmed", state.loadingData);

  let emptyMessage: string | null = null;
  let isError = false;

  if (state.dataError) {
    emptyMessage = state.dataError;
    isError = true;
  } else if (!state.schema) {
    emptyMessage = "読み込み中…";
  } else if (!state.loadingData) {
    if (!state.selectedTable) {
      emptyMessage =
        state.schema.objects.length === 0
          ? "テーブルもビューもありません"
          : "テーブルを選択してください";
    } else if (
      state.pageResult &&
      state.pageResult.table === state.selectedTable &&
      state.pageResult.rows.length === 0
    ) {
      emptyMessage =
        state.page > 1 ? "このページには行がありません" : "行がありません";
    }
  }

  if (emptyMessage !== null) {
    dataEmpty.textContent = emptyMessage;
    dataEmpty.classList.toggle("error", isError);
    dataEmpty.classList.remove("hidden");
  } else {
    dataEmpty.classList.add("hidden");
  }
}

function selectObject(name: string): void {
  const object = findObject(name);
  if (!object) return;

  if (state.selectedTable === name && state.pageResult && !state.loadingData) {
    switchTab("data");
    return;
  }

  state.selectedTable = name;
  state.page = 1;
  state.sort = null;
  state.pageResult = null;
  state.loadingData = false;
  state.dataError = null;
  hideInspector();
  dataGrid.clear();
  dataGrid.clearSelection();
  switchTab("data");
  renderSchemaSidebar();
  loadPage();
}

function handleHeaderClick(columnIndex: number): void {
  const object = selectedObject();
  if (!object || state.loadingData) return;
  const column = object.columns[columnIndex];
  if (!column) return;

  const current = state.sort;
  if (!current || current.column !== column.name) {
    state.sort = { column: column.name, direction: "asc" };
  } else if (current.direction === "asc") {
    state.sort = { column: column.name, direction: "desc" };
  } else {
    state.sort = null;
  }
  state.page = 1;
  loadPage();
}

function goToPage(page: number): void {
  if (!state.selectedTable || state.loadingData) {
    pageInput.value = String(state.page);
    return;
  }
  let target = Math.trunc(page);
  if (!Number.isFinite(target) || target < 1) target = 1;

  const total = state.counts.get(state.selectedTable);
  if (total && !total.capped) {
    const maxPage = Math.max(1, Math.ceil(total.count / state.pageSize));
    if (target > maxPage) target = maxPage;
  }

  if (target === state.page) {
    pageInput.value = String(state.page);
    return;
  }
  state.page = target;
  pageInput.value = String(target);
  loadPage();
}

function commitPageInput(): void {
  const raw = pageInput.value.trim();
  const parsed = Number(raw);
  if (
    raw.length === 0 ||
    !Number.isFinite(parsed) ||
    !Number.isInteger(parsed) ||
    parsed < 1
  ) {
    pageInput.value = String(state.page);
    return;
  }
  goToPage(parsed);
}

// ---------------------------------------------------------------------------
// SQL view
// ---------------------------------------------------------------------------

function showSqlMessage(message: string, isError: boolean): void {
  sqlEmpty.textContent = message;
  sqlEmpty.classList.toggle("error", isError);
  sqlEmpty.classList.remove("hidden");
}

function runSql(): void {
  const sql = sqlInput.value.trim();
  if (sql.length === 0) {
    sqlStatus.textContent = "SQL を入力してください";
    sqlStatus.classList.add("error");
    return;
  }

  const token = ++state.queryToken;
  state.queryLoading = true;
  state.queryError = null;
  hideInspector();
  sqlGrid.clearSelection();
  sqlOverlay.classList.remove("hidden");
  sqlEmpty.classList.add("hidden");
  sqlGridEl.classList.add("dimmed");
  sqlStatus.textContent = "実行中…";
  sqlStatus.classList.remove("error");

  void call<QueryResult>("runQuery", { sql, maxRows: MAX_QUERY_ROWS })
    .then((result) => {
      if (token !== state.queryToken) return;
      state.queryLoading = false;
      state.queryResult = result;
      state.queryError = null;
      sqlGridEl.classList.remove("dimmed");
      sqlOverlay.classList.add("hidden");

      const columns: GridColumn[] = result.columns.map((name) => ({
        name,
        width: columnWidth(name),
      }));
      sqlGrid.setData(columns, result.rows, 0, null, true);

      if (result.rows.length === 0) {
        showSqlMessage("0 行が返されました", false);
      } else {
        sqlEmpty.classList.add("hidden");
      }

      const suffix = result.truncated
        ? `（先頭 ${MAX_QUERY_ROWS} 行のみ表示・続きあり）`
        : "";
      sqlStatus.textContent =
        `${formatNumber(result.rows.length)} 行${suffix} ・ ${result.durationMs.toFixed(1)} ms`;
      sqlStatus.classList.remove("error");
    })
    .catch((error: unknown) => {
      if (token !== state.queryToken) return;
      state.queryLoading = false;
      state.queryResult = null;
      const message = errorText(error);
      state.queryError = message;
      sqlGridEl.classList.remove("dimmed");
      sqlOverlay.classList.add("hidden");
      sqlGrid.clear();
      showSqlMessage(message, true);
      sqlStatus.textContent = "実行エラー";
      sqlStatus.classList.add("error");
    });
}

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

function syncTabUi(): void {
  const isData = state.tab === "data";
  tabDataBtn.classList.toggle("active", isData);
  tabSqlBtn.classList.toggle("active", !isData);
  viewData.classList.toggle("hidden", !isData);
  viewSql.classList.toggle("hidden", isData);
}

function switchTab(tab: "data" | "sql"): void {
  state.tab = tab;
  syncTabUi();
  hideInspector();
  dataGrid.clearSelection();
  sqlGrid.clearSelection();

  if (tab === "sql") {
    if (!state.sqlInitialized && sqlInput.value.trim().length === 0) {
      const table = state.selectedTable;
      sqlInput.value = table
        ? `SELECT * FROM ${quoteSqlIdent(table)} LIMIT 100;`
        : "SELECT name, type, sql FROM sqlite_master;";
      state.sqlInitialized = true;
    }
    if (!state.queryResult && !state.queryError) {
      showSqlMessage("クエリを実行するとここに結果が表示されます", false);
    }
    sqlGrid.refresh();
  } else {
    dataGrid.refresh();
  }
}

// ---------------------------------------------------------------------------
// Init / refresh
// ---------------------------------------------------------------------------

function resetQueryState(): void {
  state.queryResult = null;
  state.queryError = null;
  state.queryLoading = false;
  state.queryToken += 1;
  sqlInput.value = "";
  state.sqlInitialized = false;
  sqlStatus.textContent = "";
  sqlStatus.classList.remove("error");
  sqlOverlay.classList.add("hidden");
  sqlEmpty.classList.add("hidden");
  sqlGridEl.classList.remove("dimmed");
  sqlGrid.clear();
  sqlGrid.clearSelection();
}

function onInit(schema: DbSchema, file: FileInfo): void {
  state.schema = schema;
  state.file = file;
  state.selectedTable = null;
  state.expanded.clear();
  state.sidebarFilter = "";
  schemaFilterInput.value = "";
  state.page = 1;
  state.sort = null;
  state.pageResult = null;
  state.loadingData = false;
  state.dataError = null;
  state.counts.clear();
  state.countLoading.clear();
  state.pageCache.clear();
  state.inFlightPages.clear();
  state.pageRequestToken += 1;
  window.clearTimeout(countTimer);
  countTimer = 0;
  window.clearTimeout(prefetchTimer);
  prefetchTimer = 0;

  hideInspector();
  dataGrid.clear();
  dataGrid.clearSelection();
  resetQueryState();
  errorScreen.classList.add("hidden");
  retryBtn.disabled = false;
  retryBtn.textContent = "再試行";

  state.tab = "data";
  syncTabUi();
  renderFileInfo();
  renderSchemaSidebar();

  if (schema.objects.length === 0) {
    renderDataArea();
    switchTab("sql");
    return;
  }

  const first = schema.objects[0];
  if (!first) {
    renderDataArea();
    return;
  }
  state.expanded.add(first.name);
  selectObject(first.name);
}

function showInitError(message: string): void {
  errorMessage.textContent = message;
  errorScreen.classList.remove("hidden");
  retryBtn.disabled = false;
  retryBtn.textContent = "再試行";
}

async function refreshAll(): Promise<void> {
  if (!state.schema) return;
  refreshBtn.disabled = true;
  const activeTab = state.tab;
  const previousTable = state.selectedTable;
  try {
    const schema = await call<DbSchema>("getSchema");
    state.schema = schema;
    state.counts.clear();
    state.countLoading.clear();
    state.pageCache.clear();
    state.inFlightPages.clear();
    state.pageRequestToken += 1;
    window.clearTimeout(countTimer);
    countTimer = 0;
    window.clearTimeout(prefetchTimer);
    prefetchTimer = 0;
    state.page = 1;
    state.sort = null;
    state.pageResult = null;
    state.loadingData = false;
    state.dataError = null;
    hideInspector();
    dataGrid.clear();
    dataGrid.clearSelection();
    resetQueryState();
    renderFileInfo();
    renderSchemaSidebar();

    if (schema.objects.length === 0) {
      state.selectedTable = null;
      renderSchemaSidebar();
      renderDataArea();
      switchTab("sql");
      return;
    }

    const nextTable =
      previousTable && schema.objects.some((obj) => obj.name === previousTable)
        ? previousTable
        : schema.objects[0]?.name;
    if (!nextTable) {
      renderDataArea();
      return;
    }
    state.selectedTable = null;
    selectObject(nextTable);
    if (activeTab === "sql") switchTab("sql");
  } catch (error) {
    showInitError(errorText(error));
  } finally {
    refreshBtn.disabled = false;
  }
}

// ---------------------------------------------------------------------------
// Event wiring
// ---------------------------------------------------------------------------

tabDataBtn.addEventListener("click", () => switchTab("data"));
tabSqlBtn.addEventListener("click", () => switchTab("sql"));

schemaFilterInput.addEventListener("input", () => {
  state.sidebarFilter = schemaFilterInput.value;
  renderSchemaSidebar();
});
schemaFilterInput.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    schemaFilterInput.value = "";
    state.sidebarFilter = "";
    renderSchemaSidebar();
  }
});

firstPageBtn.addEventListener("click", () => goToPage(1));
prevPageBtn.addEventListener("click", () => goToPage(state.page - 1));
nextPageBtn.addEventListener("click", () => {
  if (state.pageResult?.hasMore) goToPage(state.page + 1);
});
pageInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    commitPageInput();
    pageInput.blur();
  } else if (event.key === "Escape") {
    pageInput.value = String(state.page);
    pageInput.blur();
  }
});
pageInput.addEventListener("blur", () => commitPageInput());
pageSizeSelect.addEventListener("change", () => {
  const size = Number(pageSizeSelect.value);
  if (!Number.isFinite(size) || size < 1) return;
  state.pageSize = size;
  state.page = 1;
  loadPage();
});

runQueryBtn.addEventListener("click", () => runSql());
sqlInput.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
    event.preventDefault();
    runSql();
    return;
  }
  if (event.key === "Tab") {
    event.preventDefault();
    const start = sqlInput.selectionStart;
    const end = sqlInput.selectionEnd;
    sqlInput.setRangeText("  ", start, end, "end");
  }
});

copyCellBtn.addEventListener("click", () => copyInspectorValue());
closeInspectorBtn.addEventListener("click", () => closeInspectorAndSelection());
refreshBtn.addEventListener("click", () => {
  void refreshAll();
});
retryBtn.addEventListener("click", () => {
  retryBtn.disabled = true;
  retryBtn.textContent = "再試行中…";
  vscode.postMessage({ type: "retry" });
});

window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !cellInspector.classList.contains("hidden")) {
    closeInspectorAndSelection();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "c") {
    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName;
    const inEditable =
      tagName === "INPUT" ||
      tagName === "TEXTAREA" ||
      target?.isContentEditable === true;
    const selectedText = window.getSelection()?.toString() ?? "";
    if (!inEditable && selectedText.length === 0 && currentInspector) {
      event.preventDefault();
      copyInspectorValue();
    }
  }
});

window.addEventListener("message", (event: MessageEvent<HostMessage>) => {
  const message = event.data;
  if (!message || typeof message !== "object") return;

  switch (message.type) {
    case "init":
      onInit(message.schema, message.file);
      break;
    case "initError":
      showInitError(message.message);
      break;
    case "progress":
      if (!state.schema) {
        dataEmpty.textContent = message.message;
        dataEmpty.classList.remove("error");
        dataEmpty.classList.remove("hidden");
      }
      break;
    case "callResult": {
      const pending = pendingCalls.get(message.id);
      if (pending) {
        pendingCalls.delete(message.id);
        pending.resolve(message.result);
      }
      break;
    }
    case "callError": {
      const pending = pendingCalls.get(message.id);
      if (pending) {
        pendingCalls.delete(message.id);
        pending.reject(new Error(message.message));
      }
      break;
    }
  }
});

// 初期表示
tabContext.textContent = "読み取り専用";
schemaList.replaceChildren(
  createElement("div", "schema-empty", "読み込み中…")
);
syncTabUi();
renderDataArea();
vscode.postMessage({ type: "ready" });
