import * as fs from "node:fs";
import * as path from "node:path";
import * as vscode from "vscode";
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

  constructor(private readonly context: vscode.ExtensionContext) {}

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
    const mediaUri = vscode.Uri.joinPath(this.context.extensionUri, "media");

    webview.options = {
      enableScripts: true,
      localResourceRoots: [distUri, mediaUri],
    };

    const client = new DbWorkerClient(document.uri.fsPath);
    const disposables: vscode.Disposable[] = [];
    let disposed = false;

    const cleanup = (): void => {
      if (disposed) return;
      disposed = true;
      client.dispose();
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
        const [schema, stat] = await Promise.all([
          client.call<DbSchema>("getSchema"),
          fs.promises.stat(document.uri.fsPath),
        ]);
        const file: FileInfo = {
          path: document.uri.fsPath,
          name: path.basename(document.uri.fsPath),
          sizeBytes: stat.size,
          mtimeMs: stat.mtimeMs,
        };
        return { schema, file };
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
            void client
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
