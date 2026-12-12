/** Bind a Code transcript cursor to verified, session-owned file versions. */
import type { StorageProvider } from "../core/storage/provider.ts";
import { readFileVersion, sameFileVersion } from "./project_file_versions.ts";
import {
  restoreSnapshotChanges,
  type SnapshotChange,
} from "./project_snapshots.ts";
import { ProjectTranscriptError } from "./project_transcripts.ts";

export interface RewindCheckpoint {
  readonly id: string;
  readonly unavailable?: true;
  readonly turnId: string;
  readonly anchorMessageId: string;
  readonly changes: readonly SnapshotChange[];
}

export interface HiddenFileEdit {
  readonly turnId: string;
  readonly path: string;
  readonly before: SnapshotChange["before"];
  readonly whole: boolean;
}

interface View {
  enabled: boolean;
  fileCursor: string | null;
  runtime?: string;
  headId?: string;
  hidden?: HiddenFileEdit[];
  omitted?: string[];
}
interface Intent {
  channel: string;
  from: string | null;
  next: View;
  changes: SnapshotChange[];
}
interface Lease {
  channel: string;
  pending?: Intent;
}
const defaultView: View = { enabled: true, fileCursor: null };
export const codeFileRewindKey = (channel: string) =>
  "coding-file-rewind:" + channel;
const leaseKey = (scope: string) => "coding-file-rewind-checkout:" + scope;
export async function codeFileView(
  storage: StorageProvider,
  channel: string,
): Promise<View> {
  const raw = await storage.get(codeFileRewindKey(channel));
  return raw ? JSON.parse(raw) : defaultView;
}
export async function codeFileRewindEnabled(
  storage: StorageProvider,
  channel: string,
) {
  return (await codeFileView(storage, channel)).enabled;
}
export async function fileRewindOwner(
  storage: StorageProvider,
  scope: string,
): Promise<string | undefined> {
  const key = leaseKey(scope);
  const lease = await readLease(storage, key);
  if (!lease?.pending) return lease?.channel;
  return await navigator.locks.request(key, async () =>
    (await reconcileLease(storage, key))?.channel
  );
}
async function readLease(storage: StorageProvider, key: string): Promise<Lease | null> {
  return JSON.parse(await storage.get(key) ?? "null");
}
async function settleLease(storage: StorageProvider, key: string, channel: string, cursor: string | null) {
  if (cursor) await storage.set(key, JSON.stringify({ channel }));
  else await storage.delete(key);
}
// Older stores publish the verified view before settling the checkout lease.
async function reconcileLease(storage: StorageProvider, key: string) {
  const lease = await readLease(storage, key);
  if (!lease?.pending) return lease;
  const { channel, pending } = lease;
  if (await storage.get(codeFileRewindKey(channel)) !== JSON.stringify(pending.next)) return lease;
  await settleLease(storage, key, channel, pending.next.fileCursor);
  return pending.next.fileCursor ? { channel } as Lease : null;
}

async function rolledBack(repository: string, changes: readonly SnapshotChange[]) {
  try {
    for (const { path, before } of changes) {
      if (!sameFileVersion(await readFileVersion(repository, path), before)) return false;
    }
    return true;
  } catch {
    // An unreadable path cannot prove that rollback finished.
    return false;
  }
}
export const fileRewindStatus = ({ enabled, fileCursor }: View) => ({
  enabled,
  fileCursor,
});

function conflict(): never {
  throw new ProjectTranscriptError(
    "The checkout changed. File Rewind preserved the current files.",
  );
}

export function retainedFileCheckpoints(
  checkpoints: readonly RewindCheckpoint[],
  ids: readonly string[],
  through: string | null,
) {
  if (through === null) {
    return checkpoints.filter((row) => ids.includes(row.anchorMessageId));
  }
  const index = ids.indexOf(through);
  if (index < 0) {
    throw new ProjectTranscriptError("The selected Code message changed.");
  }
  const visibleBefore = new Set(ids.slice(0, index));
  return checkpoints.filter((row) => visibleBefore.has(row.anchorMessageId));
}

// Gaps for the same path are unowned edits. A rewind must never cross them.
function compose(checkpoints: readonly RewindCheckpoint[], reverse: boolean) {
  const paths = new Map<string, SnapshotChange>();
  for (const row of reverse ? checkpoints.toReversed() : checkpoints) {
    if (row.unavailable) throw new ProjectTranscriptError("A file snapshot at this message is no longer available.");
    for (const change of reverse ? row.changes.toReversed() : row.changes) {
      const { path } = change;
      const from = reverse ? change.after : change.before,
        to = reverse ? change.before : change.after;
      const prior = paths.get(path);
      if (prior && !sameFileVersion(prior.after, from)) conflict();
      paths.set(path, { path, before: prior ? prior.before : from, after: to });
    }
  }
  return [...paths.values()].filter((change) =>
    !sameFileVersion(change.before, change.after)
  );
}

export function hiddenEdits(
  checkpoints: readonly RewindCheckpoint[],
  count: number,
) {
  const kept = new Set<string>();
  const hidden = new Map<string, HiddenFileEdit>();
  for (const [i, row] of checkpoints.entries()) {
    for (const { path, before } of row.changes) {
      const key = row.turnId + "\0" + path;
      if (i < count) kept.add(key);
      else if (!hidden.has(key)) {
        hidden.set(key, {
          turnId: row.turnId,
          path,
          before,
          whole: !kept.has(key),
        });
      }
    }
  }
  return [...hidden.values()];
}

interface MoveOptions {
  channel: string;
  scope: string;
  runtime: string;
  repository: string;
  ids: readonly string[];
  headId: string;
  cursor: string | null;
  messageId: string;
  enabled?: boolean;
  checkpoints: () => Promise<readonly RewindCheckpoint[]>;
  authorize: (path: string) => Promise<boolean>;
  verify: () => Promise<void>;
  checked: () => void;
}

/** A persisted intent can finish after interruption without applying a second inverse. */
export async function moveCodeFileCursor(
  storage: StorageProvider,
  options: MoveOptions,
) {
  const {
    channel,
    scope,
    runtime,
    repository,
    ids,
    headId,
    cursor,
    messageId,
    checked,
    verify,
    authorize,
  } = options;
  if (ids.at(-1) !== headId || !ids.includes(messageId)) {
    throw new ProjectTranscriptError("The Code conversation changed.");
  }
  const key = leaseKey(scope);
  return await navigator.locks.request(key, async () => {
    const lease = await reconcileLease(storage, key);
    if (lease && lease.channel !== channel) {
      throw new ProjectTranscriptError(
        "Another Code conversation is viewing earlier files.",
      );
    }
    const viewKey = codeFileRewindKey(channel);
    const rawView = await storage.get(viewKey);
    const prior: View = rawView ? JSON.parse(rawView) : defaultView;
    const enabled = options.enabled ?? prior.enabled;
    const target = enabled && messageId !== headId ? messageId : null;
    if (
      prior.fileCursor && (prior.runtime !== runtime || prior.headId !== headId)
    ) {
      throw new ProjectTranscriptError(
        "The rewound Code conversation changed.",
      );
    }
    if (cursor !== prior.fileCursor && !lease?.pending) {
      throw new ProjectTranscriptError("The File Rewind position changed.");
    }
    const prepare = async (): Promise<Intent> => {
      const next: View = {
        enabled,
        fileCursor: target,
        ...(prior.omitted && { omitted: prior.omitted }),
      };
      let changes: SnapshotChange[] = [];
      if (target !== prior.fileCursor) {
        const checkpoints = await options.checkpoints();
        const all = retainedFileCheckpoints(checkpoints, ids, null);
        const from = retainedFileCheckpoints(all, ids, prior.fileCursor).length;
        const to = retainedFileCheckpoints(all, ids, target).length;
        changes = compose(
          all.slice(Math.min(from, to), Math.max(from, to)),
          from > to,
        );
        if (target) {
          Object.assign(next, {
            headId,
            runtime,
            hidden: hiddenEdits(all, to),
          });
        }
      } else if (target) {
        Object.assign(next, { headId, runtime, hidden: prior.hidden });
      }
      return { channel, from: cursor, next, changes };
    };
    const intent = lease?.pending ?? await prepare();
    if (
      intent.next.fileCursor !== target || intent.from !== cursor ||
      intent.next.enabled !== enabled
    ) {
      throw new ProjectTranscriptError(
        "Finish the pending File Rewind operation first.",
      );
    }
    for (const change of intent.changes) {
      checked();
      if (!await authorize(change.path)) {
        throw new ProjectTranscriptError(
          "A file is unavailable under this Code session's policy.",
        );
      }
      const current = await readFileVersion(repository, change.path);
      if (
        !sameFileVersion(current, change.before) &&
        !(lease?.pending && sameFileVersion(current, change.after))
      ) conflict();
    }
    await verify();
    const pending = JSON.stringify({ channel, pending: intent });
    if (!lease?.pending) {
      await storage.set(key, pending);
    }
    try {
      const restored = await restoreSnapshotChanges(
        repository,
        intent.changes,
        "redo",
        true,
        checked,
        true,
      );
      if (!restored.applied) conflict();
    } catch (error) {
      if (await rolledBack(repository, intent.changes)) {
        await settleLease(storage, key, channel, prior.fileCursor);
      }
      throw error;
    }
    await verify();
    const nextView = JSON.stringify(intent.next);
    if (storage.compareAndSetBatch) {
      const committed = await storage.compareAndSetBatch([
        { key: viewKey, expected: rawView, value: nextView },
        { key, expected: pending, value: target ? JSON.stringify({ channel }) : null },
      ]);
      if (!committed) throw new ProjectTranscriptError("The File Rewind position changed.");
    } else {
      await storage.set(viewKey, nextView);
      await settleLease(storage, key, channel, target);
    }
    return { ...fileRewindStatus(intent.next), headId };
  });
}

export async function purgeCodeFileView(
  storage: StorageProvider,
  channel: string,
) {
  await storage.delete(codeFileRewindKey(channel));
  const scope = channel.slice(0, channel.lastIndexOf(":") + 1);
  if (await fileRewindOwner(storage, scope) === channel) {
    await storage.delete(leaseKey(scope));
  }
}

export async function releaseForkedFileView(
  storage: StorageProvider,
  channel: string,
  scope: string,
) {
  if (await fileRewindOwner(storage, scope) === channel) {
    await storage.delete(leaseKey(scope));
  }
}
