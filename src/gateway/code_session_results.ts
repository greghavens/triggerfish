/** File changes and published commits belonging to one Code conversation. */
import { createHash } from "node:crypto";
import { join } from "@std/path";
import type { StorageProvider } from "../core/storage/provider.ts";
import { redactErrorText } from "../core/logger/redactor.ts";
import type { FileVersion } from "./project_file_versions.ts";
import { sameFileVersion } from "./project_file_versions.ts";
import type { SnapshotChange } from "./project_snapshots.ts";

import type { HiddenFileEdit } from "./code_file_rewind.ts";

type Git = (args: string[], cwd?: string) => Promise<string>;
type Counts = { added: number | null; removed: number | null };
type FileChange = "added" | "deleted" | "modified";
type Commit = { hash: string; subject: string };
type Version = FileVersion | null;
interface Edit extends SnapshotChange {
  turnId?: string;
  head?: string;
  at: number;
  checkedTip?: string;
}
interface State {
  snapshots: string[];
  edits: Edit[];
  commits: (Commit & { paths: string[] })[];
  migrated?: boolean;
  summaries?: ({ path: string } & Counts)[];
}
export interface SessionResultSnapshot {
  id: string;
  changes: readonly SnapshotChange[];
  at: number;
}
interface ReadOptions {
  channel: string;
  git: Git;
  authorize: (path: string) => Promise<boolean>;
  verify: () => Promise<void>;
  legacy: () => Promise<SessionResultSnapshot[]>;
  path?: string;
  hidden?: readonly HiddenFileEdit[];
}
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const codeSessionResultsKey = (channel: string) =>
  "coding-results:" + channel;

function append(
  state: State,
  id: string,
  changes: readonly SnapshotChange[],
  at: number,
  head?: string,
) {
  if (state.snapshots.includes(id)) return;
  state.snapshots.push(id);
  state.edits.push(...changes.map((change) => ({ ...change, turnId: id, at, head })));
  state.summaries = state.summaries?.filter((row) =>
    !changes.some((change) => change.path === row.path)
  );
}

function currentEdits(edits: Edit[], hidden?: readonly HiddenFileEdit[]) {
  if (!hidden?.length) return edits;
  return edits.flatMap(edit => {
    const later = hidden.find(row => row.turnId === edit.turnId && row.path === edit.path);
    if (!later) return [edit];
    return later.whole || sameFileVersion(edit.before, later.before) ? [] : [{...edit, after:later.before}];
  });
}

function groups(edits: Edit[]) {
  const groups: Edit[][] = [];
  for (const edit of edits) {
    const previous = groups.at(-1);
    if (previous && sameFileVersion(previous.at(-1)!.after, edit.before)) {
      previous.push(edit);
    } else groups.push([edit]);
  }
  return groups;
}

function fileObject(file: Version, digits: number) {
  if (!file) return "0".repeat(digits);
  const bytes = Uint8Array.fromBase64(file.content);
  return createHash(digits === 64 ? "sha256" : "sha1")
    .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
}

function matches(file: Version, hash: string, mode: string) {
  return fileObject(file, hash.length) === hash &&
    (file?.executable ?? false) === (mode === "100755");
}

async function trackedTip(git: Git) {
  const ref =
    (await git(["rev-parse", "--symbolic-full-name", "@{upstream}"]).catch(() =>
      ""
    )).trim();
  if (!ref.startsWith("refs/remotes/")) return;
  // Fetch updates the same ref. Only Git's local successful-push entry confirms publication.
  const tip = (await git([
    "reflog", "show", "-1", "--format=%H", "--grep-reflog=^update by push$", ref,
  ])).trim();
  if (objectId.test(tip)) return { ref, key: ref + ":" + tip };
}

async function pushHistory(git: Git, ref: string, since: number) {
  const [remote, local] = await Promise.all([
    git(["reflog", "show", "-z", "--date=unix", "--format=%H%x00%gD%x00%gs", ref]),
    // A commit imported by fetch or fast-forward is not a commit made in this checkout.
    git(["reflog", "show", "--format=%H", "--extended-regexp",
      "--grep-reflog=^(commit( [(][^)]*[)])?:|cherry-pick:|revert:|am:|rebase [(](pick|edit|reword|squash|fixup|continue)[)]:|(merge|pull) .*: Merge made by)", "HEAD"]),
  ]);
  const fields = remote.split("\0");
  const ranges: { tip: string; previous?: string; at: number }[] = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const [tip, selector, action] = fields.slice(i, i + 3);
    const seconds = /@\{(\d+)\}$/.exec(selector)?.[1];
    if (!seconds || !objectId.test(tip)) throw Error("Invalid Git reflog.");
    const at = Number(seconds);
    if (at < since || action !== "update by push") continue;
    const previous = fields[i + 3];
    ranges.push({ tip, previous: objectId.test(previous ?? "") ? previous : undefined, at });
  }
  return { ranges: ranges.reverse(), local: new Set(local.trim().split("\n")) };
}

async function pathHistory(git: Git, pushed: Awaited<ReturnType<typeof pushHistory>>, edit: Edit) {
  const commits = [];
  const seen = new Set<string>();
  const since = Math.floor(edit.at / 1000);
  for (const { tip, previous, at } of pushed.ranges) {
    if (at < since || tip === edit.head) continue;
    const range = edit.head && objectId.test(edit.head) ? ["^" + edit.head] : ["--since=@" + since];
    const log = await git([
      "log", "--reverse", "--topo-order", "--full-history", "--diff-merges=combined",
      "--no-abbrev", "--raw", "--no-renames", "--no-color", "--no-show-signature", "-z",
      "--format=%H%x00%s", ...range, tip, ...(previous ? ["^" + previous] : []),
      "--", ":(literal)" + edit.path,
    ]);
    if (log && !log.endsWith("\0")) throw Error("Incomplete Git history.");
    const fields = log.split("\0");
    for (let i = 0; i < fields.length - 1;) {
      const hash = fields[i++], subject = fields[i++];
      if (!objectId.test(hash) || subject === undefined) throw Error("Invalid Git history.");
      // Combined merge records have a separator, then one colon and old mode/object
      // per parent. A merge inheriting the path from a parent has no raw record.
      if (fields[i] === "") i++;
      while (fields[i]?.trimStart().startsWith(":")) {
        const raw = fields[i++].trimStart();
        const parents = raw.match(/^:+/)![0].length;
        const path = fields[i++];
        const parts = raw.slice(parents).split(" ");
        const versions = parents + 1;
        if (parents < 1 || parts.length !== 2 * versions + 1 || path === undefined ||
          !parts.slice(0, versions).every(mode => /^\d{6}$/.test(mode)) ||
          !parts.slice(versions, -1).every(id => objectId.test(id))) throw Error("Invalid Git file change.");
        if (path !== edit.path || !pushed.local.has(hash) || seen.has(hash)) continue;
        seen.add(hash);
        commits.push({ hash, subject: redactErrorText(subject),
          oldMode: parts[0], newMode: parts[parents],
          oldObject: parts[versions], newObject: parts[2 * versions - 1] });
      }
    }
  }
  return commits;
}

/** Compare the saved bytes in a private, disposable directory, outside the repository's attributes and filters. */
async function compare(
  git: Git,
  path: string,
  before: Version,
  after: Version,
  preview: boolean,
) {
  const dir = await Deno.makeTempDir({ prefix: "triggerfish-diff-" });
  const absent = Deno.build.os === "windows" ? "NUL" : "/dev/null";
  const names = [before ? "before" : absent, after ? "after" : absent];
  try {
    const header = "--- " + (before ? "a/" + path : "/dev/null") + "\n+++ " +
      (after ? "b/" + path : "/dev/null");
    for (const [i, file] of [before, after].entries()) {
      if (!file) continue;
      let bytes: Uint8Array = Uint8Array.fromBase64(file.content);
      if (preview) {
        if (bytes.includes(0)) {
          return {
            diff: header + "\nBinary files differ",
            added: null,
            removed: null,
          };
        }
        try {
          const text = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
          }).decode(bytes);
          bytes = new TextEncoder().encode(redactErrorText(text));
        } catch {
          return {
            diff: header + "\nBinary files differ",
            added: null,
            removed: null,
          };
        }
      }
      await Deno.writeFile(join(dir, names[i]), bytes, {
        mode: file.executable ? 0o700 : 0o600,
      });
    }
    const args = [
      "diff",
      "--no-index",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
    ];
    if (!preview) {
      const raw = await git([...args, "--numstat", "--", ...names], dir);
      const match = /^(\d+)\t(\d+)\t/.exec(raw);
      return {
        added: raw ? match ? Number(match[1]) : null : 0,
        removed: raw ? match ? Number(match[2]) : null : 0,
        diff: "",
      };
    }
    const raw = await git([...args, "--", ...names], dir);
    const lines = raw.split("\n");
    const start = lines.findIndex((line) => line.startsWith("@@ "));
    const metadata = lines.filter((line) =>
      /^(old mode |new mode |new file mode |deleted file mode )/.test(line)
    );
    const diff = [
      header,
      ...metadata,
      ...(start >= 0
        ? lines.slice(start)
        : lines.some((line) => line.startsWith("Binary files "))
        ? ["Binary files differ"]
        : []),
    ].join("\n");
    return { diff, added: null, removed: null };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** Project a partial push onto each turn boundary before consuming any recorded edit. */
async function remainingAfterPartialPush(git: Git, edits: Edit[], pushed: FileVersion) {
  if (edits.length === 1) return [{ ...edits[0], before: pushed }];
  const base = edits[0].before;
  const directory = await Deno.makeTempDir({ prefix: "triggerfish-partial-push-" });
  try {
    await Deno.writeFile(join(directory, "base"), Uint8Array.fromBase64(base?.content ?? ""));
    await Deno.writeFile(join(directory, "pushed"), Uint8Array.fromBase64(pushed.content));
    const remaining: Edit[] = [];
    let before: Version = pushed;
    for (const edit of edits) {
      let after = edit.after;
      if (edit !== edits.at(-1)) {
        if (sameFileVersion(after, base)) after = pushed;
        else {
          if (!after) return;
          await Deno.writeFile(join(directory, "boundary"), Uint8Array.fromBase64(after.content));
          try {
            await git(["merge-file", "--", "boundary", "base", "pushed"], directory);
          } catch {
            // This overlap cannot be apportioned between turns with confidence.
            return;
          }
          const content = (await Deno.readFile(join(directory, "boundary"))).toBase64();
          const executable = after.executable === (base?.executable ?? false) ? pushed.executable : after.executable;
          if (content !== after.content || executable !== after.executable) after = { content, executable };
        }
      }
      if (!sameFileVersion(before, after)) remaining.push({ ...edit, before, after });
      before = after;
    }
    return remaining;
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

async function pushedPortion(
  git: Git,
  edits: Edit[],
  commit: Awaited<ReturnType<typeof pathHistory>>[number],
) {
  // A single commit can carry several turns. Keep every later turn on this path.
  const matching = edits.findLastIndex((edit) =>
    matches(edit.after, commit.newObject, commit.newMode)
  );
  if (matching >= 0) {
    edits.splice(0, matching + 1);
    return true;
  }
  const first = edits[0];
  if (
    !matches(first.before, commit.oldObject, commit.oldMode) ||
    !["100644", "100755"].includes(commit.newMode)
  ) return false;
  // A selectively staged commit can contain just some lines of this snapshot.
  // Only accept a textual intermediate version when its edits are part of the saved change.
  const size = Number((await git(["cat-file", "-s", commit.newObject])).trim());
  if (!Number.isSafeInteger(size) || size > 128_000) return false;
  const text = await git(["cat-file", "blob", commit.newObject]);
  const version = {
    content: new TextEncoder().encode(text).toBase64(),
    executable: commit.newMode === "100755",
  };
  if (!matches(version, commit.newObject, commit.newMode)) return false;
  const last = edits.at(-1)!.after;
  const [whole, sent, left] = await Promise.all([
    compare(git, first.path, first.before, last, false),
    compare(git, first.path, first.before, version, false),
    compare(git, first.path, version, last, false),
  ]);
  if (
    [whole, sent, left].some((v) => v.added === null || v.removed === null) ||
    !sent.added && !sent.removed ||
    sent.added! + left.added! !== whole.added ||
    sent.removed! + left.removed! !== whole.removed
  ) return false;
  const remaining = await remainingAfterPartialPush(git, edits, version);
  if (!remaining) return false;
  edits.splice(0, edits.length, ...remaining);
  return true;
}

async function reconcile(state: State, options: ReadOptions, tip: { ref: string; key: string }) {
  const remaining: Edit[] = [];
  let changed = false;
  let pushed: Awaited<ReturnType<typeof pushHistory>> | undefined;
  for (const path of new Set(state.edits.map((edit) => edit.path))) {
    const edits = state.edits.filter((edit) => edit.path === path);
    if (edits.every(edit => edit.checkedTip === tip.key) || !await options.authorize(path)) {
      remaining.push(...edits);
      continue;
    }
    changed = true;
    pushed ??= await pushHistory(options.git, tip.ref, Math.floor(
      state.edits.reduce((earliest, edit) => Math.min(earliest, edit.at), Infinity) / 1000,
    ));
    for (const group of groups(edits)) {
      const history = await pathHistory(options.git, pushed, group[0]);
      // Later turns may start after a commit that happens to have identical bytes.
      // Only consider each turn's own post-baseline history.
      const baseline = (edit: Edit) => (edit.head ?? "") + ":" + Math.floor(edit.at / 1000);
      const eligible = new Map<string, Set<string>>([
        [
          baseline(group[0]),
          new Set(history.map(({ hash }) => hash)),
        ],
      ]);
      for (const commit of history) {
        let length = 0;
        for (const edit of group) {
          const key = baseline(edit);
          if (!eligible.has(key)) {
            const candidate = await pathHistory(options.git, pushed, edit);
            eligible.set(key, new Set(candidate.map(({ hash }) => hash)));
          }
          if (!eligible.get(key)!.has(commit.hash)) break;
          length++;
        }
        const prefix = group.slice(0, length);
        if (!length || !await pushedPortion(options.git, prefix, commit)) {
          continue;
        }
        group.splice(0, length, ...prefix);
        state.summaries = state.summaries?.filter((row) => row.path !== path);
        let saved = state.commits.find((row) => row.hash === commit.hash);
        if (!saved) {
          state.commits.push(
            saved = { hash: commit.hash, subject: commit.subject, paths: [] },
          );
        }
        if (!saved.paths.includes(path)) saved.paths.push(path);
      }
      remaining.push(...group.map(edit => ({ ...edit, checkedTip: tip.key })));
    }
  }
  state.edits = remaining;
  return changed;
}

export function createCodeSessionResults(storage: StorageProvider) {
  async function load(key: string): Promise<State> {
    return JSON.parse(
      await storage.get(key) ?? '{"snapshots":[],"edits":[],"commits":[]}',
    );
  }
  async function migrate(state: State, legacy: ReadOptions["legacy"]) {
    if (state.migrated) return false;
    for (const old of await legacy()) append(state, old.id, old.changes, old.at);
    state.edits.sort((a, b) => a.at - b.at);
    state.migrated = true;
    return true;
  }
  return {
    async record(
      channel: string,
      id: string,
      changes: readonly SnapshotChange[],
      head?: string,
      at = Date.now(),
      legacy?: ReadOptions["legacy"],
    ) {
      const key = codeSessionResultsKey(channel);
      await navigator.locks.request(key, async () => {
        const state = await load(key);
        if (legacy) await migrate(state, legacy);
        append(state, id, changes, at, head);
        await storage.set(key, JSON.stringify(state));
      });
    },
    async keepCursor(channel: string, hidden: readonly HiddenFileEdit[]) {
      const key = codeSessionResultsKey(channel);
      await navigator.locks.request(key,async () => {
        const state = await load(key);
        state.edits = currentEdits(state.edits,hidden);
        delete state.summaries;
        await storage.set(key,JSON.stringify(state));
      });
    },
    async fork(source: string, target: string, retained: ReadonlySet<string>, hidden: readonly HiddenFileEdit[],
      full: boolean, legacy: ReadOptions["legacy"]) {
      const key = codeSessionResultsKey(source);
      await navigator.locks.request(key, async () => {
        const state = await load(key);
        await migrate(state,legacy);
        const edits = currentEdits(full ? state.edits : state.edits.filter(edit => edit.turnId && retained.has(edit.turnId)), hidden);
        await storage.set(codeSessionResultsKey(target),JSON.stringify({
          snapshots: [...retained], edits, commits: full ? state.commits : [], migrated:true,
        } satisfies State));
      });
    },
    async read(options: ReadOptions) {
      const { channel, git, authorize, verify, path } = options;
      const key = codeSessionResultsKey(channel);
      return await navigator.locks.request(key, async () => {
        const state = await load(key);
        let changed = await migrate(state, options.legacy);
        const tip = state.edits.length && await trackedTip(git);
        if (tip && await reconcile(state, options, tip)) changed = true;
        const visible = currentEdits(state.edits, options.hidden);
        const files: ({ path: string; change: FileChange } & Counts)[] = [];
        const diffs: string[] = [];
        for (const name of new Set(visible.map((edit) => edit.path))) {
          if (
            path !== undefined && path !== name ||
            redactErrorText(name) !== name || !await authorize(name)
          ) continue;
          const edits = visible.filter((edit) => edit.path === name);
          const before = edits[0].before;
          const after = edits.at(-1)!.after;
          const change: FileChange = !before && after ? "added" : before && !after ? "deleted" : "modified";
          const projected = options.hidden?.some(row => row.path === name);
          const cached = path === undefined && !projected &&
            state.summaries?.find((row) => row.path === name);
          if (cached) {
            files.push({ ...cached, change });
            continue;
          }
          const counts: Counts = { added: 0, removed: 0 };
          let modified = false;
          for (const group of groups(edits)) {
            const before = group[0].before, after = group.at(-1)!.after;
            if (sameFileVersion(before, after)) continue;
            modified = true;
            const part = await compare(
              git,
              name,
              before,
              after,
              path !== undefined,
            );
            if (path !== undefined) diffs.push(part.diff);
            else {
              counts.added = counts.added === null || part.added === null
                ? null
                : counts.added + part.added;
              counts.removed = counts.removed === null || part.removed === null
                ? null
                : counts.removed + part.removed;
            }
          }
          if (modified && path === undefined) {
            const summary = { path: name, ...counts };
            files.push({ ...summary, change });
            if (!projected) {
              (state.summaries ??= []).push(summary);
              changed = true;
            }
          }
        }
        const commits: Commit[] = [];
        for (const { hash, subject, paths } of state.commits) {
          if ((await Promise.all(paths.map(authorize))).every(Boolean)) {
            commits.push({ hash, subject });
          }
        }
        await verify();
        if (changed) await storage.set(key, JSON.stringify(state));
        if (path !== undefined) {
          if (!diffs.length) {
            throw Error("The selected file change is unavailable.");
          }
          return { path, diff: diffs.join("\n") };
        }
        return { files, commits };
      });
    },
  };
}
