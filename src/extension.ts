import * as vscode from "vscode";
import { SqliteEditorProvider } from "./sqliteEditorProvider";

const SQLITE_EXTENSIONS = new Set([
  ".db",
  ".sqlite",
  ".sqlite3",
  ".db3",
  ".s3db",
  ".sl3",
]);

function isSqlitePath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  for (const extension of SQLITE_EXTENSIONS) {
    if (lower.endsWith(extension)) return true;
  }
  return false;
}

async function openWithViewer(uri?: vscode.Uri): Promise<void> {
  let target = uri;

  if (!target) {
    const activeUri = vscode.window.activeTextEditor?.document.uri;
    if (
      activeUri &&
      activeUri.scheme !== "untitled" &&
      isSqlitePath(activeUri.path)
    ) {
      target = activeUri;
    }
  }

  if (!target) {
    const picked = await vscode.window.showOpenDialog({
      canSelectMany: false,
      openLabel: "SQLite Viewer で開く",
      filters: {
        "SQLite Database": ["db", "sqlite", "sqlite3", "db3", "s3db", "sl3"],
        "すべてのファイル": ["*"],
      },
    });
    target = picked?.[0];
  }

  if (!target) return;
  await vscode.commands.executeCommand(
    "vscode.openWith",
    target,
    SqliteEditorProvider.viewType
  );
}

export function activate(context: vscode.ExtensionContext): void {
  const provider = new SqliteEditorProvider(context);

  context.subscriptions.push(
    vscode.window.registerCustomEditorProvider(
      SqliteEditorProvider.viewType,
      provider,
      {
        webviewOptions: { retainContextWhenHidden: true },
        supportsMultipleEditorsPerDocument: false,
      }
    ),
    vscode.commands.registerCommand("sqlite-viewer.openFile", () =>
      openWithViewer()
    ),
    vscode.commands.registerCommand(
      "sqlite-viewer.openWith",
      (uri?: vscode.Uri) => openWithViewer(uri)
    )
  );
}

export function deactivate(): void {
  // no-op
}
