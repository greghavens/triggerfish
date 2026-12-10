/** @module sentinel/windows_acl */

import { trustedWindowsPath } from "../core/storage/windows_path_acl.ts";

/** True when the directory owner is trusted and no other principal may write it. */
export function isTrustedWindowsDirectory(path: string): boolean {
  return trustedWindowsPath(path, true);
}

/** True when the file owner is trusted and no other principal may write it. */
export function isTrustedWindowsFile(path: string): boolean {
  return trustedWindowsPath(path, false);
}
