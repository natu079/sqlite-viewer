# 大規模 SQLite テスト結果

1 億行 (100,000,000 rows) / 4.37 GB の SQLite データベースで、ワーカー API と Webview UI を計測しました。

## テスト環境

- CPU: 8 コア (x86_64)
- メモリ: 6.8 GiB
- ストレージ: NVMe SSD (187 GiB 空き)
- 計測実行: Node.js v24.19.0 / SQLite 3.53.4
- UI 計測: Google Chrome 158 (headless, 1360×820) で実際の `dist/webview.js` + `dist/dbWorker.js` を実行
- VS Code 確認: VS Code 1.149.0 (Electron 43.8.13 / Node 24.22.3 / SQLite 3.54.1)

## テスト用データベース

`test/bench-huge.mjs` で生成しました。

```sh
node test/bench-huge.mjs 100000000 --path=/path/to/huge-100m.sqlite --keep
```

- テーブル: `big (id INTEGER PRIMARY KEY, name TEXT NOT NULL, category INTEGER NOT NULL, value REAL NOT NULL, note TEXT)`
- index: `idx_big_category (category)`
- 行数: 100,000,000
- ファイルサイズ: 4.37 GB
- 生成時間: 195.62 秒 (INSERT 10 バッチ + index 作成 65.35 秒)

## 計測結果 (ワーカー API)

| 操作 | 時間 | メモ |
| --- | --- | --- |
| ワーカー起動 + スキーマ取得 | 126.6 ms | SQLite 3.53.4, テーブル 1 |
| 初回ページ (200 行, page=1) | 7.8 ms | rows=200, query=3.9 ms |
| 2 ページ目 (200 行, page=2) | 3.1 ms | first id=201, query=2.0 ms |
| 上限付き件数 (cap=100000) | 4.3 ms | `{ count: 100000, capped: true }` |
| 参考: 全件 `COUNT(*)` | 1.04 秒 | count=100000000 |
| インデックス列で並べ替え (category ASC) | 2.7 ms | first id=1, query=1.8 ms |
| インデックス列で並べ替え (category DESC) | 5.6 ms | first id=99999984, query=4.7 ms |
| 主キー点検索 (`WHERE id = 98,765,432`) | 0.5 ms | rows=1, query=0.2 ms |
| ページジャンプ (page=5,000, offset=999,800) | 50.0 ms | first id=999801, query=48.9 ms |
| ページジャンプ (page=50,000, offset=9,999,800) | 520.7 ms | first id=9999801, query=519.3 ms |
| ページジャンプ (page=500,000, offset=99,999,800) | 5.20 秒 | first id=99999801, query=5,200.6 ms, 最終ページ |

## 計測結果 (Webview UI)

| 操作 | 時間 |
| --- | --- |
| ファイルを開いて初回データ描画まで | 174.2 ms |
| 次のページへ (先読みキャッシュあり) | 55.4 ms |
| ヘッダークリックで並べ替え (category 昇順) | 61.6 ms |
| ヘッダークリックで並べ替え (category 降順) | 64.6 ms |
| 最終ページ (page=500,000) へジャンプ | 5.82 秒 |
| SQL タブで主キー点検索 | 43.6 ms (クエリ 0.9 ms) |

- 4.37 GB / 1 億行でも、初回表示は全件読み込みを行わず約 0.17 秒で描画
- 通常のページ送り・インデックス列の並べ替え・主キー検索は数十 ms
- 最終ページへのジャンプは `OFFSET` で約 1 億行を走査するため約 5 秒かかった (UI はスピナー表示のまま操作可能)
- 深いページジャンプを多用する場合は、検索条件を絞るか SQL タブで `WHERE` を指定するのがおすすめ
- 非インデックス列の並べ替えは全件ソートになるため、このテストでは計測していない (大規模テーブルでは非推奨)
- Webview のコンソールエラー / CSP 違反は 0 件
- VS Code 1.149.0 の Extension Development Host でも、4.37 GB のファイルをカスタムエディター (`sqliteViewer.editor`) として開けることを確認

## 補足

- 件数表示は上限付き (100,000 行) のため、全件 `COUNT(*)` (1.04 秒) を待たずに 4.3 ms で表示できる
- 先読みキャッシュにより、次のページは体感待ち時間なしで表示される
- テスト用の 4.37 GB ファイルはリポジトリに含めず、計測後に削除している
