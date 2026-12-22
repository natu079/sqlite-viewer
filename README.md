# SQLite Viewer for Large Databases

Visual Studio Marketplace: <https://marketplace.visualstudio.com/items?itemName=natunoastudio.sqliteviewer>

大きなサイズの SQLite データベースでもページ単位・仮想スクロールで軽快に閲覧できる、NATUNOA Studio の VS Code 拡張です。

## スクリーンショット

動作確認時の最新スクリーンショットです。

![データグリッド表示](docs/images/data-grid.png)

![SQL タブ](docs/images/sql-query.png)

## できること

- `.db` / `.sqlite` / `.sqlite3` / `.db3` / `.s3db` / `.sl3` を開くと、読み取り専用ビューアーで表示
- テーブル・ビューをページ単位 (100 / 200 / 500 / 1000 行) で読み込み、画面に見えている行だけを描画
- 次のページを先読みしてキャッシュするので、ページ送りがスムーズ
- 巨大テーブルでも待たされないよう、件数は 100,000 行までで打ち切って `100,000+ 行` と表示
- 長い TEXT / BLOB は SQL 側で先頭だけを切り出して転送 (TEXT は先頭 1,000 文字、BLOB は先頭 16 バイト)
- サイドバーでテーブル・ビュー・列を検索、列の型や主キー (PK) を確認
- ヘッダークリックで昇順・降順・並べ替えなしを切り替え
- セルをクリックすると下部のインスペクターに型・文字数 / バイト数・先頭データを表示、コピー可能
- 矢印キー・PageUp / PageDown でセル移動、`Esc` で選択解除
- SQL タブで任意の SELECT / PRAGMA を実行 (結果は先頭 500 行まで、`Ctrl/Cmd + Enter` で実行)
- 読み取り専用接続 + `PRAGMA query_only = ON` のため、データを書き換えるクエリは拒否

## 大きな SQLite に強い理由

- SQLite 操作は `worker_threads` 上のワーカーで実行し、拡張ホスト (UI) をブロックしない
- VS Code 同梱の Node.js に入っている `node:sqlite` を使用し、ネイティブモジュールのビルドや同梱が不要
- テーブルを開いても全行は読まず、`LIMIT / OFFSET` で 1 ページ分だけ取得
- `SELECT COUNT(*)` をそのまま実行せず、上限付きサブクエリで件数を打ち切る
- `SELECT *` で巨大な BLOB / TEXT をそのまま取得せず、プレビュー用の部分文字列だけを SQL で取り出す
- グリッドは固定行高の仮想スクロールで、DOM に存在する行は画面内 + 少しの余白だけ

## 大規模テスト結果 (1 億行 / 4.37 GB)

`test/bench-huge.mjs` で生成した 1 億行・4.37 GB の SQLite で計測しました。詳細は [docs/benchmark.md](./docs/benchmark.md) にまとめています。

| 操作 | 結果 |
| --- | --- |
| ファイルを開いて初回データ描画まで | 約 0.17 秒 (174 ms) |
| 初回ページ取得 (200 行) | 7.8 ms |
| 次のページへ (先読みキャッシュあり) | 約 55 ms (UI 計測) |
| 上限付き件数 (100,000 行で打ち切り) | 4.3 ms |
| インデックス列で並べ替え | 約 3–6 ms |
| 主キー点検索 | 0.5 ms |
| 最終ページ (50 万ページ目) へジャンプ | 約 5.2 秒 (`OFFSET` 走査のため) |

1 億行でも初回表示・通常のページ送り・インデックス列の並べ替え・主キー検索は軽快です。一方、深いページ番号へのジャンプは `OFFSET` で行を読み飛ばすため、行数に比例して時間がかかります。

## 必要な環境

- VS Code 1.102 以降 (Node.js 22.14 以降の `node:sqlite` を使用)
- 追加のネイティブ依存なし

## 使い方

1. VS Code で `.db` / `.sqlite` / `.sqlite3` などのファイルを開く
2. コマンドパレットの **SQLite Viewer: データベースを開く** からファイルを選ぶ
3. エクスプローラーの右クリックメニューから **SQLite Viewer で開く** でも開けます

## 制限事項

- 読み取り専用です (編集・書き込みはできません)
- テーブル件数の表示は 100,000 行で打ち切ります (`100,000+ 行`)
- グリッド・インスペクターで表示する TEXT は先頭 1,000 文字、BLOB は先頭 16 バイトです
- SQL タブの結果は先頭 500 行まで、TEXT は先頭 2,000 文字までです
- 並べ替えや大きなページ番号へのジャンプは、その列 / 行数に応じて SQLite 側の走査が発生します
- 暗号化された SQLite (SQLCipher など) には対応していません

## 開発

```sh
npm install
npm run build
```

VS Code でこのフォルダを開いて **F5** を押すと、Extension Development Host で動作確認できます。

その他のコマンド:

```sh
npm run watch       # 変更を監視して自動ビルド
npm run typecheck   # 型チェックのみ
npm test            # ワーカーのスモークテスト (node:sqlite でテスト用 DB を生成)
npm run bench:huge -- 100000000   # 1 億行の巨大 DB を生成して計測 (.bench/ に一時作成)
npm run package     # .vsix を生成
npm run publish     # Marketplace へ公開（要 vsce login / PAT）
npm run clean       # dist/ と .vsix を削除
```

## 構成

```text
sqlite-viewer/
├── src/
│   ├── extension.ts            # エントリーポイント / コマンド登録
│   ├── sqliteEditorProvider.ts # カスタムエディター (Webview 管理・RPC)
│   ├── workerClient.ts         # ワーカーとの RPC クライアント
│   ├── dbWorker.ts             # node:sqlite を動かすワーカー
│   ├── protocol.ts             # 拡張ホスト ⇄ Webview・ワーカーの型
│   ├── webviewHtml.ts          # Webview の HTML / CSP
│   └── webview/
│       ├── main.ts             # Webview UI
│       ├── grid.ts             # 仮想スクロールグリッド
│       ├── style.css           # VS Code テーマ対応スタイル
│       └── util.ts             # 表示ユーティリティ
├── test/
│   ├── worker-smoke.mjs        # ワーカーのスモークテスト
│   └── bench-huge.mjs          # 億行規模の生成・ベンチマーク
├── docs/
│   ├── benchmark.md            # 1 億行テストの計測結果
│   └── images/                 # README 用スクリーンショット
├── media/
│   ├── icon.svg                # ロゴ原本
│   └── icon.png                # 拡張アイコン 128×128 (Marketplace 用)
├── esbuild.mjs                 # 拡張 / ワーカー / Webview のビルド
├── package.json                # 拡張マニフェスト
└── tsconfig.json
```

## 公開

Marketplace Publisher: `NATUNOAStudio`（NATUNOA Studio）
Extension ID: `NATUNOAStudio.sqliteviewer` (URL は `natunoastudio.sqliteviewer` でもアクセス可能)

- 管理画面: <https://marketplace.visualstudio.com/manage/publishers/NATUNOAStudio>
- Azure DevOps: <https://dev.azure.com/natunoa-studio/>

### 手動アップロード

```sh
npm run package
```

できた `.vsix` を管理画面からアップロードします。

### CLI

```sh
npx vsce login NATUNOAStudio
npm run publish
```

PAT は Azure DevOps のユーザー設定で **Marketplace（Manage）** スコープで発行します。
