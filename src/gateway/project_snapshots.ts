import { dirname, join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";
import { checkConfigManaged } from "./tools/executor/executor_filesystem.ts";
import { WRITE_PROTECTED_BASENAMES } from "../core/security/constants.ts";
import { basename } from "@std/path";
import { applyFileEdits, parseFileEdits } from "../exec/sandbox/file_edits.ts";

interface FileVersion {
  readonly content: string;
  readonly executable: boolean;
  readonly mode?: number;
}

export type ProjectFiles = ReadonlyMap<string, FileVersion>;

interface SnapshotChange {
  readonly path: string;
  readonly before: FileVersion | null;
  readonly after: FileVersion | null;
}

const maxBytes = 12 * 1024 * 1024;
const snapshotId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function equal(a: FileVersion | null, b: FileVersion | null): boolean {
  return a?.content === b?.content && a?.executable === b?.executable &&
    (a?.mode === undefined || b?.mode === undefined || a.mode === b.mode);
}

async function readVersion(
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
      !info.isFile || info.isSymlink || (info.nlink ?? 1) !== 1 ||
      info.size > maxBytes
    ) {
      throw new Error(
        "Only bounded, regular repository files can be restored.",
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

/** Journal the first version of each file that a coding turn attempts to edit. */
export function projectChangeJournal(repo: string, storage: string) {
  const paths = new Set<string>();
  const reading = new Map<string, Promise<void>>();
  const before = new Map<string, FileVersion>();
  let bytes = 0;
  return {
    record(path: string) {
      const pending = reading.get(path);
      if (pending) return pending;
      if (paths.has(path)) return Promise.resolve();
      const result = readVersion(repo, path).then((version) => {
        if (
          paths.size >= 512 || bytes + (version?.content.length ?? 0) > maxBytes
        ) {
          throw new Error("The turn exceeds the snapshot limit.");
        }
        paths.add(path);
        if (version) {
          bytes += version.content.length;
          before.set(path, version);
        }
      }).finally(() => reading.delete(path));
      reading.set(path, result);
      return result;
    },
    async save() {
      const after = new Map<string, FileVersion>();
      let bytes = 0;
      for (const path of paths) {
        const version = await readVersion(repo, path);
        if (!version) continue;
        bytes += version.content.length;
        if (bytes > maxBytes) {
          throw new Error("The turn exceeds the snapshot limit.");
        }
        after.set(path, version);
      }
      return await saveProjectSnapshot(storage, before, after);
    },
  };
}

export async function applyProjectEdits(
  repo: string,
  storage: string,
  files: unknown,
  apply: boolean,
  authorize: () => void,
) {
  if (
    !Array.isArray(files) || !files.length || files.length > 32 ||
    JSON.stringify(files).length > 128_000
  ) throw new Error("Invalid multi-file patch.");
  const before = new Map<string, FileVersion>();
  const after = new Map<string, FileVersion>();
  let bytes = 0;
  for (const edit of files) {
    if (
      !edit || !isCodingPath(edit.path) || before.has(edit.path) ||
      checkConfigManaged(edit.path) ||
      WRITE_PROTECTED_BASENAMES.has(basename(edit.path))
    ) throw new Error("Invalid patch path.");
    const version = await readVersion(repo, edit.path);
    if (!version) throw new Error("Patch targets an unavailable file.");
    const changes = parseFileEdits(edit);
    if (!changes.ok) throw new Error(changes.error);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(
        Uint8Array.fromBase64(version.content),
      );
    const updated = applyFileEdits(text, changes.value);
    if (!updated.ok) throw new Error(updated.error);
    const content = new TextEncoder().encode(updated.value).toBase64();
    bytes += version.content.length + content.length;
    if (bytes > maxBytes) {
      throw new Error("The patch exceeds the snapshot limit.");
    }
    before.set(edit.path, version);
    after.set(edit.path, { ...version, content });
  }
  authorize();
  if (!apply) return { applied: false, files: [...before.keys()] };
  const id = await saveProjectSnapshot(storage, before, after);
  if (!id) return { applied: false, files: [] };
  return {
    ...await restoreProjectSnapshot(repo, storage, id, "redo", true, authorize),
    snapshot: id,
  };
}

/** Return published snapshots by modification time, with stable ordering for ties. */
export async function listProjectSnapshots(directory: string) {
  const rows: { id: string; time: number }[] = [];
  try {
    if (await Deno.realPath(directory) !== directory) {
      throw Error("Invalid snapshot directory.");
    }
    for await (const item of Deno.readDir(directory)) {
      const id = item.name.slice(0, -5);
      if (
        !item.isFile || !item.name.endsWith(".json") || !snapshotId.test(id)
      ) continue;
      try {
        const stat = await Deno.lstat(join(directory, item.name));
        if (stat.isFile && !stat.isSymlink) {
          rows.push({ id, time: stat.mtime?.valueOf() ?? 0 });
        }
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  return rows.sort((a, b) => b.time - a.time || a.id.localeCompare(b.id)).map(
    (row) => row.id,
  );
}

export async function saveProjectSnapshot(
  storageDir: string,
  before: ProjectFiles,
  after: ProjectFiles,
): Promise<string | undefined> {
  const changes: SnapshotChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const first = before.get(path) ?? null;
    const last = after.get(path) ?? null;
    if (!equal(first, last)) changes.push({ path, before: first, after: last });
  }
  if (!changes.length) return;
  const id = crypto.randomUUID();
  await Deno.mkdir(storageDir, { mode: 0o700, recursive: true });
  if (await Deno.realPath(storageDir) !== storageDir) {
    throw new Error("Invalid snapshot directory.");
  }
  const staged = await Deno.makeTempFile({ dir: storageDir });
  try {
    await Deno.writeTextFile(staged, JSON.stringify(changes), { mode: 0o600 });
    using lock = await Deno.open(join(storageDir, ".retention.lock"), {
      read: true,
      write: true,
      create: true,
      mode: 0o600,
    });
    await lock.lock(true);
    // Prune oldest published snapshots before admitting another.
    for (const obsolete of (await listProjectSnapshots(storageDir)).slice(99)) {
      await Deno.remove(join(storageDir, obsolete + ".json"));
    }
    await Deno.rename(staged, join(storageDir, id + ".json"));
  } finally {
    await Deno.remove(staged).catch(() => {});
  }
  return id;
}

function validVersion(value: unknown): value is FileVersion | null {
  if (value === null) return true;
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<FileVersion>;
  return typeof file.executable === "boolean" &&
    typeof file.content === "string" &&
    file.content.length <= maxBytes &&
    /^[A-Za-z0-9+/]*={0,2}$/.test(file.content) &&
    (file.mode === undefined ||
      (Number.isSafeInteger(file.mode) && file.mode >= 0 &&
        file.mode <= 0o777));
}

async function writeVersion(
  repo: string,
  path: string,
  value: FileVersion | null,
) {
  const target = join(repo, path);
  if (value === null) {
    await Deno.remove(target);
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
  }
  const stage = await Deno.makeTempFile({ dir: dirname(target) });
  try {
    await Deno.writeFile(stage, Uint8Array.fromBase64(value.content));
    if (Deno.build.os !== "windows") {
      await Deno.chmod(stage, value.mode ?? (value.executable ? 0o700 : 0o600));
    }
    await Deno.rename(stage, target);
  } finally {
    await Deno.remove(stage).catch(() => {});
  }
}

export async function restoreProjectSnapshot(
  repo: string,
  storageDir: string,
  id: string,
  direction: "undo" | "redo",
  apply: boolean,
  authorize: () => void,
) {
  if (!snapshotId.test(id) || await Deno.realPath(storageDir) !== storageDir) {
    throw new Error("Invalid snapshot.");
  }
  const source = join(storageDir, id + ".json");
  const info = await Deno.lstat(source);
  if (
    !info.isFile || info.isSymlink || (info.nlink ?? 1) !== 1 ||
    info.size > 2 * maxBytes + 2_000_000
  ) {
    throw new Error("Invalid snapshot data.");
  }
  const changes: SnapshotChange[] = JSON.parse(await Deno.readTextFile(source));
  if (
    !Array.isArray(changes) || changes.length > 8000 ||
    changes.some((change) =>
      !change || !isCodingPath(change.path) ||
      !validVersion(change.before) || !validVersion(change.after)
    ) ||
    new Set(changes.map(({ path }) => path)).size !== changes.length
  ) throw new Error("Invalid snapshot data.");
  const entries = changes.map(({ path, before, after }) => ({
    path,
    from: direction === "undo" ? after : before,
    to: direction === "undo" ? before : after,
  }));
  const report: { path: string; action: string }[] = [];
  for (const entry of entries) {
    const current = await readVersion(repo, entry.path);
    report.push({
      path: entry.path,
      action: equal(current, entry.to)
        ? "unchanged"
        : !equal(current, entry.from)
        ? "conflict"
        : !entry.from
        ? "create"
        : !entry.to
        ? "delete"
        : "replace",
    });
  }
  if (!apply || report.some(({ action }) => action === "conflict")) {
    return { applied: false, files: report };
  }
  const written: typeof entries = [];
  try {
    for (const entry of entries) {
      authorize();
      const current = await readVersion(repo, entry.path);
      if (equal(current, entry.to)) continue;
      if (!equal(current, entry.from)) {
        throw new Error("A file changed after the preview.");
      }
      await writeVersion(repo, entry.path, entry.to);
      written.push(entry);
    }
  } catch (error) {
    for (const entry of written.reverse()) {
      if (equal(await readVersion(repo, entry.path), entry.to)) {
        await writeVersion(repo, entry.path, entry.from);
      }
    }
    throw error;
  }
  return { applied: true, files: report };
}
