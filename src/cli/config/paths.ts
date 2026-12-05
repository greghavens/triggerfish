/**
 * Path resolution for Triggerfish data and config directories.
 *
 * Centralizes path logic so Docker, custom data dirs, and default
 * `$HOME/.triggerfish` all resolve through a single code path.
 *
 * @module
 */

import { dirname, join } from "@std/path";
import { resolveBaseDir } from "../../core/runtime/data_dir.ts";
export { expandTilde, resolveBaseDir } from "../../core/runtime/data_dir.ts";
import { createLogger } from "../../core/logger/mod.ts";

const log = createLogger("paths");

/**
 * Resolve the path to the triggerfish.yaml config file.
 *
 * @param baseDir - Optional base directory override (defaults to resolveBaseDir())
 * @returns Absolute path to triggerfish.yaml
 */
export function resolveConfigPath(baseDir?: string): string {
  const base = baseDir ?? resolveBaseDir();
  return join(base, "triggerfish.yaml");
}

/**
 * Resolve the path to the gateway auth token file.
 *
 * The daemon writes a fresh token here at startup (mode 0600); local CLI
 * clients read it to authenticate to the gateway control plane and /chat.
 *
 * @param baseDir - Optional base directory override (defaults to resolveBaseDir())
 * @returns Absolute path to the gateway token file
 */
export function resolveGatewayTokenPath(baseDir?: string): string {
  const base = baseDir ?? resolveBaseDir();
  return join(base, "data", "gateway.token");
}

/**
 * Read the gateway auth token written by the running daemon.
 *
 * @param baseDir - Optional base directory override (defaults to resolveBaseDir())
 * @returns The token string, or null if no daemon token is present
 */
export function readGatewayToken(baseDir?: string): string | null {
  try {
    const token = Deno.readTextFileSync(resolveGatewayTokenPath(baseDir))
      .trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * Generate a fresh 256-bit gateway auth token, persist it (0600), and return it.
 *
 * Called once by the daemon at gateway startup. Overwrites any prior token so a
 * restarted daemon invalidates stale client credentials.
 *
 * @param baseDir - Optional base directory override (defaults to resolveBaseDir())
 * @returns The newly generated token
 */
export async function ensureGatewayToken(baseDir?: string): Promise<string> {
  const path = resolveGatewayTokenPath(baseDir);
  await Deno.mkdir(dirname(path), { recursive: true });
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = Array.from(bytes).map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  await Deno.writeTextFile(path, token, { mode: 0o600 });
  log.info("Gateway auth token written", {
    operation: "ensureGatewayToken",
    path,
  });
  return token;
}

/** Maximum number of config backups to retain. */
const MAX_CONFIG_BACKUPS = 10;

/** Check whether a file exists on disk. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Remove old config backups beyond {@link MAX_CONFIG_BACKUPS}. */
async function pruneOldConfigBackups(backupDir: string): Promise<void> {
  const entries: string[] = [];
  for await (const entry of Deno.readDir(backupDir)) {
    if (entry.isFile && entry.name.startsWith("triggerfish.yaml.")) {
      entries.push(entry.name);
    }
  }
  entries.sort();
  const excess = entries.length - MAX_CONFIG_BACKUPS;
  for (let i = 0; i < excess; i++) {
    await Deno.remove(join(backupDir, entries[i]));
  }
}

/**
 * Create a timestamped backup of triggerfish.yaml before modifying it.
 *
 * Backups are stored in `~/.triggerfish/backups/` with filenames like
 * `triggerfish.yaml.2026-02-16T14-30-45Z`. Old backups beyond
 * {@link MAX_CONFIG_BACKUPS} are pruned automatically.
 *
 * Silently no-ops if the config file doesn't exist yet.
 *
 * @param configPath - Absolute path to triggerfish.yaml
 */
export async function backupConfig(configPath: string): Promise<void> {
  if (!await fileExists(configPath)) return;

  const backupDir = join(resolveBaseDir(), "backups");
  await Deno.mkdir(backupDir, { recursive: true });

  const ts = new Date().toISOString().replace(/:/g, "-");
  const backupPath = join(backupDir, `triggerfish.yaml.${ts}`);
  await Deno.copyFile(configPath, backupPath);

  await pruneOldConfigBackups(backupDir);
}
