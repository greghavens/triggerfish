/** @module core/runtime/data_dir */

import { join } from "@std/path";
import { isDockerEnvironment } from "../env.ts";
import { createLogger } from "../logger/mod.ts";
const log = createLogger("paths");
/**
 * Resolve the canonical (symlink-free) home directory.
 *
 * On systems where `$HOME` is a symlink (e.g. Fedora Atomic:
 * `/home` → `/var/home`), paths derived from $HOME won't match
 * the real filesystem paths. Resolving symlinks here ensures all
 * derived paths use the physical location.
 */
function resolveCanonicalHome(): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? ".";
  try {
    return Deno.realPathSync(home);
  } catch (err: unknown) {
    log.debug("Home directory symlink resolution failed, using raw path", {
      operation: "resolveCanonicalHome",
      home,
      err,
    });
    return home;
  }
}

/**
 * Expand a leading `~` to the user's home directory.
 *
 * Uses `HOME` on Unix and falls back to `USERPROFILE` on Windows.
 *
 * @param inputPath - A filesystem path that may start with `~`
 * @returns The path with `~` replaced by the home directory
 */
export function expandTilde(inputPath: string): string {
  if (!inputPath.startsWith("~")) return inputPath;
  const home = resolveCanonicalHome();
  return join(home, inputPath.slice(1).replace(/^[/\\]/, ""));
}

/**
 * Resolve the base data directory for Triggerfish.
 *
 * Priority:
 * 1. `TRIGGERFISH_DATA_DIR` env var (explicit override)
 * 2. Docker environment → `/data`
 * 3. Default → `$HOME/.triggerfish`
 *
 * @returns Absolute path to the base data directory
 */
export function resolveBaseDir(): string {
  const explicit = Deno.env.get("TRIGGERFISH_DATA_DIR");
  if (explicit) {
    return explicit;
  }

  if (isDockerEnvironment()) {
    return "/data";
  }

  return join(resolveCanonicalHome(), ".triggerfish");
}
