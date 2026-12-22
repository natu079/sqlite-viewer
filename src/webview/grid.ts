import type { CellData } from "../protocol";
import { createElement, formatBytes } from "./util";

export const ROW_HEIGHT = 28;
export const HEADER_HEIGHT = 32;
export const ROW_NUMBER_WIDTH = 64;
const OVERSCAN = 6;

export interface GridColumn {
  name: string;
  type?: string;
  width: number;
}

export interface GridSort {
  column: string;
  direction: "asc" | "desc";
}

export interface GridSelection {
  row: number;
  col: number;
  cell: CellData;
  columnName: string;
  rowNumber: number;
}

export interface GridOptions {
  onSelect: (selection: GridSelection) => void;
  onHeaderClick?: (columnIndex: number) => void;
}

function cellPresentation(cell: CellData): {
  text: string;
  className: string;
  title: string;
} {
  switch (cell.t) {
    case "null":
      return { text: "NULL", className: "cell-null", title: "NULL" };
    case "int":
    case "real": {
      const text = String(cell.v ?? "");
      return { text, className: "cell-number", title: text };
    }
    case "blob": {
      const length = cell.len ?? 0;
      const hex = cell.hex ?? "";
      const preview = `0x${hex}${length > hex.length / 2 ? "…" : ""}`;
      return {
        text: `BLOB ${formatBytes(length)}`,
        className: "cell-blob",
        title: `BLOB (${length} バイト)\n${preview}`,
      };
    }
    case "text": {
      const text = String(cell.v ?? "");
      return {
        text,
        className: "cell-text",
        title: text.length > 0 ? `${text}${cell.trunc ? "…" : ""}` : "(空文字)",
      };
    }
  }
}

/**
 * 固定行高の仮想スクロールグリッド。
 * 1 ページ 1000 行でも DOM には画面に見えている行だけを描画する。
 */
export class VirtualGrid {
  private readonly root: HTMLElement;
  private readonly content: HTMLDivElement;
  private readonly header: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private readonly onSelect: (selection: GridSelection) => void;
  private readonly onHeaderClick?: (columnIndex: number) => void;

  private columns: GridColumn[] = [];
  private rows: CellData[][] = [];
  private rowNumberOffset = 0;
  private sort: GridSort | null = null;
  private selected: { row: number; col: number } | null = null;
  private totalWidth = 0;
  private renderedStart = -1;
  private renderedEnd = -1;
  private rafId = 0;
  private readonly resizeObserver: ResizeObserver;

  constructor(root: HTMLElement, options: GridOptions) {
    this.root = root;
    this.onSelect = options.onSelect;
    this.onHeaderClick = options.onHeaderClick;

    this.content = createElement("div", "grid-content");
    this.header = createElement("div", "grid-header");
    this.body = createElement("div", "grid-body");
    this.content.append(this.header, this.body);
    this.root.replaceChildren(this.content);

    this.root.addEventListener(
      "scroll",
      () => {
        if (this.rafId) return;
        this.rafId = requestAnimationFrame(() => {
          this.rafId = 0;
          this.renderVisible();
        });
      },
      { passive: true }
    );
    this.root.addEventListener("click", (event) => this.handleClick(event));
    this.root.addEventListener("keydown", (event) => this.handleKeyDown(event));

    this.resizeObserver = new ResizeObserver(() => this.renderVisible());
    this.resizeObserver.observe(this.root);
  }

  setData(
    columns: GridColumn[],
    rows: CellData[][],
    rowNumberOffset: number,
    sort: GridSort | null = null,
    resetScroll = true
  ): void {
    this.columns = columns;
    this.rows = rows;
    this.rowNumberOffset = rowNumberOffset;
    this.sort = sort;
    this.selected = null;
    this.renderedStart = -1;
    this.renderedEnd = -1;

    this.totalWidth =
      ROW_NUMBER_WIDTH +
      columns.reduce((total, column) => total + column.width, 0);
    this.content.style.width = `${this.totalWidth}px`;
    this.header.style.width = `${this.totalWidth}px`;
    this.body.style.width = `${this.totalWidth}px`;
    this.body.style.height = `${rows.length * ROW_HEIGHT}px`;

    this.renderHeader();

    if (resetScroll) {
      this.root.scrollTop = 0;
      this.root.scrollLeft = 0;
    }
    this.renderVisible();
  }

  clear(): void {
    this.columns = [];
    this.rows = [];
    this.rowNumberOffset = 0;
    this.sort = null;
    this.selected = null;
    this.totalWidth = 0;
    this.renderedStart = -1;
    this.renderedEnd = -1;
    this.content.style.width = "";
    this.header.style.width = "";
    this.body.style.width = "";
    this.header.replaceChildren();
    this.body.replaceChildren();
    this.body.style.height = "0px";
    this.root.scrollTop = 0;
    this.root.scrollLeft = 0;
  }

  clearSelection(): void {
    this.selected = null;
    this.root
      .querySelectorAll(".grid-cell.selected")
      .forEach((node) => node.classList.remove("selected"));
  }

  refresh(): void {
    this.renderedStart = -1;
    this.renderedEnd = -1;
    this.renderVisible();
  }

  private renderHeader(): void {
    const fragment = document.createDocumentFragment();
    const corner = createElement("div", "grid-cell grid-head-cell rownum", "#");
    fragment.appendChild(corner);

    this.columns.forEach((column, index) => {
      const head = createElement("div", "grid-cell grid-head-cell");
      head.style.width = `${column.width}px`;
      head.dataset.col = String(index);
      if (this.onHeaderClick) head.classList.add("sortable");

      head.appendChild(createElement("span", "head-name", column.name));
      if (column.type) {
        head.appendChild(createElement("span", "head-type", column.type));
      }
      if (this.sort && this.sort.column === column.name) {
        head.classList.add("sorted");
        head.appendChild(
          createElement(
            "span",
            "sort-indicator",
            this.sort.direction === "asc" ? "▲" : "▼"
          )
        );
      }

      let title = column.type ? `${column.name} (${column.type})` : column.name;
      if (this.onHeaderClick) title += " — クリックで並べ替え";
      head.title = title;
      fragment.appendChild(head);
    });

    this.header.replaceChildren(fragment);
  }

  private renderVisible(force = false): void {
    if (this.columns.length === 0 && this.rows.length === 0) {
      this.body.replaceChildren();
      this.renderedStart = 0;
      this.renderedEnd = 0;
      return;
    }

    const viewportHeight = this.root.clientHeight;
    const scrollTop = this.root.scrollTop;
    const bodyTop = Math.max(0, scrollTop - HEADER_HEIGHT);
    const start = Math.max(
      0,
      Math.floor(bodyTop / ROW_HEIGHT) - OVERSCAN
    );
    const end = Math.min(
      this.rows.length,
      Math.ceil((bodyTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN
    );

    if (!force && start === this.renderedStart && end === this.renderedEnd) {
      return;
    }
    this.renderedStart = start;
    this.renderedEnd = end;

    const fragment = document.createDocumentFragment();
    for (let row = start; row < end; row++) {
      fragment.appendChild(this.buildRow(row));
    }
    this.body.replaceChildren(fragment);
  }

  private buildRow(rowIndex: number): HTMLDivElement {
    const row = createElement("div", "grid-row");
    row.style.top = `${rowIndex * ROW_HEIGHT}px`;
    row.style.height = `${ROW_HEIGHT}px`;
    row.style.width = `${this.totalWidth}px`;
    if (rowIndex % 2 === 1) row.classList.add("odd");

    row.appendChild(
      createElement(
        "div",
        "grid-cell rownum",
        String(this.rowNumberOffset + rowIndex + 1)
      )
    );

    const cells = this.rows[rowIndex] ?? [];
    for (let colIndex = 0; colIndex < this.columns.length; colIndex++) {
      const column = this.columns[colIndex];
      if (!column) continue;
      const cell: CellData = cells[colIndex] ?? { t: "null", v: null };
      const presentation = cellPresentation(cell);

      const cellElement = createElement(
        "div",
        `grid-cell ${presentation.className}`
      );
      cellElement.style.width = `${column.width}px`;
      cellElement.dataset.row = String(rowIndex);
      cellElement.dataset.col = String(colIndex);
      cellElement.textContent = presentation.text;
      if (presentation.title) cellElement.title = presentation.title;
      if (
        this.selected &&
        this.selected.row === rowIndex &&
        this.selected.col === colIndex
      ) {
        cellElement.classList.add("selected");
      }
      row.appendChild(cellElement);
    }

    return row;
  }

  private findCellElement(row: number, col: number): HTMLElement | null {
    return this.root.querySelector<HTMLElement>(
      `.grid-cell[data-row="${row}"][data-col="${col}"]`
    );
  }

  private handleClick(event: MouseEvent): void {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;

    const head = target.closest<HTMLElement>(".grid-head-cell[data-col]");
    if (head && this.onHeaderClick) {
      const columnIndex = Number(head.dataset.col);
      if (Number.isInteger(columnIndex)) this.onHeaderClick(columnIndex);
      return;
    }

    const cellElement = target.closest<HTMLElement>(
      ".grid-cell[data-row][data-col]"
    );
    if (!cellElement) return;
    const row = Number(cellElement.dataset.row);
    const col = Number(cellElement.dataset.col);
    if (!Number.isInteger(row) || !Number.isInteger(col)) return;

    this.root.focus({ preventScroll: true });
    this.selectCell(row, col, false);
  }

  private handleKeyDown(event: KeyboardEvent): void {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (this.rows.length === 0 || this.columns.length === 0) return;

    const current = this.selected ?? { row: 0, col: 0 };
    let row = current.row;
    let col = current.col;
    let handled = true;
    const pageStep = Math.max(
      1,
      Math.floor((this.root.clientHeight - HEADER_HEIGHT) / ROW_HEIGHT) - 1
    );

    switch (event.key) {
      case "ArrowDown":
        row = Math.min(this.rows.length - 1, row + 1);
        break;
      case "ArrowUp":
        row = Math.max(0, row - 1);
        break;
      case "ArrowRight":
        col = Math.min(this.columns.length - 1, col + 1);
        break;
      case "ArrowLeft":
        col = Math.max(0, col - 1);
        break;
      case "PageDown":
        row = Math.min(this.rows.length - 1, row + pageStep);
        break;
      case "PageUp":
        row = Math.max(0, row - pageStep);
        break;
      case "Home":
        col = 0;
        row = 0;
        break;
      case "End":
        col = this.columns.length - 1;
        row = this.rows.length - 1;
        break;
      default:
        handled = false;
        break;
    }

    if (!handled) return;
    event.preventDefault();
    this.selectCell(row, col, true);
  }

  private selectCell(
    row: number,
    col: number,
    scrollIntoView: boolean
  ): void {
    if (row < 0 || row >= this.rows.length) return;
    if (col < 0 || col >= this.columns.length) return;

    this.selected = { row, col };
    this.root
      .querySelectorAll(".grid-cell.selected")
      .forEach((node) => node.classList.remove("selected"));

    if (scrollIntoView) this.ensureVisible(row, col);
    let cellElement = this.findCellElement(row, col);
    if (!cellElement) {
      this.renderVisible(true);
      cellElement = this.findCellElement(row, col);
    }
    cellElement?.classList.add("selected");

    const cell = this.rows[row]?.[col];
    const column = this.columns[col];
    if (cell && column) {
      this.onSelect({
        row,
        col,
        cell,
        columnName: column.name,
        rowNumber: this.rowNumberOffset + row + 1,
      });
    }
  }

  private ensureVisible(row: number, col: number): void {
    const rowTop = HEADER_HEIGHT + row * ROW_HEIGHT;
    const rowBottom = rowTop + ROW_HEIGHT;
    const visibleTop = this.root.scrollTop + HEADER_HEIGHT;
    const visibleBottom = this.root.scrollTop + this.root.clientHeight;
    if (rowTop < visibleTop) {
      this.root.scrollTop = Math.max(0, rowTop - HEADER_HEIGHT);
    } else if (rowBottom > visibleBottom) {
      this.root.scrollTop = rowBottom - this.root.clientHeight;
    }

    let left = ROW_NUMBER_WIDTH;
    for (let index = 0; index < col; index++) {
      left += this.columns[index]?.width ?? 0;
    }
    const column = this.columns[col];
    const right = left + (column?.width ?? 0);
    const visibleLeft = this.root.scrollLeft;
    const visibleRight = visibleLeft + this.root.clientWidth;
    if (left < visibleLeft) {
      this.root.scrollLeft = left;
    } else if (right > visibleRight) {
      this.root.scrollLeft = Math.max(0, right - this.root.clientWidth);
    }
  }
}
