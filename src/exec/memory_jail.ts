/**
 * RAM-only files shared by a jailed chat's tools and contained commands.
 * @module
 */

import { posix } from "node:path";
import type { Result } from "../core/types/classification.ts";

export interface MemoryJailEntry {
  readonly path: string;
  readonly bytes: number;
  readonly modified: number;
}

export interface MemoryJailOptions {
  readonly maxBytes?: number;
}

export interface JailFile {
  readonly path: string;
  readonly data: Uint8Array;
  readonly mode: number;
}

export interface JailSnapshot {
  readonly revision: number;
  readonly files: readonly JailFile[];
  readonly directories: readonly string[];
}

export interface MemoryJail {
  write(path: string, content: string): Result<string, string>;
  read(path: string): Result<string, string>;
  has(path: string): boolean;
  remove(path: string): void;
  list(): readonly MemoryJailEntry[];
  directories(): readonly string[];
  snapshot(): JailSnapshot;
  /** Commit a command's entire workspace atomically if its input is still current. */
  commit(snapshot: JailSnapshot): Result<void, string>;
  /** A detached copy bound to the exact version a desktop can acknowledge. */
  exportEntry(
    path: string,
  ): Result<{ bytes: Uint8Array; version: string; modified: number }, string>;
  releaseExport(path: string, version: string): boolean;
  readonly bytes: number;
  readonly maxBytes: number;
}

export const MEMORY_JAIL_DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

export function jailKey(path: string): string {
  return posix.normalize(path.replaceAll("\\", "/")).replace(/\/$/, "") || ".";
}

function validKey(path: string): boolean {
  return path !== "." && path !== ".." && !path.startsWith("../") &&
    !path.startsWith("/") && !/^[A-Za-z]:/.test(path) && !path.includes("\0");
}

interface HeldFile {
  readonly data: Uint8Array;
  readonly mode: number;
  readonly modified: number;
  readonly version: string;
}

function heldFile(data: Uint8Array, mode: number): HeldFile {
  return { data, mode, modified: Date.now(), version: crypto.randomUUID() };
}

function parents(path: string): string[] {
  const result: string[] = [];
  for (let p = posix.dirname(path); p !== "."; p = posix.dirname(p)) {
    result.push(p);
  }
  return result;
}

export function createMemoryJail(options: MemoryJailOptions = {}): MemoryJail {
  const maxBytes = options.maxBytes ?? MEMORY_JAIL_DEFAULT_MAX_BYTES;
  let entries = new Map<string, HeldFile>();
  let directories = new Set<string>();
  let total = 0;
  let revision = 0;
  const full = {
    ok: false,
    error: `Jail is full (${
      Math.round(maxBytes / 1024 / 1024)
    } MiB). Save or remove an entry before writing more.`,
  } as const;
  const invalid = { ok: false, error: "Invalid jail workspace path." } as const;

  function write(path: string, content: string): Result<string, string> {
    const key = jailKey(path);
    if (!validKey(key) || directories.has(key)) return invalid;
    const ancestors = parents(key);
    if (ancestors.some((p) => entries.has(p))) return invalid;
    const data = new TextEncoder().encode(content);
    const previous = entries.get(key);
    const next = total - (previous?.data.length ?? 0) + data.length;
    if (next > maxBytes) return full;
    for (const p of ancestors) directories.add(p);
    const entry = heldFile(data, previous?.mode ?? 0o600);
    entries.set(key, entry);
    total = next;
    revision++;
    return { ok: true, value: entry.version };
  }

  function remove(path: string): void {
    const key = jailKey(path);
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    total -= entry.data.length;
    revision++;
  }

  return {
    write,
    remove,
    maxBytes,
    read(path) {
      const entry = entries.get(jailKey(path));
      return entry
        ? { ok: true, value: new TextDecoder("utf-8", { ignoreBOM: true }).decode(entry.data) }
        : { ok: false, error: `No jailed entry for "${path}".` };
    },
    has: (path) => entries.has(jailKey(path)),
    list() {
      return Array.from(entries, ([path, entry]) => ({
        path,
        bytes: entry.data.length,
        modified: entry.modified,
      })).sort((a, b) => a.path.localeCompare(b.path));
    },
    directories: () => [...directories],
    snapshot() {
      return {
        revision,
        directories: [...directories],
        files: Array.from(
          entries,
          ([path, entry]) => ({
            path,
            mode: entry.mode,
            data: entry.data.slice(),
          }),
        ),
      };
    },
    commit(snapshot) {
      if (snapshot.revision !== revision) {
        return {
          ok: false,
          error:
            "The jail changed during the command. Its workspace changes were discarded.",
        };
      }
      const next = new Map<string, HeldFile>();
      const dirs = new Set<string>();
      for (const dir of snapshot.directories) {
        if (!validKey(dir) || jailKey(dir) !== dir) return invalid;
        dirs.add(dir);
        for (const parent of parents(dir)) dirs.add(parent);
      }
      let size = 0;
      for (const file of snapshot.files) {
        const { path, data, mode } = file;
        if (
          !validKey(path) || jailKey(path) !== path || next.has(path) ||
          dirs.has(path) ||
          !Number.isInteger(mode) || mode < 0 || mode > 0o777
        ) return invalid;
        for (const parent of parents(path)) {
          if (next.has(parent)) return invalid;
          dirs.add(parent);
        }
        size += data.length;
        if (size > maxBytes) return full;
        const old = entries.get(path);
        const same = old && old.mode === mode &&
          old.data.length === data.length &&
          old.data.every((byte, i) => byte === data[i]);
        next.set(path, same ? old : heldFile(data.slice(), mode));
      }
      entries = next;
      directories = dirs;
      total = size;
      revision++;
      return { ok: true, value: undefined };
    },
    exportEntry(path) {
      const entry = entries.get(jailKey(path));
      return entry
        ? {
          ok: true,
          value: { bytes: entry.data.slice(), version: entry.version, modified: entry.modified },
        }
        : { ok: false, error: `No jailed entry for "${path}".` };
    },
    releaseExport(path, version) {
      if (entries.get(jailKey(path))?.version !== version) return false;
      remove(path);
      return true;
    },
    get bytes() {
      return total;
    },
  };
}

/** Use the same classification partitions as the on-disk workspace. */
export function scopedMemoryJail(
  jail: MemoryJail,
  directory: string,
): MemoryJail {
  const prefix = directory + "/";
  const scopedKey = (path: string) => {
    const key = jailKey(path);
    if (!validKey(key)) throw new Error("Invalid jail workspace path.");
    return prefix + key;
  };
  const scopedDirs = () =>
    jail.directories().filter((p) => p.startsWith(prefix)).map((p) =>
      p.slice(prefix.length)
    );
  const scopedFiles = () =>
    jail.list().filter((f) => f.path.startsWith(prefix)).map((f) => ({
      ...f,
      path: f.path.slice(prefix.length),
    }));
  return {
    maxBytes: jail.maxBytes,
    write: (path, content) => jail.write(scopedKey(path), content),
    read: (path) => jail.read(scopedKey(path)),
    has: (path) => path !== "." && jail.has(scopedKey(path)),
    remove: (path) => jail.remove(scopedKey(path)),
    list: scopedFiles,
    directories: scopedDirs,
    snapshot() {
      const snapshot = jail.snapshot();
      return {
        revision: snapshot.revision,
        directories: scopedDirs(),
        files: snapshot.files.filter((f) => f.path.startsWith(prefix)).map(
          (f) => ({ ...f, path: f.path.slice(prefix.length) }),
        ),
      };
    },
    commit(changes) {
      const current = jail.snapshot();
      return jail.commit({
        revision: changes.revision,
        directories: [
          ...current.directories.filter((d) => !d.startsWith(prefix)),
          ...changes.directories.map(scopedKey),
        ],
        files: [
          ...current.files.filter((f) => !f.path.startsWith(prefix)),
          ...changes.files.map((f) => ({ ...f, path: scopedKey(f.path) })),
        ],
      });
    },
    exportEntry: (path) => jail.exportEntry(scopedKey(path)),
    releaseExport: (path, version) =>
      jail.releaseExport(scopedKey(path), version),
    get bytes() {
      return scopedFiles().reduce((n, f) => n + f.bytes, 0);
    },
  };
}
