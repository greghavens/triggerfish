/**
 * Journals project file edits and lists saved snapshots.
 *
 * @module
 */

import { dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import { isCodingPath } from "../core/coding_config.ts";
import { checkConfigManaged } from "./tools/executor/executor_filesystem.ts";
import { WRITE_PROTECTED_BASENAMES } from "../core/security/constants.ts";
import { basename } from "@std/path";
import { applyFileEdits, parseFileEdits } from "../exec/sandbox/file_edits.ts";
import { projectDiffPreview } from "./project_diff_preview.ts";
import {
  type CheckoutPatchHunk,
  checkoutPatchPaths,
  deriveCheckoutPatch,
  parseCheckoutPatch,
} from "../core/conversation/checkout_patch.ts";

import {
  type FileVersion,
  isFileVersion,
  MAX_SNAPSHOT_BYTES,
  type ProjectFiles,
  ProjectSnapshotLimitError,
  readFileVersion,
  sameFileVersion,
  syncFileVersion,
  writeFileVersion,
} from "./project_file_versions.ts";

export {
  type ProjectFiles,
  ProjectSnapshotLimitError,
} from "./project_file_versions.ts";

export interface SnapshotChange {
  readonly path: string;
  readonly before: FileVersion | null;
  readonly after: FileVersion | null;
}

interface FileConflict {
  readonly path: string;
  readonly reason: string;
}

const snapshotId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

const pendingName = ".pending";
const maxTurnFiles = 512;

async function syncDirectory(directory: string) {
  if (Deno.build.os === "windows") return;
  using handle = await Deno.open(directory);
  await handle.sync();
}

async function ensureSnapshotDirectory(directory: string) {
  await Deno.mkdir(directory, { mode: 0o700, recursive: true });
  if (await Deno.realPath(directory) !== directory) {
    throw Error("Invalid snapshot directory.");
  }
}

async function writeSnapshotRecord(
  directory: string,
  name: string,
  value: unknown,
) {
  const staged = await Deno.makeTempFile({ dir: directory });
  try {
    await Deno.writeTextFile(staged, JSON.stringify(value), { mode: 0o600 });
    using handle = await Deno.open(staged, { write: true });
    await handle.sync();
    await Deno.rename(staged, join(directory, name));
    await syncDirectory(directory);
  } finally {
    await Deno.remove(staged).catch(() => {});
  }
}

async function readSnapshotRecord(path: string): Promise<unknown> {
  const info = await Deno.lstat(path);
  if (
    !info.isFile || info.isSymlink || (info.nlink ?? 1) !== 1 ||
    info.size > 2 * MAX_SNAPSHOT_BYTES + 2_000_000
  ) throw Error("Invalid snapshot data.");
  return JSON.parse(await Deno.readTextFile(path));
}

async function exists(path: string): Promise<boolean> {
  return await Deno.lstat(path).then(() => true, (error) => {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  });
}

async function readAfterVersions(repo: string, paths: Iterable<string>) {
  const after = new Map<string, FileVersion>();
  let bytes = 0;
  for (const path of paths) {
    const version = await readFileVersion(repo, path);
    if (!version) continue;
    bytes += version.content.length;
    if (bytes > MAX_SNAPSHOT_BYTES) {
      throw new ProjectSnapshotLimitError(
        "The turn exceeds the snapshot limit.",
      );
    }
    after.set(path, version);
  }
  return after;
}

export function projectFileVersionDigest(version: FileVersion) {
  return createHash("sha256").update(JSON.stringify(version)).digest("hex");
}

export function predictJournaledFileMutation(
  name: "write_file" | "edit_file",
  path: string,
  args: Record<string, unknown>,
  first?: FileVersion,
) {
  const resource = "repo/" + path;
  if (args.path !== resource || args.patch !== undefined) return;
  let expected: string;
  if (name === "write_file") {
    if (
      typeof args.content !== "string" ||
      Object.keys(args).some((key) => key !== "path" && key !== "content")
    ) return;
    expected = args.content;
  } else {
    if (
      !first ||
      Object.keys(args).some((key) =>
        !["path", "old_text", "new_text", "edits"].includes(key)
      )
    ) return;
    const edits = parseFileEdits(args);
    if (!edits.ok) return;
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(
      Uint8Array.fromBase64(first.content),
    );
    const rendered = applyFileEdits(decoded, edits.value);
    if (!rendered.ok) return;
    expected = rendered.value;
  }
  const bytes = new TextEncoder().encode(expected);
  if (bytes.length > 64 * 1024) return;
  const receipt = name === "write_file"
    ? `Wrote ${bytes.length} bytes to ${resource}`
    : `Edited ${resource} (${expected.length} bytes written)`;
  return { bytes, receipt };
}

/** Make each first before-image durable before the caller may change that file. */
export function projectChangeJournal(repo: string, storage: string) {
  const id = crypto.randomUUID();
  const pending = join(storage, pendingName);
  const location = join(pending, id + ".turn");
  const paths = new Set<string>();
  const before = new Map<string, FileVersion>();
  const existingParents = new Set<string>();
  const guarded = new Map<string, { index: number; digest: string }>();
  const reading = new Map<string, Promise<void>>();
  let tail = Promise.resolve();
  let bytes = 0;
  function record(
    path: string,
    original?: { before: FileVersion | null; current: FileVersion },
    prior?: { before: FileVersion | null },
  ) {
    const inflight = reading.get(path);
    if (inflight) return inflight;
    if (paths.has(path)) return Promise.resolve();
    const result = tail.then(async () => {
      const parent = dirname(join(repo, path));
      const parentExists = await Deno.lstat(parent).then(
        (info) => info.isDirectory && !info.isSymlink,
        () => false,
      );
      const version = await readFileVersion(repo, path);
      if (
        original && (!version ||
          projectFileVersionDigest(version) !==
            projectFileVersionDigest(original.current))
      ) {
        throw Error("The recovered file version changed before journaling.");
      }
      const first = original ? original.before : prior ? prior.before : version;
      const next = bytes + (first?.content.length ?? 0);
      if (paths.size >= maxTurnFiles || next > MAX_SNAPSHOT_BYTES) {
        throw new ProjectSnapshotLimitError(
          "The turn exceeds the snapshot limit.",
        );
      }
      if (!paths.size) {
        await ensureSnapshotDirectory(location);
        await syncDirectory(pending);
        await syncDirectory(storage);
      }
      const index = paths.size;
      const digest = original && projectFileVersionDigest(original.current);
      await writeSnapshotRecord(location, index + ".json", {
        path,
        before: first,
        ...(digest && { expectedAfter: digest }),
      });
      paths.add(path);
      if (digest) guarded.set(path, { index, digest });
      if (parentExists) existingParents.add(path);
      if (first) before.set(path, first);
      bytes = next;
    }).finally(() => reading.delete(path));
    reading.set(path, result);
    tail = result.catch(() => {});
    return result;
  }
  return {
    id,
    record,
    /** Journal a file a live-checkout command already changed, from its pre-command version. */
    recordCommandChange(path: string, before: FileVersion | null) {
      return record(path, undefined, { before });
    },
    async seedFileMutation(
      path: string,
      original: FileVersion | null,
      current: FileVersion,
    ) {
      await record(path, { before: original, current });
      if (guarded.get(path)?.digest !== projectFileVersionDigest(current)) {
        throw Error("The recovered file version changed before journaling.");
      }
    },
    async attestFileMutation(
      name: "write_file" | "edit_file",
      path: string,
      args: Record<string, unknown>,
      result: string,
      continuedFrom?: FileVersion,
    ): Promise<string | undefined> {
      await tail;
      const guard = guarded.get(path);
      if (
        !paths.has(path) || !existingParents.has(path) ||
        (continuedFrom
          ? !guard || guard.digest !== projectFileVersionDigest(continuedFrom)
          : paths.size !== 1)
      ) return;
      const first = continuedFrom ?? before.get(path);
      const predicted = predictJournaledFileMutation(name, path, args, first);
      if (!predicted || predicted.receipt !== result) return;
      const { bytes } = predicted;
      const after = await readFileVersion(repo, path);
      if (
        !after || after.content !== bytes.toBase64() ||
        // Ordinary file tools truncate an existing file in place.
        first &&
          (first.mode !== after.mode ||
            first.executable !== after.executable) ||
        sameFileVersion(first ?? null, after)
      ) return;
      await syncFileVersion(repo, path, after);
      const durable = await readFileVersion(repo, path);
      if (
        !durable ||
        projectFileVersionDigest(durable) !== projectFileVersionDigest(after)
      ) return;
      const digest = projectFileVersionDigest(durable);
      if (guard) {
        await writeSnapshotRecord(location, guard.index + ".json", {
          path,
          before: before.get(path) ?? null,
          expectedAfter: digest,
        });
        guarded.set(path, { ...guard, digest });
      }
      return digest;
    },
    async save() {
      await tail;
      const after = await readAfterVersions(repo, paths);
      for (const [path, { digest }] of guarded) {
        const version = after.get(path);
        if (!version || projectFileVersionDigest(version) !== digest) {
          throw Error("The recovered file changed outside the attested edit.");
        }
      }
      const saved = await publishProjectSnapshot(
        storage,
        snapshotChanges(before, after),
        id,
      );
      await Deno.remove(location, { recursive: true }).catch(() => {});
      return saved;
    },
  };
}

/** Promote one orphan turn as a normal snapshot without modifying the checkout. */
export async function recoverProjectTurnSnapshot(
  repo: string,
  storage: string,
  id: string,
  authorize: () => void,
): Promise<string | undefined> {
  authorize();
  if (!snapshotId.test(id)) return;
  const target = join(storage, id + ".json");
  const location = join(storage, pendingName, id + ".turn");
  if (await exists(target)) {
    if (await Deno.realPath(storage) !== storage) {
      throw Error("Invalid snapshot directory.");
    }
    if (await exists(location) && await Deno.realPath(location) === location) {
      await Deno.remove(location, { recursive: true }).catch(() => {});
    }
    return id;
  }
  if (!await exists(location)) return;
  if (await Deno.realPath(location) !== location) {
    throw Error("Invalid pending snapshot directory.");
  }
  const before = new Map<string, FileVersion>();
  const paths = new Set<string>();
  const guarded = new Map<string, string>();
  let bytes = 0;
  for await (const entry of Deno.readDir(location)) {
    if (!entry.isFile || !/^\d+\.json$/.test(entry.name)) continue;
    const record = await readSnapshotRecord(join(location, entry.name));
    if (
      typeof record !== "object" || !record || !("path" in record) ||
      !isCodingPath(record.path) || !("before" in record) ||
      !isFileVersion(record.before) || paths.has(record.path)
    ) {
      throw Error("Invalid pending snapshot.");
    }
    bytes += record.before?.content.length ?? 0;
    if (bytes > MAX_SNAPSHOT_BYTES || paths.size >= maxTurnFiles) {
      throw new ProjectSnapshotLimitError(
        "The turn exceeds the snapshot limit.",
      );
    }
    paths.add(record.path);
    if (record.before) before.set(record.path, record.before);
    if ("expectedAfter" in record) {
      if (
        typeof record.expectedAfter !== "string" ||
        !/^[a-f0-9]{64}$/.test(record.expectedAfter)
      ) {
        throw Error("Invalid pending snapshot version.");
      }
      guarded.set(record.path, record.expectedAfter);
    }
  }
  const after = await readAfterVersions(repo, paths);
  for (const [path, digest] of guarded) {
    const version = after.get(path);
    if (!version || projectFileVersionDigest(version) !== digest) {
      // The continuation's combined undo is incomplete. Its original receipt
      // can still point to the separately verified, published snapshot.
      return;
    }
  }
  authorize();
  const saved = await publishProjectSnapshot(
    storage,
    snapshotChanges(before, after),
    id,
  );
  await Deno.remove(location, { recursive: true }).catch(() => {});
  return saved;
}

/** Checkout paths a text patch may never name, for any caller. */
export function isProjectPatchPath(path: unknown): path is string {
  return isCodingPath(path) && !checkConfigManaged(path) &&
    !WRITE_PROTECTED_BASENAMES.has(basename(path));
}

/** Map every patch path, including move destinations, or refuse the patch. */
export function mapProjectPatchPaths(
  hunks: readonly CheckoutPatchHunk[],
  map: (path: string) => string | null,
): readonly CheckoutPatchHunk[] | null {
  const mapped: CheckoutPatchHunk[] = [];
  for (const hunk of hunks) {
    const path = map(hunk.path);
    if (!isProjectPatchPath(path)) return null;
    if (hunk.type !== "update" || hunk.movePath === undefined) {
      mapped.push({ ...hunk, path });
      continue;
    }
    const movePath = map(hunk.movePath);
    if (!isProjectPatchPath(movePath)) return null;
    mapped.push({ ...hunk, path, movePath });
  }
  return mapped;
}

export interface ProjectPatchPlan {
  /** Every distinct checkout path the patch touches, in first-use order. */
  readonly paths: readonly string[];
  /** Exact version preconditions and results for the changed paths. */
  readonly changes: readonly SnapshotChange[];
  readonly before: ProjectFiles;
  readonly after: ProjectFiles;
  /** Upstream-style operation summary lines, e.g. `A path`, `M path`, `D path`. */
  readonly summary: readonly { status: "A" | "M" | "D"; path: string }[];
  readonly conflicted?: readonly FileConflict[];
}

const newFileMode = 0o644;

function decodePatchText(version: FileVersion): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(Uint8Array.fromBase64(version.content));
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

/**
 * Resolve a parsed text patch against the checkout without writing anything.
 * Operations apply sequentially to an in-memory view, as upstream. Every path
 * must already be mapped and authorized by the caller; the protected path
 * policy is enforced again here. Writes happen only through
 * {@link restoreSnapshotChanges}, which re-verifies each exact `before`
 * version and rolls back on a mismatch.
 */
export async function prepareProjectPatch(
  repo: string,
  hunks: readonly CheckoutPatchHunk[],
  authorize: () => void,
  format?: (path: string, text: string) => Promise<string>,
): Promise<ProjectPatchPlan> {
  const paths = [...new Set(checkoutPatchPaths(hunks))];
  if (!paths.every(isProjectPatchPath)) throw new Error("Invalid patch path.");
  const before = new Map<string, FileVersion>();
  const loaded = new Set<string>();
  let originalBytes = 0;
  const state = new Map<string, FileVersion | null>();
  const summary: { status: "A" | "M" | "D"; path: string }[] = [];
  const empty = { paths, changes: [], before, after: new Map(), summary };
  const fail = (path: string, reason: string): ProjectPatchPlan => ({
    ...empty,
    conflicted: [{ path, reason }],
  });
  const current = async (path: string) => {
    if (!loaded.has(path)) {
      authorize();
      const version = await readFileVersion(repo, path);
      loaded.add(path);
      if (version) {
        originalBytes += version.content.length;
        if (originalBytes > MAX_SNAPSHOT_BYTES) {
          throw new ProjectSnapshotLimitError(
            "The patch exceeds the snapshot limit.",
          );
        }
        before.set(path, version);
      }
      state.set(path, version);
    }
    return state.get(path) ?? null;
  };
  for (const hunk of hunks) {
    let existing: FileVersion | null;
    try {
      existing = await current(hunk.path);
      if (
        hunk.type === "update" && hunk.movePath !== undefined &&
        hunk.movePath !== hunk.path && await current(hunk.movePath)
      ) {
        return fail(hunk.movePath, "The move destination already exists.");
      }
    } catch (error) {
      if (error instanceof ProjectSnapshotLimitError) throw error;
      return fail(
        hunk.path,
        "The patch target is not an available regular file.",
      );
    }
    if (hunk.type === "add") {
      if (existing) return fail(hunk.path, "The file to add already exists.");
      state.set(hunk.path, {
        content: new TextEncoder().encode(hunk.contents).toBase64(),
        executable: false,
        mode: newFileMode,
      });
      summary.push({ status: "A", path: hunk.path });
      continue;
    }
    if (!existing) {
      return fail(
        hunk.path,
        hunk.type === "delete"
          ? `Failed to delete ${hunk.path}: file does not exist`
          : `Failed to read file to update ${hunk.path}: file does not exist`,
      );
    }
    if (hunk.type === "delete") {
      state.set(hunk.path, null);
      summary.push({ status: "D", path: hunk.path });
      continue;
    }
    const text = decodePatchText(existing);
    if (text === null) {
      return fail(
        hunk.path,
        `Failed to read file to update ${hunk.path}: Text patches require a UTF-8 text file.`,
      );
    }
    const derived = deriveCheckoutPatch(hunk.path, hunk.chunks, text);
    if (!derived.ok) return fail(hunk.path, derived.error);
    const next = {
      content: new TextEncoder().encode(derived.value).toBase64(),
      executable: existing.executable,
      mode: existing.mode,
    };
    const target = hunk.movePath ?? hunk.path;
    if (target !== hunk.path) state.set(hunk.path, null);
    state.set(target, next);
    summary.push({ status: "M", path: target });
  }
  if (format) {
    // As upstream, format each written path's final text once, after every
    // hunk has applied, so later hunks still match the unformatted text. The
    // before versions stay the exact preconditions; only results change.
    for (const path of paths) {
      const version = state.get(path);
      if (!version || sameFileVersion(version, before.get(path) ?? null)) {
        continue;
      }
      const text = decodePatchText(version);
      if (text === null) continue;
      authorize();
      const formatted = await format(path, text);
      if (formatted === text) continue;
      state.set(path, {
        ...version,
        content: new TextEncoder().encode(formatted).toBase64(),
      });
    }
  }
  authorize();
  const after = new Map<string, FileVersion>();
  let bytes = 0;
  for (const path of paths) {
    const version = state.get(path) ?? null;
    if (version) after.set(path, version);
    bytes += (before.get(path)?.content.length ?? 0) +
      (version?.content.length ?? 0);
  }
  if (bytes > MAX_SNAPSHOT_BYTES) {
    throw new ProjectSnapshotLimitError(
      "The patch exceeds the snapshot limit.",
    );
  }
  return {
    paths,
    changes: snapshotChanges(before, after),
    before,
    after,
    summary,
  };
}

/** Owner RPC form of a pinned `*** Begin Patch` text patch. */
async function applyProjectPatchText(
  repo: string,
  storage: string,
  patchText: unknown,
  apply: boolean,
  authorize: () => void,
) {
  const parsed = parseCheckoutPatch(patchText);
  if (!parsed.ok) {
    throw new Error("patch verification failed: " + parsed.error);
  }
  const hunks = mapProjectPatchPaths(parsed.value, (path) => path);
  if (!hunks) throw new Error("Invalid patch path.");
  authorize();
  const plan = await prepareProjectPatch(repo, hunks, authorize);
  authorize();
  if (plan.conflicted?.length) {
    const conflicts = new Set(plan.conflicted.map(({ path }) => path));
    return {
      applied: false,
      files: plan.paths.map((path) => ({
        path,
        action: conflicts.has(path) ? "conflict" : "unchanged",
      })),
      preview: projectDiffPreview([]),
      conflicted: plan.conflicted,
    };
  }
  if (!apply) {
    return await restoreSnapshotChanges(
      repo,
      plan.changes,
      "redo",
      false,
      authorize,
    );
  }
  return await applyRecordedChanges(repo, storage, plan.changes, authorize);
}

/**
 * Apply structured `files` edits, or pinned patch text when `patchText` is
 * supplied. Exactly one form may be used; structured callers are unchanged.
 */
export async function applyProjectEdits(
  repo: string,
  storage: string,
  files: unknown,
  apply: boolean,
  authorize: () => void,
  patchText?: unknown,
) {
  if (patchText !== undefined) {
    if (files !== undefined) {
      throw new Error("Supply either files or patchText.");
    }
    return await applyProjectPatchText(
      repo,
      storage,
      patchText,
      apply,
      authorize,
    );
  }
  if (
    !Array.isArray(files) || !files.length || files.length > 32 ||
    JSON.stringify(files).length > 128_000
  ) throw new Error("Invalid multi-file patch.");
  const before = new Map<string, FileVersion>();
  const after = new Map<string, FileVersion>();
  const paths = new Set<string>();
  const conflicted: FileConflict[] = [];
  let bytes = 0;
  for (const edit of files) {
    if (
      !edit || !isCodingPath(edit.path) || paths.has(edit.path) ||
      checkConfigManaged(edit.path) ||
      WRITE_PROTECTED_BASENAMES.has(basename(edit.path))
    ) throw new Error("Invalid patch path.");
    paths.add(edit.path);
    const changes = parseFileEdits(edit);
    if (!changes.ok) throw new Error(changes.error);
    authorize();
    const version = await readFileVersion(repo, edit.path).catch(() => null);
    if (!version) {
      conflicted.push({
        path: edit.path,
        reason:
          "The patch target is missing or is not an available regular file.",
      });
      continue;
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
        .decode(Uint8Array.fromBase64(version.content));
      if (text.includes("\0")) throw Error("Binary file.");
    } catch {
      conflicted.push({
        path: edit.path,
        reason: "Text patches require a UTF-8 text file.",
      });
      continue;
    }
    const updated = applyFileEdits(text, changes.value);
    if (!updated.ok) {
      conflicted.push({ path: edit.path, reason: updated.error });
      continue;
    }
    const content = new TextEncoder().encode(updated.value).toBase64();
    bytes += version.content.length + content.length;
    if (bytes > MAX_SNAPSHOT_BYTES) {
      throw new Error("The patch exceeds the snapshot limit.");
    }
    before.set(edit.path, version);
    after.set(edit.path, { ...version, content });
  }
  authorize();
  if (!apply || conflicted.length) {
    const conflicts = new Set(conflicted.map(({ path }) => path));
    return {
      applied: false,
      files: apply
        ? [...paths].map((path) => ({
          path,
          action: conflicts.has(path)
            ? "conflict"
            : sameFileVersion(before.get(path) ?? null, after.get(path) ?? null)
            ? "unchanged"
            : "replace",
        }))
        : [...paths],
      preview: projectDiffPreview(
        [...before].map(([path, from]) => ({
          path,
          from,
          to: after.get(path) ?? null,
        })),
      ),
      ...(conflicted.length ? { conflicted } : {}),
    };
  }
  return await applyRecordedChanges(
    repo,
    storage,
    snapshotChanges(before, after),
    authorize,
  );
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

function isChangeList(changes: unknown): changes is SnapshotChange[] {
  return Array.isArray(changes) && changes.length <= 8000 &&
    changes.every((change) =>
      change && isCodingPath(change.path) &&
      isFileVersion(change.before) && isFileVersion(change.after)
    ) && new Set(changes.map(({ path }) => path)).size === changes.length;
}

/** Recover interrupted transactions without changing any checkout file. */
export async function recoverProjectSnapshots(
  repo: string,
  storage: string,
  authorize: () => void,
) {
  const pending = join(storage, pendingName);
  if (!await exists(pending)) return;
  if (await Deno.realPath(pending) !== pending) {
    throw Error("Invalid pending snapshot directory.");
  }
  for await (const entry of Deno.readDir(pending)) {
    authorize();
    if (entry.isDirectory && entry.name.endsWith(".turn")) {
      await recoverProjectTurnSnapshot(
        repo,
        storage,
        entry.name.slice(0, -5),
        authorize,
      )
        .catch(() => undefined);
    } else if (entry.isFile && entry.name.endsWith(".command.json")) {
      const id = entry.name.slice(0, -13);
      if (!snapshotId.test(id)) continue;
      const source = join(pending, entry.name);
      try {
        const target = join(storage, id + ".json");
        if (!await exists(target)) {
          const changes = await readSnapshotRecord(source);
          if (!isChangeList(changes)) continue;
          const committed: SnapshotChange[] = [];
          let conflict = false;
          for (const change of changes) {
            const current = await readFileVersion(repo, change.path);
            if (sameFileVersion(current, change.after)) committed.push(change);
            else if (!sameFileVersion(current, change.before)) conflict = true;
          }
          authorize();
          // Leave ambiguous versions quarantined. Their mutation cannot be attributed.
          if (conflict) continue;
          await publishProjectSnapshot(storage, committed, id);
        }
        await Deno.remove(source);
      } catch {
        // Keep unreadable or conflicting recovery data separate from normal history.
      }
    }
  }
}

function snapshotChanges(
  before: ProjectFiles,
  after: ProjectFiles,
): SnapshotChange[] {
  const changes: SnapshotChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const first = before.get(path) ?? null;
    const last = after.get(path) ?? null;
    if (!sameFileVersion(first, last)) {
      changes.push({ path, before: first, after: last });
    }
  }
  return changes;
}

async function publishProjectSnapshot(
  directory: string,
  changes: readonly SnapshotChange[],
  id: string = crypto.randomUUID(),
): Promise<string | undefined> {
  if (!changes.length) return;
  await ensureSnapshotDirectory(directory);
  using lock = await Deno.open(join(directory, ".retention.lock"), {
    read: true,
    write: true,
    create: true,
    mode: 0o600,
  });
  await lock.lock(true);
  await writeSnapshotRecord(directory, id + ".json", changes);
  // Temporary records are in .pending and never count toward retained history.
  const retained = (await listProjectSnapshots(directory)).filter((existing) =>
    existing !== id
  );
  for (const obsolete of retained.slice(99)) {
    await Deno.remove(join(directory, obsolete + ".json"));
  }
  return id;
}

export function saveProjectSnapshot(
  storage: string,
  before: ProjectFiles,
  after: ProjectFiles,
) {
  return publishProjectSnapshot(storage, snapshotChanges(before, after));
}

export async function restoreProjectSnapshot(
  repo: string,
  storageDir: string,
  id: string,
  direction: "undo" | "redo",
  apply: boolean,
  authorize: () => void,
) {
  return await restoreSnapshotChanges(
    repo,
    await readProjectSnapshotChanges(storageDir, id),
    direction,
    apply,
    authorize,
  );
}

export async function readProjectSnapshotChanges(
  storageDir: string,
  id: string,
): Promise<readonly SnapshotChange[]> {
  if (!snapshotId.test(id) || await Deno.realPath(storageDir) !== storageDir) {
    throw new Error("Invalid snapshot.");
  }
  const changes = await readSnapshotRecord(join(storageDir, id + ".json"));
  if (!isChangeList(changes)) throw Error("Invalid snapshot data.");
  return changes;
}

export async function restoreSnapshotChanges(
  repo: string,
  changes: readonly SnapshotChange[],
  direction: "undo" | "redo",
  apply: boolean,
  authorize: () => void,
  durable = false,
) {
  const entries = changes.map(({ path, before, after }) => ({
    path,
    from: direction === "undo" ? after : before,
    to: direction === "undo" ? before : after,
  }));
  const report: { path: string; action: string }[] = [];
  const conflicted: FileConflict[] = [];
  for (const entry of entries) {
    authorize();
    const current = await readFileVersion(repo, entry.path).catch(() =>
      undefined
    );
    if (
      current === undefined || (
        !sameFileVersion(current, entry.to) &&
        !sameFileVersion(current, entry.from)
      )
    ) {
      conflicted.push({
        path: entry.path,
        reason: current === undefined
          ? "The checkout file could not be verified as a bounded regular file."
          : !current
          ? "The expected checkout file is missing."
          : !entry.from
          ? "A file already exists at this path."
          : current.content === entry.from.content
          ? "The checkout file mode differs from the expected mode."
          : "The checkout file contents differ from the expected contents.",
      });
      report.push({ path: entry.path, action: "conflict" });
      continue;
    }
    const action = sameFileVersion(current, entry.to)
      ? "unchanged"
      : !entry.from
      ? "create"
      : !entry.to
      ? "delete"
      : "replace";
    report.push({ path: entry.path, action });
  }
  if (!apply || conflicted.length) {
    return {
      applied: false,
      files: report,
      preview: projectDiffPreview(
        entries.map((entry, index) =>
          report[index].action === "unchanged"
            ? { ...entry, from: entry.to }
            : entry
        ),
      ),
      ...(conflicted.length ? { conflicted } : {}),
    };
  }
  const written: typeof entries = [];
  try {
    for (const entry of entries) {
      authorize();
      const current = await readFileVersion(repo, entry.path);
      if (sameFileVersion(current, entry.to)) {
        if (durable) await syncFileVersion(repo, entry.path, entry.to);
        continue;
      }
      if (!sameFileVersion(current, entry.from)) {
        throw new Error("A file changed after the preview.");
      }
      await writeFileVersion(repo, entry.path, entry.to, durable);
      written.push(entry);
    }
  } catch (error) {
    for (const entry of written.reverse()) {
      if (sameFileVersion(await readFileVersion(repo, entry.path), entry.to)) {
        await writeFileVersion(repo, entry.path, entry.from, durable);
      }
    }
    throw error;
  }
  return { applied: true, files: report };
}

/** Apply the explicitly selected output versions from a successful jailed command. */
export async function applyProjectCommandOutputs(
  repo: string,
  storage: string,
  paths: readonly string[],
  before: ProjectFiles,
  after: ProjectFiles,
  authorize: () => void,
  record?: (path: string) => Promise<void>,
): Promise<
  {
    readonly snapshot?: string;
    readonly conflict?: boolean;
    readonly applied?: boolean;
  }
> {
  let bytes = 0;
  for (const path of paths) {
    authorize();
    const expected = before.get(path) ?? null;
    if (!sameFileVersion(await readFileVersion(repo, path), expected)) {
      return { conflict: true };
    }
    bytes += (expected?.content.length ?? 0) +
      (after.get(path)?.content.length ?? 0);
    if (bytes > MAX_SNAPSHOT_BYTES) {
      throw new ProjectSnapshotLimitError(
        "The selected command outputs exceed the snapshot limit.",
      );
    }
  }
  for (const path of paths) {
    authorize();
    await record?.(path);
  }
  authorize();
  const changes = snapshotChanges(before, after);
  if (!changes.length) return {};
  // The owning turn already persisted these before-images. Apply the transaction
  // in memory and let the turn publish a single aggregate snapshot.
  if (record) {
    const result = await restoreSnapshotChanges(
      repo,
      changes,
      "redo",
      true,
      authorize,
    );
    return result.applied ? { applied: true } : { conflict: true };
  }

  const result = await applyRecordedChanges(repo, storage, changes, authorize);
  return result.applied
    ? { applied: true, snapshot: result.snapshot }
    : { conflict: true };
}

/** Keep the recovery record private until the checked writes succeed. */
async function applyRecordedChanges(
  repo: string,
  storage: string,
  changes: readonly SnapshotChange[],
  authorize: () => void,
) {
  if (!changes.length) {
    return { applied: false, files: [], snapshot: undefined };
  }
  const id = crypto.randomUUID();
  const pending = join(storage, pendingName);
  await ensureSnapshotDirectory(pending);
  await syncDirectory(storage);
  const filename = id + ".command.json";
  await writeSnapshotRecord(pending, filename, changes);
  const result = await restoreSnapshotChanges(
    repo,
    changes,
    "redo",
    true,
    authorize,
    true,
  );
  if (!result.applied) {
    await Deno.remove(join(pending, filename));
    return { ...result, snapshot: undefined };
  }
  const snapshot = await publishProjectSnapshot(storage, changes, id);
  await Deno.remove(join(pending, filename)).catch(() => {});
  return { ...result, snapshot };
}
