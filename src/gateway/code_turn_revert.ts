/** Reversible Code transcript and file transitions, fenced per classified checkout. @module */

import { createHash } from "node:crypto";
import {
  type ConversationRecord,
  type MessageStore,
  serialiseConvRecord,
} from "../core/conversation/mod.ts";
import {
  stageConversationPrefix,
  stageConversationRecords,
} from "../core/conversation/branch.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { visibleChatHistoryMessage } from "./chat_history.ts";
import { savedUserPromptIndex } from "../core/conversation/history_visibility.ts";
import { isRetiredCodeContext, publishedProjectSession } from "./project_transcripts.ts";
import { projectDiffPreview } from "./project_diff_preview.ts";
import { readFileVersion, sameFileVersion } from "./project_file_versions.ts";
import {
  readProjectSnapshotChanges,
  restoreSnapshotChanges,
  type SnapshotChange,
} from "./project_snapshots.ts";

interface Head {
  readonly count: number;
  readonly digest: string;
}

interface Turn {
  readonly runtime: string;
  readonly before: Head;
  readonly after: Head;
  readonly snapshot?: string;
}

interface Reverted {
  readonly original: string;
  readonly prefix: string;
  readonly fullHead: Head;
  readonly prefixHead: Head;
  readonly changes: readonly SnapshotChange[];
  readonly messageCount: number;
}

interface Transition {
  readonly channel: string;
  readonly from: string;
  readonly to: string;
  readonly direction: "undo" | "redo";
  readonly reverted: Reverted;
  readonly stagedCommit?: boolean;
}

interface Review {
  readonly channel: string;
  readonly runtime: string;
  readonly head: Head;
  readonly boundary: string;
  readonly count: number;
  readonly files: boolean;
  readonly changes: readonly SnapshotChange[];
}

interface ReviewState {
  readonly current?: Review;
  readonly pending?: {
    readonly changeId?: string;
    readonly review: Review;
    readonly next?: Review;
    readonly changes: readonly SnapshotChange[];
  };
}

interface Scope {
  readonly channelPrefix: string;
  readonly classification: ClassificationLevel;
  readonly repository: string;
  readonly snapshotDirectory: string;
  readonly checked: () => void;
  readonly reauthorize: () => Promise<void>;
  readonly recordFileChanges?: (
    channel: string, runtime: string, id: string, changes: readonly SnapshotChange[],
  ) => Promise<void>;
  readonly invalidateCellCheckpoint?: (channel: string) => Promise<void>;
}

const maxRecords = 2048;
const maxTranscriptBytes = 8 * 1024 * 1024;
const encoder = new TextEncoder();

/** Sanitized diagnostics for authenticated Code turn operations. */
export class CodeTurnRevertError extends Error {}

export class CodeTurnTransitionConflict extends CodeTurnRevertError {}

export function codeTranscriptCheckpoint(records: readonly ConversationRecord[]): Head | undefined {
  if (records.length > maxRecords) return;
  let bytes = 0;
  const hash = createHash("sha256");
  for (const row of records) {
    const encoded = serialiseConvRecord(row);
    const size = encoder.encode(encoded).length;
    bytes += size;
    if (bytes > maxTranscriptBytes) return;
    hash.update(String(size)).update(":").update(encoded);
  }
  return { count: records.length, digest: hash.digest("hex") };
}

function sameHead(expected: Head, actual: Head | undefined): boolean {
  return actual?.count === expected.count && actual.digest === expected.digest;
}

function revisionId(raw: string): string {
  const id = JSON.parse(raw).id;
  if (
    typeof id !== "string" ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
  ) {
    throw new CodeTurnRevertError(
      "The coding conversation revision is invalid.",
    );
  }
  return id;
}

function key(
  kind: "head" | "reverted" | "transition" | "retired" | "review" | "history",
  scope: string,
) {
  return `coding-revert-${kind}:${scope}`;
}

export function createCodeTurnReverts(
  storage: StorageProvider,
  messages: MessageStore,
) {
  async function readTransition(scope: string) {
    const raw = await storage.get(key("transition", scope));
    if (!raw) return;
    const state = JSON.parse(raw) as Transition | { abandoned: string };
    if ("abandoned" in state) return;
    return { raw, transition: state };
  }

  async function load<T>(
    kind: "head" | "reverted" | "transition" | "retired" | "review" | "history",
    scope: string,
  ) {
    const raw = await storage.get(key(kind, scope));
    return raw ? JSON.parse(raw) as T : undefined;
  }

  async function loadRows(
    runtime: string,
    classification: ClassificationLevel,
  ) {
    const rows = await messages.loadSession(runtime);
    if (rows.some((row) => !canFlowTo(row.classification, classification))) {
      throw new CodeTurnRevertError(
        "The conversation exceeds this workspace classification.",
      );
    }
    return rows;
  }

  async function recover(scope: Scope) {
    const transitionKey = key("transition", scope.channelPrefix);
    const pending = await readTransition(scope.channelPrefix);
    if (!pending) return;
    const { transition } = pending;
    if (
      !storage.compareAndSet ||
      !transition.channel.startsWith(scope.channelPrefix)
    ) {
      throw new CodeTurnRevertError(
        "The Code turn transition cannot be recovered.",
      );
    }
    const { channel, from, to, direction, reverted } = transition;
    const pointer = "session-id:" + channel;
    let seen = await publishedProjectSession(storage, pointer);
    if (seen !== from && seen !== to) {
      throw new CodeTurnTransitionConflict(
        "The Code conversation changed during recovery.",
      );
    }
    const original = await observeHead(reverted.original, scope.classification);
    const prefix = await observeHead(reverted.prefix, scope.classification);
    if (
      !sameHead(reverted.fullHead, original) ||
      !sameHead(reverted.prefixHead, prefix)
    ) {
      throw new CodeTurnTransitionConflict(
        "The Code conversation retained for recovery has changed.",
      );
    }
    await scope.reauthorize();
    const result = await restoreSnapshotChanges(
      scope.repository,
      reverted.changes,
      direction,
      true,
      scope.checked,
      true,
    );
    if (!result.applied) {
      throw new CodeTurnTransitionConflict(
        "A checkout file changed during the Code turn transition.",
      );
    }
    await scope.reauthorize();
    if (reverted.changes.length) {
      const changes = direction === "undo"
        ? reverted.changes.map(({ path, before, after }) => ({ path, before: after, after: before }))
        : reverted.changes;
      await scope.recordFileChanges?.(channel, reverted.original, direction + ":" + reverted.prefix, changes);
    }
    if (seen === from) await scope.invalidateCellCheckpoint?.(channel);
    if (seen === from && !await storage.compareAndSet(pointer, seen, to)) {
      seen = await publishedProjectSession(storage, pointer);
      if (seen !== to) {
        throw new CodeTurnTransitionConflict(
          "The Code conversation changed during recovery.",
        );
      }
    }
    const retired = new Set(await load<string[]>("retired", channel) ?? []);
    const previous = await load<Reverted>("reverted", channel);
    if (previous) {
      retired.add(previous.original);
      retired.add(previous.prefix);
    }
    if (direction === "redo") retired.add(reverted.prefix);
    if (retired.size) {
      await storage.set(key("retired", channel), JSON.stringify([...retired]));
    }
    if (transition.stagedCommit) {
      retired.add(reverted.original);
      await storage.set(key("retired", channel), JSON.stringify([...retired]));
      await storage.delete(key("head", channel));
      await storage.delete(key("review", scope.channelPrefix));
    }
    if (direction === "undo" && !transition.stagedCommit) {
      await storage.set(key("reverted", channel), JSON.stringify(reverted));
    } else {
      await storage.delete(key("reverted", channel));
    }
    await storage.delete(transitionKey);
    return result;
  }

  async function observeHead(
    runtime: string,
    classification: ClassificationLevel,
  ) {
    try {
      return codeTranscriptCheckpoint(await loadRows(runtime, classification));
    } catch (error) {
      if (!(error instanceof CodeTurnRevertError)) throw error;
      return undefined;
    }
  }

  async function observeConflict(
    scope: Scope,
    raw: string,
    transition: Transition,
  ) {
    const { channel, from, to, direction, reverted } = transition;
    if (!channel.startsWith(scope.channelPrefix)) {
      throw new CodeTurnRevertError("The Code turn transition is unavailable.");
    }
    const current = await publishedProjectSession(
      storage,
      "session-id:" + channel,
    );
    const pointer = current === from
      ? "source"
      : current === to
      ? "target"
      : current === null
      ? "missing"
      : "changed";
    const original = await observeHead(reverted.original, scope.classification);
    const prefix = await observeHead(reverted.prefix, scope.classification);
    const checkoutAvailable = await Deno.realPath(scope.repository)
      .catch(() => undefined) === scope.repository;
    const fingerprint = createHash("sha256")
      .update(raw).update(
        JSON.stringify({ current, original, prefix, checkoutAvailable }),
      );
    let conflicted = !checkoutAvailable ||
      (pointer === "changed" || pointer === "missing") ||
      !sameHead(reverted.fullHead, original) ||
      !sameHead(reverted.prefixHead, prefix);
    const files = [];
    for (const { path, before, after } of reverted.changes) {
      scope.checked();
      const version = checkoutAvailable
        ? await readFileVersion(scope.repository, path).catch(() => undefined)
        : undefined;
      const source = direction === "undo" ? after : before;
      const target = direction === "undo" ? before : after;
      const state = version === undefined
        ? "unavailable"
        : sameFileVersion(version, target)
        ? "target"
        : sameFileVersion(version, source)
        ? "source"
        : "changed";
      conflicted ||= state === "changed" || state === "unavailable";
      fingerprint.update(JSON.stringify({ path, state, version }));
      files.push({ path, state });
    }
    await scope.reauthorize();
    if (!conflicted) {
      throw new CodeTurnRevertError(
        "The pending Code turn transition can still recover without abandoning it.",
      );
    }
    return {
      token: fingerprint.digest("hex"),
      session: channel.slice(scope.channelPrefix.length),
      pointer,
      files,
      message:
        "The transition stopped before it could finish. Some files may already reflect the requested change. Clearing it retains the current files and conversation and archives the original intent.",
    };
  }

  async function verifyReview(scope: Scope, review: Review) {
    const current = await publishedProjectSession(
      storage,
      "session-id:" + review.channel,
    );
    if (
      !review.channel.startsWith(scope.channelPrefix) || !current ||
      revisionId(current) !== review.runtime
    ) throw new CodeTurnRevertError("The staged conversation changed.");
    const rows = await loadRows(review.runtime, scope.classification);
    if (!sameHead(review.head, codeTranscriptCheckpoint(rows))) {
      throw new CodeTurnRevertError("The staged conversation changed.");
    }
    return { current, rows };
  }

  async function finishReview(scope: Scope, state: ReviewState) {
    if (!state.pending) return state.current;
    const { review, next, changes } = state.pending;
    await verifyReview(scope, review);
    await scope.reauthorize();
    const result = await restoreSnapshotChanges(
      scope.repository,
      changes,
      "redo",
      true,
      scope.checked,
      true,
    );
    if (!result.applied) {
      throw new CodeTurnTransitionConflict(
        "A checkout file changed during the staged Code revert.",
      );
    }
    await scope.reauthorize();
    if (changes.length) {
      // The durable intent ID makes a retry after the file writes idempotent.
      const id = state.pending.changeId ?? createHash("sha256").update(JSON.stringify(state.pending)).digest("hex");
      await scope.recordFileChanges?.(review.channel, review.runtime, id, changes);
    }
    const reviewKey = key("review", scope.channelPrefix);
    const completed = JSON.stringify({ current: next });
    if (
      !await storage.compareAndSet?.(
        reviewKey,
        JSON.stringify(state),
        completed,
      ) &&
      await storage.get(reviewKey) !== completed
    ) {
      throw new CodeTurnTransitionConflict("The staged Code revert changed.");
    }
    return next;
  }

  async function planFiles(
    scope: Scope,
    channel: string,
    rows: readonly ConversationRecord[],
    count: number,
    revision: Head,
  ) {
    const changes = new Map<string, SnapshotChange>();
    let tip = revision;
    for (let traversed = 0; tip.count > count; traversed++) {
      if (traversed >= 100) throw missingCoverage();
      const turn = await load<Turn>("history", channel + ":" + tip.digest) ??
        await load<Turn>("head", channel);
      if (
        !turn || !sameHead(turn.after, tip) ||
        turn.before.count >= tip.count ||
        !sameHead(turn.before, codeTranscriptCheckpoint(rows.slice(0, turn.before.count)))
      ) throw missingCoverage();
      const entries = turn.snapshot
        ? await readProjectSnapshotChanges(
          scope.snapshotDirectory,
          turn.snapshot,
        )
          .catch(() => {
            throw missingCoverage();
          })
        : [];
      if (turn.before.count < count) {
        if (!rows.slice(count, tip.count).some(visibleChatHistoryMessage)) {
          break;
        }
        if (
          entries.length &&
          rows.slice(turn.before.count, count).filter(visibleChatHistoryMessage)
            .some(({ role }) => role !== "user")
        ) throw missingCoverage();
      }
      for (const entry of entries) {
        const later = changes.get(entry.path);
        if (later && !sameFileVersion(later.before, entry.after)) {
          throw new CodeTurnRevertError(
            "Checkout edits between the selected turns prevent a file revert.",
          );
        }
        changes.set(entry.path, {
          ...entry,
          after: later ? later.after : entry.after,
        });
      }
      tip = turn.before;
    }
    return [...changes.values()].filter(({ before, after }) =>
      !sameFileVersion(before, after)
    );
  }

  function missingCoverage() {
    return new CodeTurnRevertError(
      "File history is unavailable at this message. Stage the conversation without files.",
    );
  }

  function publicReview(review: Review) {
    return {
      session: review.channel.slice(review.channel.lastIndexOf(":") + 1),
      messageId: review.boundary,
      files: review.files,
      paths: review.changes.map(({ path }) => path),
      preview: projectDiffPreview(
        review.changes.map(({ path, before, after }) => ({
          path,
          from: after,
          to: before,
        })),
      ),
    };
  }

  async function moveReview(
    scope: Scope,
    previous: Review | undefined,
    next: Review | undefined,
  ) {
    const review = next ?? previous;
    if (!review) return;
    const prior = new Map(
      previous?.changes.map((change) => [change.path, change]),
    );
    const target = new Map(
      next?.changes.map((change) => [change.path, change]),
    );
    const changes: SnapshotChange[] = [];
    const reviewKey = key("review", scope.channelPrefix);
    const expected = await storage.get(reviewKey);
    if (expected) {
      const active = JSON.parse(expected) as ReviewState;
      if (
        active.pending ||
        JSON.stringify(active.current) !== JSON.stringify(previous)
      ) {
        throw new CodeTurnTransitionConflict("The staged Code revert changed.");
      }
    } else if (previous) {
      throw new CodeTurnTransitionConflict("The staged Code revert changed.");
    }
    await scope.reauthorize();
    for (const path of new Set([...prior.keys(), ...target.keys()])) {
      scope.checked();
      const old = prior.get(path);
      const proposed = target.get(path);
      const from = old ? old.before : proposed!.after;
      const to = proposed ? proposed.before : old!.after;
      if (
        old && proposed && !sameFileVersion(old.after, proposed.after) ||
        !sameFileVersion(await readFileVersion(scope.repository, path), from)
      ) {
        throw new CodeTurnRevertError(
          "A checkout file changed. Review the staged revert before continuing.",
        );
      }
      if (!sameFileVersion(from, to)) {
        changes.push({ path, before: from, after: to });
      }
    }
    await scope.reauthorize();
    const state: ReviewState = {
      current: previous,
      pending: { changeId: crypto.randomUUID(), review, next, changes },
    };
    await storage.set(
      key("review", scope.channelPrefix),
      JSON.stringify(state),
    );
    await finishReview(scope, state);
  }

  return {
    async beforeTurn(
      channel: string,
      runtime: string,
      classification: ClassificationLevel,
      savedUserMessageId?: string,
      savedToolPair = false,
      savedUserMessageHeadId?: string,
    ) {
      if (!storage.compareAndSet) return;
      await storage.delete(key("head", channel));
      const rows = await messages.loadSession(runtime);
      if (!rows.every((row) => canFlowTo(row.classification, classification))) {
        return;
      }
      if (savedUserMessageId) {
        const ownerIndex = savedToolPair ? rows.length - 3 :
          savedUserPromptIndex(rows, savedUserMessageId, savedUserMessageHeadId);
        const saved = rows[ownerIndex];
        if (saved?.role !== "user" || saved.message_id !== savedUserMessageId ||
          savedToolPair && (!rows[ownerIndex + 1]?.tool_calls?.length ||
            rows[ownerIndex + 2]?.role !== "tool_call")) return;
        return codeTranscriptCheckpoint(rows.slice(0, ownerIndex));
      }
      return codeTranscriptCheckpoint(rows);
    },

    async afterTurn(
      channel: string,
      runtime: string,
      classification: ClassificationLevel,
      before: Head,
      snapshot?: string,
    ) {
      const rows = await loadRows(runtime, classification);
      const after = codeTranscriptCheckpoint(rows);
      const appended = rows.slice(before.count);
      if (
        !after || !sameHead(before, codeTranscriptCheckpoint(rows.slice(0, before.count))) ||
        !appended.some(({ role }) => role === "user")
      ) return;
      const turn: Turn = { runtime, before, after, snapshot };
      const encoded = JSON.stringify(turn);
      await storage.set(key("history", channel + ":" + after.digest), encoded);
      await storage.set(key("head", channel), encoded);
    },

    async sessionResultSnapshots(channel: string, runtime: string, rows: readonly ConversationRecord[]) {
      const snapshots = [];
      for (const entry of await storage.list(key("history", channel + ":"))) {
        const raw = await storage.get(entry);
        const turn: Turn | null = raw ? JSON.parse(raw) : null;
        if (!turn || turn.runtime !== runtime || !turn.snapshot ||
          !sameHead(turn.after, codeTranscriptCheckpoint(rows.slice(0, turn.after.count)))) continue;
        const at = Date.parse(rows[turn.before.count]?.timestamp);
        const anchor = rows.slice(turn.before.count, turn.after.count).find(visibleChatHistoryMessage);
        if (Number.isFinite(at) && anchor) snapshots.push({ id: turn.snapshot, at, anchorMessageId: anchor.message_id });
      }
      return snapshots.sort((a, b) => a.at - b.at);
    },

    async discardEditedHistory(channel: string, deleted = false) {
      const pointer = await publishedProjectSession(
        storage,
        "session-id:" + channel,
      );
      const current = pointer ? revisionId(pointer) : undefined;
      const revisions = new Set(await load<string[]>("retired", channel) ?? []);
      const latest = await load<Reverted>("reverted", channel);
      if (latest) {
        revisions.add(latest.original);
        revisions.add(latest.prefix);
      }
      const checkout = channel.slice(0, channel.lastIndexOf(":") + 1);
      const archives = await storage.list(
        "coding-revert-abandoned:" + checkout,
      );
      const matching: string[] = [];
      for (const archive of archives) {
        const raw = await storage.get(archive);
        const transition = raw &&
          (JSON.parse(raw) as { transition: Transition }).transition;
        if (!transition || transition.channel !== channel) continue;
        revisions.add(transition.reverted.original);
        revisions.add(transition.reverted.prefix);
        matching.push(archive);
      }
      if (current) revisions.delete(current);
      if (revisions.size && !messages.deleteSession) {
        throw new CodeTurnRevertError(
          "Code conversation revision cleanup is unavailable.",
        );
      }
      for (const revision of revisions) {
        if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(revision)) {
          throw new CodeTurnRevertError(
            "The coding conversation revision is invalid.",
          );
        }
        if (!await isRetiredCodeContext(storage, revision)) {
          await messages.deleteSession?.(revision);
        }
      }
      await storage.delete(key("head", channel));
      for (const entry of await storage.list(key("history", channel + ":"))) {
        await storage.delete(entry);
      }
      await storage.delete(key("reverted", channel));
      await storage.delete(key("retired", channel));
      if (deleted) {
        for (const archive of matching) await storage.delete(archive);
      }
    },

    async hasReview(channelPrefix: string) {
      const state = await load<ReviewState>("review", channelPrefix);
      return !!(state?.current || state?.pending);
    },

    async review(scope: Scope, session?: string) {
      const state = await load<ReviewState>("review", scope.channelPrefix);
      const review = state?.pending?.review ?? state?.current;
      if (
        !review || session && review.channel !== scope.channelPrefix + session
      ) return;
      const committed = await readTransition(scope.channelPrefix);
      if (
        committed?.transition.stagedCommit &&
        committed.transition.channel === review.channel
      ) {
        const pointer = await publishedProjectSession(
          storage,
          "session-id:" + review.channel,
        );
        if (pointer === committed.transition.to) return;
      }
      await verifyReview(scope, review);
      if (state?.pending) {
        return { ...publicReview(review), pending: true };
      }
      return publicReview(review);
    },

    async stage(
      scope: Scope,
      session: string,
      messageId: unknown,
      files: boolean,
      requestedHead?: unknown,
    ) {
      const channel = scope.channelPrefix + session;
      const current = await publishedProjectSession(
        storage,
        "session-id:" + channel,
      );
      if (!current || JSON.parse(current).archived === true) {
        throw new CodeTurnRevertError(
          "Open a current Code conversation before staging a revert.",
        );
      }
      const runtime = revisionId(current);
      const rows = await loadRows(runtime, scope.classification);
      const index = rows.findIndex((row) => row.message_id === messageId);
      const revision = codeTranscriptCheckpoint(rows);
      if (
        requestedHead !== undefined &&
        rows.findLast(visibleChatHistoryMessage)?.message_id !== requestedHead
      ) {
        throw new CodeTurnRevertError(
          "Code history changed. Select the message again.",
        );
      }
      if (
        index < 0 || !revision || !visibleChatHistoryMessage(rows[index]) ||
        rows[index].toolProgress || rows[index].reviewRedirected ||
        !rows.slice(index + 1).some(visibleChatHistoryMessage)
      ) throw new CodeTurnRevertError("Select a historical message.");
      const state = await load<ReviewState>("review", scope.channelPrefix);
      const existing = state?.pending?.review ?? state?.current;
      if (existing && existing.channel !== channel) {
        throw new CodeTurnRevertError(
          "Resolve the staged revert in its Code conversation.",
        );
      }
      const count = index + 1;
      const changes = files
        ? await planFiles(scope, channel, rows, count, revision)
        : [];
      const previous = state && await finishReview(scope, state);
      const review = {
        channel,
        runtime,
        head: revision,
        boundary: rows[index].message_id,
        count,
        files,
        changes,
      };
      await moveReview(scope, previous, review);
      return publicReview(review);
    },

    async clear(scope: Scope, session: string) {
      const reviewKey = key("review", scope.channelPrefix);
      const raw = await storage.get(reviewKey);
      const state = raw && JSON.parse(raw) as ReviewState;
      if (!state) return;
      const existing = state.pending?.review ?? state.current;
      if (!existing || existing.channel !== scope.channelPrefix + session) {
        return;
      }

      // Restore only versions that are still attributable to the review.
      // Files touched by an outside writer remain exactly as observed.
      await verifyReview(scope, existing);
      const prior = new Map(
        state.current?.changes.map((change) => [change.path, change]),
      );
      const pending = new Map(
        state.pending?.next?.changes.map((change) => [change.path, change]),
      );
      const rollback = new Map(
        state.pending && !state.pending.next
          ? state.pending.changes.map((change) => [change.path, change])
          : [],
      );
      const changes: SnapshotChange[] = [];
      const retained: string[] = [];
      await scope.reauthorize();
      for (
        const path of new Set([
          ...prior.keys(),
          ...pending.keys(),
          ...rollback.keys(),
        ])
      ) {
        scope.checked();
        const before = prior.get(path);
        const after = pending.get(path);
        const interrupted = rollback.get(path);
        const original = (before ?? after ?? interrupted)!.after;
        const actual = await readFileVersion(scope.repository, path).catch(() =>
          undefined
        );
        if (actual === undefined) {
          retained.push(path);
        } else if (!sameFileVersion(actual, original)) {
          if (
            (before && sameFileVersion(actual, before.before)) ||
            (after && sameFileVersion(actual, after.before)) ||
            (interrupted && sameFileVersion(actual, interrupted.before))
          ) {
            changes.push({ path, before: actual, after: original });
          } else {
            retained.push(path);
          }
        }
      }
      await scope.reauthorize();
      const clearing: ReviewState = {
        current: state.current,
        pending: { changeId: crypto.randomUUID(), review: existing, changes },
      };
      if (
        !await storage.compareAndSet?.(reviewKey, raw, JSON.stringify(clearing))
      ) {
        throw new CodeTurnTransitionConflict("The staged Code revert changed.");
      }
      await finishReview(scope, clearing);
      return retained;
    },

    async commit(scope: Scope, session: string) {
      const state = await load<ReviewState>("review", scope.channelPrefix);
      const existing = state?.pending?.review ?? state?.current;
      if (!existing || existing.channel !== scope.channelPrefix + session) {
        return;
      }
      const review = state && await finishReview(scope, state);
      if (!review || !storage.compareAndSet) return;
      const { current, rows } = await verifyReview(scope, review);
      for (const { path, before } of review.changes) {
        scope.checked();
        if (
          !sameFileVersion(
            await readFileVersion(scope.repository, path),
            before,
          )
        ) {
          throw new CodeTurnTransitionConflict(
            "A checkout file changed after the revert was staged.",
          );
        }
      }
      const prefix = rows.slice(0, review.count);
      const prefixId = crypto.randomUUID();
      await stageConversationRecords(
        prefix.map(({ managedTranscriptIdentity: _authorization, ...record }) =>
          record
        ),
        prefixId,
        async (key, value) => {
          scope.checked();
          await storage.set(key, value);
        },
      );
      const prefixHead = codeTranscriptCheckpoint(await loadRows(prefixId, scope.classification));
      if (!prefixHead || prefixHead.count !== prefix.length) {
        throw new CodeTurnRevertError(
          "The staged conversation could not be committed.",
        );
      }
      await scope.reauthorize();
      const transitionKey = key("transition", scope.channelPrefix);
      const previous = await storage.get(transitionKey);
      const transition: Transition = {
        channel: review.channel,
        from: current,
        to: JSON.stringify({ ...JSON.parse(current), id: prefixId }),
        direction: "undo",
        stagedCommit: true,
        reverted: {
          original: review.runtime,
          prefix: prefixId,
          fullHead: review.head,
          prefixHead,
          changes: [],
          messageCount:
            rows.slice(review.count).filter(visibleChatHistoryMessage).length,
        },
      };
      if (
        (previous !== null && !("abandoned" in JSON.parse(previous))) ||
        !await storage.compareAndSet(
          transitionKey,
          previous,
          JSON.stringify(transition),
        )
      ) {
        throw new CodeTurnRevertError(
          "Another Code turn transition needs recovery.",
        );
      }
      await recover(scope);
      return true;
    },

    async pending(channelPrefix: string) {
      return await readTransition(channelPrefix) !== undefined;
    },

    recover,

    async abandon(scope: Scope, apply: boolean, token: unknown) {
      const pending = await readTransition(scope.channelPrefix);
      if (!pending || !storage.compareAndSet) {
        throw new CodeTurnRevertError(
          "No conflicted Code turn transition is available.",
        );
      }
      const { raw, transition } = pending;
      const preview = await observeConflict(scope, raw, transition);
      if (!apply) return { ...preview, applied: false };
      if (token !== preview.token) {
        throw new CodeTurnRevertError(
          "The Code turn transition changed. Preview clearing it again.",
        );
      }
      const archiveId = preview.token;
      const archiveKey = "coding-revert-abandoned:" + scope.channelPrefix +
        archiveId;
      const archive = JSON.stringify({ transition, observation: preview });
      if (
        !await storage.compareAndSet(archiveKey, null, archive) &&
        await storage.get(archiveKey) !== archive
      ) {
        throw new CodeTurnRevertError(
          "The original Code turn transition could not be archived.",
        );
      }
      if ((await observeConflict(scope, raw, transition)).token !== token) {
        throw new CodeTurnRevertError(
          "The Code turn transition changed. Preview clearing it again.",
        );
      }
      if (
        !await storage.compareAndSet(
          key("transition", scope.channelPrefix),
          raw,
          JSON.stringify({ abandoned: archiveId }),
        )
      ) {
        throw new CodeTurnRevertError(
          "The Code turn transition changed. Preview clearing it again.",
        );
      }
      return {
        ...preview,
        applied: true,
        archiveId,
        message:
          "Cleared the conflicted transition and archived its intent. Current files and the conversation were retained.",
      };
    },

    async execute(
      scope: Scope,
      session: string,
      direction: "undo" | "redo",
      apply: boolean,
      previousToken: unknown,
    ) {
      if (!storage.compareAndSet) {
        throw new CodeTurnRevertError(
          "Atomic Code turn storage is unavailable.",
        );
      }
      const channel = scope.channelPrefix + session;
      const pointer = "session-id:" + channel;
      const current = await publishedProjectSession(storage, pointer);
      if (!current) {
        throw new CodeTurnRevertError("The coding session was not found.");
      }
      const runtime = revisionId(current);
      const rows = await loadRows(runtime, scope.classification);
      const currentHead = codeTranscriptCheckpoint(rows);
      const prior = await load<Reverted>("reverted", channel);
      const turn = await load<Turn>("head", channel);

      let reverted: Reverted | undefined;
      let prefix: readonly ConversationRecord[] | undefined;
      let changes: readonly SnapshotChange[];
      let messageCount: number;
      if (direction === "redo") {
        reverted = prior;
        if (
          !reverted || reverted.prefix !== runtime ||
          !sameHead(reverted.prefixHead, currentHead) ||
          !sameHead(
            reverted.fullHead,
            codeTranscriptCheckpoint(await loadRows(reverted.original, scope.classification)),
          )
        ) {
          throw new CodeTurnRevertError(
            "The previous Code turn can no longer be restored.",
          );
        }
        changes = reverted.changes;
        messageCount = reverted.messageCount;
      } else {
        if (
          !turn || turn.runtime !== runtime ||
          !sameHead(turn.after, currentHead)
        ) {
          throw new CodeTurnRevertError(
            "No unchanged tracked Code turn is available to revert.",
          );
        }
        prefix = rows.slice(0, turn.before.count);
        if (!sameHead(turn.before, codeTranscriptCheckpoint(prefix))) {
          throw new CodeTurnRevertError(
            "The pre-turn conversation is no longer available.",
          );
        }
        changes = turn.snapshot
          ? await readProjectSnapshotChanges(
            scope.snapshotDirectory,
            turn.snapshot,
          )
          : [];
        messageCount = rows.slice(turn.before.count).filter(({ role }) =>
          role === "user" || role === "assistant"
        ).length;
      }

      const preview = await restoreSnapshotChanges(
        scope.repository,
        changes,
        direction,
        false,
        scope.checked,
      );
      await scope.reauthorize();
      const token = createHash("sha256").update(JSON.stringify({
        channel,
        current,
        direction,
        currentHead,
        changes,
        files: preview.files,
      })).digest("hex");
      if (!apply || ("conflicted" in preview && preview.conflicted?.length)) {
        return { ...preview, token, messageCount, session };
      }
      if (token !== previousToken) {
        throw new CodeTurnRevertError("Preview the Code turn change again.");
      }

      if (!reverted) {
        if (!prefix || !currentHead) {
          throw new CodeTurnRevertError(
            "The pre-turn conversation is unavailable.",
          );
        }
        const prefixId = crypto.randomUUID();
        await stageConversationPrefix(prefix, prefixId, async (key, value) => {
          scope.checked();
          await storage.set(key, value);
        });
        const prefixHead = codeTranscriptCheckpoint(await loadRows(prefixId, scope.classification));
        if (!prefixHead || prefixHead.count !== prefix.length) {
          throw new CodeTurnRevertError(
            "The pre-turn conversation could not be staged.",
          );
        }
        reverted = {
          original: runtime,
          prefix: prefixId,
          fullHead: currentHead,
          prefixHead,
          changes,
          messageCount,
        };
      }
      await scope.reauthorize();
      const target = direction === "undo" ? reverted.prefix : reverted.original;
      const transition: Transition = {
        channel,
        from: current,
        to: JSON.stringify({ ...JSON.parse(current), id: target }),
        direction,
        reverted,
      };
      const transitionKey = key("transition", scope.channelPrefix);
      const previous = await storage.get(transitionKey);
      const reserved =
        (previous === null || "abandoned" in JSON.parse(previous)) &&
        await storage.compareAndSet(
          transitionKey,
          previous,
          JSON.stringify(transition),
        );
      if (!reserved) {
        throw new CodeTurnRevertError(
          "Another Code turn transition needs recovery.",
        );
      }
      const result = await recover(scope);
      if (!result?.applied) {
        throw new CodeTurnRevertError(
          "The Code turn transition could not be completed.",
        );
      }
      return { ...result, token, messageCount, session };
    },
  };
}
