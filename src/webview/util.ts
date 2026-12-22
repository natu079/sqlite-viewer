export function createElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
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
  const digits = value >= 100 ? 0 : value >= 10 ? 1 : 2;
  return `${value.toFixed(digits)} ${unit}`;
}

export function formatNumber(value: number): string {
  return value.toLocaleString("ja-JP");
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export function columnWidth(name: string, declaredType?: string): number {
  const type = (declaredType ?? "").trim().toUpperCase();
  let base = 170;
  if (type.length > 0) {
    if (/(INT|REAL|FLOA|DOUB|NUM|DEC|BOOL)/.test(type)) base = 130;
    else if (/(BLOB|BINARY)/.test(type)) base = 170;
    else base = 220;
  }
  const nameWidth = name.length * 9 + 44;
  const typeWidth = type.length > 0 ? type.length * 6 + 76 : 0;
  return Math.max(96, Math.min(360, Math.max(base, nameWidth, typeWidth)));
}
