# SQLite Viewer for Huge Databases

Visual Studio Marketplace: <https://marketplace.visualstudio.com/items?itemName=natunoastudio.sqliteviewer>

大きな SQLite データベースでも軽快に閲覧できる、読み取り専用の VS Code 拡張です。1 億行 (約 4.4 GB) のデータベースでも動作確認しています。

## スクリーンショット

![データグリッド表示](docs/images/data-grid.png)

![SQL タブ](docs/images/sql-query.png)

## できること

- `.db` / `.sqlite` / `.sqlite3` / `.db3` / `.s3db` / `.sl3` ファイルを読み取り専用で開く
- テーブル・ビューを 100 / 200 / 500 / 1000 行ずつページ表示
- サイドバーでテーブル・ビュー・列を検索、列の型や主キー (PK) を確認
- ヘッダークリックで昇順・降順・並べ替えなしを切り替え
- セルをクリックすると型・文字数 / バイト数・先頭データを表示してコピー可能
- 矢印キー・PageUp / PageDown でセル移動、`Esc` で選択解除
- SQL タブで任意の SELECT / PRAGMA を実行 (`Ctrl/Cmd + Enter`、結果は先頭 500 行まで)
- 読み取り専用接続のため、データを書き換えるクエリは拒否

## 使い方

1. VS Code で `.db` / `.sqlite` / `.sqlite3` などのファイルを開く
2. コマンドパレットの **SQLite Viewer: データベースを開く** からファイルを選ぶ
3. エクスプローラーの右クリックメニューから **SQLite Viewer で開く** でも開けます

## 必要な環境

- VS Code 1.102 以降

## 制限事項

- 読み取り専用です (編集・書き込みはできません)
- テーブル件数の表示は 100,000 行で打ち切ります (`100,000+ 行`)
- グリッド・インスペクターで表示する TEXT は先頭 1,000 文字、BLOB は先頭 16 バイトです
- SQL タブの結果は先頭 500 行まで、TEXT は先頭 2,000 文字までです
- 並べ替えや大きなページ番号へのジャンプは、その列 / 行数に応じて時間がかかることがあります
- 暗号化された SQLite (SQLCipher など) には対応していません
- `ssh://` (SSH FS) を Windows ローカルで開く場合、リモートに `python3` があればリモート側で SQLite を実行して表示します (DB のダウンロードなし)。使えない場合のみファイルをコピーします (最大 512 MiB)

---

*NATUNOA Studio / natu079*
