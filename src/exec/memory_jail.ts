/**
 * Memory-only jail for a jailed chat.
 *
 * When a chat is jailed, anything it creates must stay in RAM: no tool file
 * write and no session log reaches disk. This store is the RAM surface for
 * tool file writes (write_file/edit_file); run_command writes are contained
 * separately by a mount-namespace tmpfs (see command.ts). The only route out
 * to disk is a user-initiated Save As, which calls saveTo() with a path the
 * user picked in the native file selector.
 *
 * Nothing here is persisted. The store lives for the gateway process only and
 * is empty again after a restart — that is the point: a jailed chat leaves no
 * disk trace unless the user explicitly saves. The model has no tool or flag
 * that writes through this store to disk or disables it.
 *
 * @module
 */

import { normalize } from "@std/path";
import type { Result } from "../core/types/classification.ts";

/** A single entry held in the jail. */
export interface MemoryJailEntry {
  /** Normalized jail key — the path the chat used to create it. */
  readonly path: string;
  /** Bytes held in RAM. */
  readonly bytes: number;
  /** Last-write timestamp (epoch ms). */
  readonly modified: number;
}

/** Options for creating a memory jail. */
export interface MemoryJailOptions {
  /** Maximum bytes held in RAM before further writes are rejected. */
  readonly maxBytes?: number;
}

/** A RAM-only write surface bound to a jailed chat. */
export interface MemoryJail {
  /** Store content under a path key. Rejects over-cap writes; fail-closed. */
  write(path: string, content: string): Result<void, string>;
  /** Read content back by path key. */
  read(path: string): Result<string, string>;
  /** Whether a path key is held. */
  has(path: string): boolean;
  /** Drop a path key and reclaim its bytes. */
  remove(path: string): void;
  /** All held entries, sorted by path. */
  list(): readonly MemoryJailEntry[];
  /** Total bytes currently held in RAM. */
  readonly bytes: number;
  /**
   * Flush one entry to a disk path the user chose (Save As). This is the only
   * route out of the jail and is only ever reached from a user action in the
   * desktop client — never from a tool the model can call.
   */
  saveTo(path: string, diskPath: string): Promise<Result<void, string>>;
}

/** Default RAM budget before writes are rejected. */
export const MEMORY_JAIL_DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

/**
 * Normalize a chat-supplied path into a stable jail key.
 *
 * Lexical normalization only — the key never touches disk while the chat is
 * jailed, so collapsing `.`/`..`/duplicate separators is enough to keep
 * read/write parity and avoid prefix ambiguity without a filesystem base.
 */
export function jailKey(path: string): string {
  const cleaned = normalize(path.replace(/\\/g, "/"));
  return cleaned.length > 0 ? cleaned : ".";
}

/** Create a memory-only jail bound to a RAM budget. */
export function createMemoryJail(
  options: MemoryJailOptions = {},
): MemoryJail {
  const maxBytes = options.maxBytes ?? MEMORY_JAIL_DEFAULT_MAX_BYTES;
  const entries = new Map<
    string,
    { content: string; bytes: number; modified: number }
  >();
  let total = 0;

  function write(
    path: string,
    content: string,
  ): Result<void, string> {
    const key = jailKey(path);
    const bytes = new TextEncoder().encode(content).byteLength;
    const existing = entries.get(key);
    if (total - (existing?.bytes ?? 0) + bytes > maxBytes) {
      return {
        ok: false,
        error:
          `Jail is full (${Math.round(maxBytes / 1024 / 1024)} MiB). Save or remove an entry before writing more.`,
      };
    }
    total -= existing?.bytes ?? 0;
    entries.set(key, { content, bytes, modified: Date.now() });
    total += bytes;
    return { ok: true, value: undefined };
  }

  function read(path: string): Result<string, string> {
    const key = jailKey(path);
    const entry = entries.get(key);
    if (!entry) {
      return { ok: false, error: `No jailed entry for "${path}".` };
    }
    return { ok: true, value: entry.content };
  }

  function has(path: string): boolean {
    return entries.has(jailKey(path));
  }

  function remove(path: string): void {
    const key = jailKey(path);
    const entry = entries.get(key);
    if (entry) {
      total -= entry.bytes;
      entries.delete(key);
    }
  }

  function list(): readonly MemoryJailEntry[] {
    return Array.from(entries, ([path, entry]) => ({
      path,
      bytes: entry.bytes,
      modified: entry.modified,
    })).sort((a, b) => a.path.localeCompare(b.path));
  }

  async function saveTo(
    path: string,
    diskPath: string,
  ): Promise<Result<void, string>> {
    const entry = entries.get(jailKey(path));
    if (!entry) {
      return { ok: false, error: `No jailed entry for "${path}".` };
    }
    try {
      const parent = diskPath.slice(0, Math.max(diskPath.lastIndexOf("/"), 0));
      if (parent) await Deno.mkdir(parent, { recursive: true });
      await Deno.writeFile(diskPath, new TextEncoder().encode(entry.content));
      return { ok: true, value: undefined };
    } catch (err) {
      return {
        ok: false,
        error: `Save failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  return {
    write,
    read,
    has,
    remove,
    list,
    saveTo,
    get bytes() {
      return total;
    },
  };
}