import * as vscode from "vscode";
import {
  formatBytes,
  prepareDatabase,
  type PreparedDatabase,
  type PrepareProgressInfo,
} from "./databaseSource";
import type { DbClient } from "./dbClient";
import type { DbSchema, FileInfo, WorkerMethod } from "./protocol";
import { getWebviewHtml } from "./webviewHtml";
import { DbWorkerClient } from "./workerClient";

const ALLOWED_METHODS: ReadonlySet<string> = new Set<WorkerMethod>([
  "getSchema",
  "getPage",
  "countRows",
  "runQuery",
]);

interface InitPayload {
  schema: DbSchema;
  file: FileInfo;
}

function toMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

function formatProgressMessage(info: PrepareProgressInfo): string {
  if (info.phase === "connect") {
    return "リモートの SQLite に接続中…";
  }
  if (info.phase === "fetch" && info.total > 0) {
    const percent = Math.max(
      0,
      Math.min(100, Math.floor((info.loaded / info.total) * 100))
    );
    return `SSH から取得中… ${percent}% (${formatBytes(info.loaded)} / ${formatBytes(info.total)})`;
  }
  if (info.phase === "buffered") {
    return info.total > 0
      ? `ファイルを取得中… (${formatBytes(info.total)})`
      : "ファイルを取得中…";
  }
  return "読み込み中…";
}

class SqliteDocument implements vscode.CustomDocument {
  constructor(public readonly uri: vscode.Uri) {}

  dispose(): void {
    // データベース接続は各エディター (Webview) の破棄時に閉じる
  }
}

export class SqliteEditorProvider
  implements vscode.CustomReadonlyEditorProvider<SqliteDocument>
{
  public static readonly viewType = "sqliteViewer.editor";

  private readonly output: vscode.OutputChannel;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.output = vscode.window.createOutputChannel("SQLite Viewer");
    context.subscriptions.push(this.output);
  }

  async openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): Promise<SqliteDocument> {
    return new SqliteDocument(uri);
  }

  async resolveCustomEditor(
    document: SqliteDocument,
    panel: vscode.WebviewPanel,
    token: vscode.CancellationToken
  ): Promise<void> {
    const webview = panel.webview;
    const distUri = vscode.Uri.joinPath(this.context.extensionUri, "dist");

    webview.options = {
      enableScripts: true,
      localResourceRoots: [distUri],
    };

    this.output.appendLine(
      `[open] scheme=${document.uri.scheme} remote=${vscode.env.remoteName ?? "local"} ` +
        `platform=${process.platform} authority=${document.uri.authority} ` +
        `path=${document.uri.path} fsPath=${document.uri.fsPath}`
    );

    const disposables: vscode.Disposable[] = [];
    let disposed = false;
    let client: DbClient | null = null;
    let clientKey: string | null = null;

    const usePreparedClient = (prepared: PreparedDatabase): DbClient => {
      if (prepared.client) {
        if (client !== prepared.client) {
          client?.dispose();
          client = prepared.client;
          clientKey = null;
        }
        return prepared.client;
      }
      const localPath = prepared.localPath;
      if (!localPath) {
        throw new Error("データベースの接続先がありません");
      }
      if (client && clientKey === localPath) return client;
      client?.dispose();
      client = new DbWorkerClient(localPath);
      clientKey = localPath;
      return client;
    };

    const cleanup = (): void => {
      if (disposed) return;
      disposed = true;
      client?.dispose();
      client = null;
      clientKey = null;
      for (const disposable of disposables) disposable.dispose();
      disposables.length = 0;
    };

    const post = (message: unknown): void => {
      if (disposed) return;
      void Promise.resolve(webview.postMessage(message)).catch(() => {});
    };

    const beginInit = (): { generation: number; promise: Promise<InitPayload> } => {
      initGeneration += 1;
      const generation = initGeneration;
      const promise = (async (): Promise<InitPayload> => {
        const prepared = await prepareDatabase(
          this.context,
          document.uri,
          this.output,
          (info) => post({ type: "progress", message: formatProgressMessage(info) })
        );
        if (disposed) {
          prepared.client?.dispose();
          throw new Error("エディターは閉じられています");
        }
        this.output.appendLine(
          `[ready] ${prepared.client ? "remote-helper" : `local=${prepared.localPath}`} ` +
            `name=${prepared.file.name} size=${prepared.file.sizeBytes}`
        );
        const activeClient = usePreparedClient(prepared);
        const schema =
          prepared.schema ?? (await activeClient.call<DbSchema>("getSchema"));
        return { schema, file: prepared.file };
      })();
      // Webview が ready を送る前に失敗しても未処理の rejection にしない
      promise.catch(() => {});
      return { generation, promise };
    };

    let initGeneration = 0;
    let currentInit = beginInit();

    const deliverInit = async (
      generation: number,
      promise: Promise<InitPayload>
    ): Promise<void> => {
      try {
        const data = await promise;
        if (disposed || generation !== initGeneration) return;
        post({ type: "init", ...data });
      } catch (error) {
        if (disposed || generation !== initGeneration) return;
        this.output.appendLine(`[error] ${toMessage(error)}`);
        post({ type: "initError", message: toMessage(error) });
      }
    };

    disposables.push(
      webview.onDidReceiveMessage((raw: unknown) => {
        if (disposed || !raw || typeof raw !== "object") return;
        const message = raw as Record<string, unknown>;

        switch (message.type) {
          case "ready":
            void deliverInit(currentInit.generation, currentInit.promise);
            break;

          case "retry":
            currentInit = beginInit();
            void deliverInit(currentInit.generation, currentInit.promise);
            break;

          case "copy": {
            const text = typeof message.text === "string" ? message.text : "";
            void vscode.env.clipboard.writeText(text).then(undefined, () => {});
            break;
          }

          case "call": {
            const id = typeof message.id === "number" ? message.id : -1;
            const method = typeof message.method === "string" ? message.method : "";
            if (!ALLOWED_METHODS.has(method)) {
              post({
                type: "callError",
                id,
                message: `許可されていない操作です: ${method}`,
              });
              break;
            }
            const activeClient = client;
            if (!activeClient) {
              post({
                type: "callError",
                id,
                message: "データベースの準備が完了していません",
              });
              break;
            }
            void activeClient
              .call(method as WorkerMethod, message.params)
              .then((result) => post({ type: "callResult", id, result }))
              .catch((error: unknown) =>
                post({ type: "callError", id, message: toMessage(error) })
              );
            break;
          }

          default:
            break;
        }
      })
    );

    disposables.push(panel.onDidDispose(() => cleanup(), null));
    disposables.push(token.onCancellationRequested(() => cleanup(), null));

    webview.html = getWebviewHtml(webview, this.context.extensionUri);
  }
}
