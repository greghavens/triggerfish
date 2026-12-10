/**
 * Filesystem worker paths use the native separator on disk and slash-separated workspace labels.
 * @module
 */

import { dirname, isAbsolute, join, normalize, sep } from "node:path";

export const parentDir = dirname;

export function isWithinWorkspace(path: string, root: string): boolean {
  const directory = root.endsWith(sep) ? root : root + sep;
  return path === root || path.startsWith(directory);
}

export function resolveSafePath(
  rawPath: string,
  workspaceRoot: string,
): { ok: true; path: string } | { ok: false; error: string } {
  const root = normalize(workspaceRoot);
  const path = isAbsolute(rawPath) ? normalize(rawPath) : join(root, rawPath);
  if (!isWithinWorkspace(path, root)) {
    return { ok: false, error: `No such file or directory: ${rawPath}` };
  }
  return { ok: true, path };
}

export function toRelativePath(path: string, workspaceRoot: string): string {
  if (path === workspaceRoot) return ".";
  const prefix = workspaceRoot.endsWith(sep)
    ? workspaceRoot
    : workspaceRoot + sep;
  if (!path.startsWith(prefix)) return path;
  return path.slice(prefix.length).split(sep).join("/");
}
