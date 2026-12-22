import * as vscode from "vscode";

export function activate(context: vscode.ExtensionContext) {
  const command = vscode.commands.registerCommand(
    "sqlite-viewer.helloWorld",
    () => {
      vscode.window.showInformationMessage("Hello from NATUNOA Studio!");
    }
  );

  context.subscriptions.push(command);
}

export function deactivate() {}
