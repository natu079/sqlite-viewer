export interface DbPathUri {
  scheme?: string;
  path?: string;
  fsPath: string;
}

/**
 * Custom Editor に渡された URI から、実際にファイルを開くためのパスを求める。
 *
 * Remote-SSH の Windows クライアント経由などで、リモートの POSIX パスが
 * `/c:/home/...` や `C:\home\...` のようにドライブ文字付きで渡ることがある。
 * POSIX 環境では先頭のドライブ文字を外して `/home/...` に正規化する。
 */
export function resolveDbFsPath(
  uri: DbPathUri,
  platform: NodeJS.Platform = process.platform
): string {
  const raw = typeof uri.fsPath === "string" ? uri.fsPath : "";
  if (platform === "win32") return raw;

  const normalizePosix = (value: string): string => {
    // "C:\home\foo" / "c:/home/foo" / "/c:/home/foo" -> "/home/foo"
    const drive = value.match(/^\/?[A-Za-z]:[\\/](.*)$/);
    if (drive) return `/${(drive[1] ?? "").replace(/\\/g, "/")}`;
    return value;
  };

  // リモート URI (vscode-remote など) では uri.path がリモート側の本来のパス
  const uriPath = typeof uri.path === "string" ? uri.path : "";
  if (uri.scheme && uri.scheme !== "file" && uriPath.startsWith("/")) {
    return normalizePosix(uriPath);
  }
  return normalizePosix(raw);
}
