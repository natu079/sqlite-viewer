# SQLite Viewer

NATUNOA Studio の VS Code 拡張です。
`vsc-extensions/starter` から生成しました。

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
npm run package     # .vsix を生成
npm run publish     # Marketplace へ公開（要 vsce login / PAT）
npm run clean       # dist/ と .vsix を削除
```

## コマンド

- `sqlite-viewer.helloWorld` — 動作確認用の挨拶

## 公開

Marketplace Publisher: `NATUNOAStudio`（NATUNOA Studio）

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
