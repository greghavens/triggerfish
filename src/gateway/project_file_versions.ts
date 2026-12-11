/**
 * Reads and restores bounded file versions for coding project snapshots.
 *
 * @module
 */

import { dirname, join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";

export interface FileVersion {
  readonly content: string;
  readonly executable: boolean;
  readonly mode?: number;
}

export type ProjectFiles = ReadonlyMap<string, FileVersion>;

export const MAX_SNAPSHOT_BYTES = 12 * 1024 * 1024;
export class ProjectSnapshotLimitError extends Error {}

/** Compare saved contents and permissions, tolerating snapshots without mode bits. */
export function sameFileVersion(
  a: FileVersion | null,
  b: FileVersion | null,
): boolean {
  return a?.content === b?.content && a?.executable === b?.executable &&
    (a?.mode === undefined || b?.mode === undefined || a.mode === b.mode);
}

/** Read a bounded regular file and verify its identity across the open. */
export async function readFileVersion(
  repo: string,
  path: string,
): Promise<FileVersion | null> {
  if (!isCodingPath(path)) throw new Error("Invalid repository path.");
  const target = join(repo, path);
  try {
    if (await Deno.realPath(dirname(target)) !== dirname(target)) {
      throw new Error("Repository path contains a symbolic link.");
    }
    const info = await Deno.lstat(target);
    if (
      !info.isFile || info.isSymlink || (info.nlink ?? 1) !== 1
    ) {
      throw new Error(
        "Only bounded, regular repository files can be restored.",
      );
    }
    if (info.size > MAX_SNAPSHOT_BYTES) {
      throw new ProjectSnapshotLimitError(
        "The file exceeds the snapshot size limit.",
      );
    }
    using file = await Deno.open(target);
    const readInfo = await file.stat();
    if (
      readInfo.ino !== info.ino || readInfo.dev !== info.dev ||
      readInfo.size !== info.size
    ) {
      throw new Error("A workspace file changed while being read.");
    }
    const bytes = new Uint8Array(info.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = await file.read(bytes.subarray(length));
      if (count === null) break;
      length += count;
    }
    if (length !== info.size) {
      throw new Error("A workspace file changed while being read.");
    }
    const mode = info.mode !== null ? info.mode & 0o777 : undefined;
    return {
      content: bytes.subarray(0, length).toBase64(),
      executable: !!((mode ?? 0) & 0o100),
      mode,
    };
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

/** Validate a serialized file version or a recorded absence. */
export function isFileVersion(value: unknown): value is FileVersion | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<FileVersion>;
  return typeof file.executable === "boolean" &&
    typeof file.content === "string" &&
    file.content.length <= MAX_SNAPSHOT_BYTES &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(file.content) &&
    (file.mode === undefined ||
      (Number.isSafeInteger(file.mode) && file.mode >= 0 &&
        file.mode <= 0o777));
}

/** Restore a saved version by renaming a staged file, or remove an absent version. */
async function syncDirectory(path: string) {
  if (Deno.build.os === "windows") return;
  using directory = await Deno.open(path);
  await directory.sync();
}

/** Flush an already-target version during resumed checkout transitions. */
export async function syncFileVersion(
  repo: string,
  path: string,
  value: FileVersion | null,
) {
  const target = join(repo, path);
  if (value) {
    using file = await Deno.open(target);
    await file.sync();
  }
  let parent = dirname(target);
  while (parent !== repo) {
    try {
      await syncDirectory(parent);
      return;
    } catch (error) {
      if (value || !(error instanceof Deno.errors.NotFound)) throw error;
      parent = dirname(parent);
    }
  }
  await syncDirectory(repo);
}

export async function writeFileVersion(
  repo: string,
  path: string,
  value: FileVersion | null,
  durable = false,
) {
  const target = join(repo, path);
  if (value === null) {
    await Deno.remove(target);
    if (durable) await syncDirectory(dirname(target));
    return;
  }
  let dir = repo;
  for (const part of path.split("/").slice(0, -1)) {
    dir = join(dir, part);
    await Deno.mkdir(dir).catch((error) => {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    });
    if (await Deno.realPath(dir) !== dir) {
      throw new Error("Unsafe restore directory.");
    }
    if (durable) await syncDirectory(dirname(dir));
  }
  const stage = await Deno.makeTempFile({ dir: dirname(target) });
  try {
    await Deno.writeFile(stage, Uint8Array.fromBase64(value.content));
    if (Deno.build.os !== "windows") {
      await Deno.chmod(stage, value.mode ?? (value.executable ? 0o700 : 0o600));
    }
    if (durable) {
      using file = await Deno.open(stage, { write: true });
      await file.sync();
    }
    await Deno.rename(stage, target);
    if (durable) await syncDirectory(dirname(target));
  } finally {
    await Deno.remove(stage).catch(() => {});
  }
}
