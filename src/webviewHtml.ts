import { randomBytes } from "node:crypto";
import * as vscode from "vscode";

export function getWebviewHtml(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): string {
  const distUri = vscode.Uri.joinPath(extensionUri, "dist");
  const scriptUri = webview.asWebviewUri(
    vscode.Uri.joinPath(distUri, "webview.js")
  );
  const styleUri = webview.asWebviewUri(
    vscode.Uri.joinPath(distUri, "webview.css")
  );
  const nonce = randomBytes(16).toString("base64");
  const cspSource = webview.cspSource;

  return `<!DOCTYPE html>
<html lang="ja">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource}; font-src ${cspSource}; script-src 'nonce-${nonce}';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <link rel="stylesheet" href="${styleUri}">
  <title>SQLite Viewer</title>
</head>
<body>
  <div id="app" class="app">
    <header class="titlebar">
      <div class="file-block">
        <div class="db-logo" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
            <ellipse cx="12" cy="5" rx="7" ry="3"></ellipse>
            <path d="M5 5v6c0 1.66 3.13 3 7 3s7-1.34 7-3V5"></path>
            <path d="M5 11v6c0 1.66 3.13 3 7 3s7-1.34 7-3v-6"></path>
          </svg>
        </div>
        <div class="file-text">
          <div id="file-name" class="file-name">SQLite Viewer</div>
          <div id="file-meta" class="file-meta"></div>
        </div>
      </div>
      <div class="titlebar-actions">
        <button id="refresh-btn" class="btn" title="データベースを再読み込み">↻ 更新</button>
      </div>
    </header>

    <div class="workspace">
      <aside class="sidebar">
        <div class="sidebar-search">
          <input id="schema-filter" class="input filter-input" type="search" placeholder="テーブル・列を検索" spellcheck="false" autocomplete="off" aria-label="スキーマを検索">
        </div>
        <div id="schema-list" class="schema-list" role="tree"></div>
      </aside>

      <main class="main">
        <div class="tabbar">
          <button class="tab active" id="tab-data" data-tab="data">データ</button>
          <button class="tab" id="tab-sql" data-tab="sql">SQL</button>
          <div class="tabbar-spacer"></div>
          <span id="tab-context" class="tab-context"></span>
        </div>

        <section id="view-data" class="view">
          <div class="data-toolbar">
            <div class="current-wrap">
              <span id="current-table" class="current-table">テーブルを選択してください</span>
              <span id="sort-badge" class="badge hidden"></span>
            </div>
            <div class="toolbar-spacer"></div>
            <div class="pager">
              <button id="first-page" class="icon-btn" title="最初のページ">«</button>
              <button id="prev-page" class="icon-btn" title="前のページ">‹</button>
              <div class="page-jump">
                <span class="muted">ページ</span>
                <input id="page-input" class="input page-input" type="text" inputmode="numeric" value="1" aria-label="ページ番号">
              </div>
              <button id="next-page" class="icon-btn" title="次のページ">›</button>
              <select id="page-size" class="select" title="1ページの行数">
                <option value="100">100 行</option>
                <option value="200" selected>200 行</option>
                <option value="500">500 行</option>
                <option value="1000">1000 行</option>
              </select>
            </div>
          </div>
          <div class="grid-wrap">
            <div id="data-grid" class="grid" tabindex="0" role="grid" aria-label="テーブルデータ"></div>
            <div id="data-overlay" class="overlay hidden"><div class="spinner"></div><span>読み込み中…</span></div>
            <div id="data-empty" class="empty hidden"></div>
          </div>
          <div id="data-status" class="statusbar"></div>
        </section>

        <section id="view-sql" class="view hidden">
          <div class="sql-editor">
            <textarea id="sql-input" class="sql-input" spellcheck="false" wrap="off" placeholder="SELECT * FROM ...&#10;Ctrl/Cmd + Enter で実行"></textarea>
            <div class="sql-actions">
              <button id="run-query" class="btn primary" title="クエリを実行 (Ctrl/Cmd + Enter)">▶ 実行</button>
              <span class="hint">Ctrl/Cmd + Enter</span>
              <span id="sql-status" class="sql-status"></span>
            </div>
          </div>
          <div class="grid-wrap">
            <div id="sql-grid" class="grid" tabindex="0" role="grid" aria-label="クエリ結果"></div>
            <div id="sql-overlay" class="overlay hidden"><div class="spinner"></div><span>実行中…</span></div>
            <div id="sql-empty" class="empty hidden"></div>
          </div>
        </section>

        <section id="cell-inspector" class="inspector hidden" aria-label="セル詳細">
          <div class="inspector-head">
            <span id="inspector-title" class="inspector-title"></span>
            <div class="inspector-actions">
              <button id="copy-cell" class="btn small" title="表示中の内容をコピー">コピー</button>
              <button id="close-inspector" class="icon-btn small" title="閉じる">×</button>
            </div>
          </div>
          <pre id="inspector-body" class="inspector-body"></pre>
        </section>
      </main>
    </div>

    <div id="error-screen" class="error-screen hidden">
      <div class="error-card">
        <div class="error-icon">⚠</div>
        <h2>データベースを開けませんでした</h2>
        <pre id="error-message" class="error-message"></pre>
        <button id="retry-btn" class="btn primary">再試行</button>
      </div>
    </div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
