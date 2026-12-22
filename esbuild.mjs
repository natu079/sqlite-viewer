import { mkdirSync, rmSync } from "node:fs";
import * as esbuild from "esbuild";

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

if (!watch) rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

const common = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  logLevel: "info",
};

const extensionOptions = {
  ...common,
  entryPoints: ["src/extension.ts"],
  format: "cjs",
  platform: "node",
  target: "node22",
  outfile: "dist/extension.js",
  external: ["vscode"],
};

const workerOptions = {
  ...common,
  entryPoints: ["src/dbWorker.ts"],
  format: "cjs",
  platform: "node",
  target: "node22",
  outfile: "dist/dbWorker.js",
};

const webviewOptions = {
  ...common,
  entryPoints: ["src/webview/main.ts"],
  format: "iife",
  platform: "browser",
  target: ["es2022"],
  outfile: "dist/webview.js",
};

if (watch) {
  const contexts = await Promise.all([
    esbuild.context(extensionOptions),
    esbuild.context(workerOptions),
    esbuild.context(webviewOptions),
  ]);
  await Promise.all(contexts.map((context) => context.watch()));
  console.log("Watching src/ ...");
} else {
  await Promise.all([
    esbuild.build(extensionOptions),
    esbuild.build(workerOptions),
    esbuild.build(webviewOptions),
  ]);
}
