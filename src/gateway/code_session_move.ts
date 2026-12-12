/** Atomic relocation of an idle Code session within one classified repository. @module */

import { createHash } from "node:crypto";
import { instructionEntriesKey } from "../core/conversation/instruction_entries.ts";
import {
  relocateSessionEventLog,
  sessionEventLogKey,
} from "../core/conversation/session_event_log.ts";
import { promptQueueKey } from "../core/conversation/prompt_queue.ts";
import type { MessageStore } from "../core/conversation/mod.ts";
import type {
  StorageCompareAndSet,
  StorageProvider,
} from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import {
  codePromptQueueLock,
  relocateCodePromptQueue,
} from "./code_prompt_queue.ts";
import {
  codeTurnRecoveryKey,
  createCodeTurnRecovery,
} from "./code_turn_recovery.ts";
import { projectPath } from "./project_instructions.ts";
import { codeFileRewindKey } from "./code_file_rewind.ts";
import { codeSessionResultsKey } from "./code_session_results.ts";
import { codeReplKey } from "./code_repl_store.ts";
import { codeSessionSelectionKey } from "./code_session_model.ts";
import {
  deletedProjectSession,
  publishedProjectSession,
} from "./project_transcripts.ts";

export class CodeSessionMoveError extends Error {}
export class CodeQueuedMoveWaiting extends CodeSessionMoveError {}

interface Worktree {
  readonly project: string;
  readonly worktree: string;
  readonly channelPrefix: string;
  readonly classification: ClassificationLevel;
  readonly repository: string;
}

const movedKey = (channel: string) => "coding-session-moved:" + channel;
export const queuedCodeMoveKey = (channel: string) => "coding-session-move-queued:" + channel;
export const queuedCodeMoveReceiptKey = (channel: string) => "coding-session-move-outcome:" + channel;

export interface QueuedCodeMove {
  readonly targetWorktree: string;
  readonly binding: string;
  readonly preceding: readonly string[];
  /** Older pending intents have no distinct admission nonce. */
  readonly admission?: string;
  readonly runtimeId?: string;
}

interface QueuedCodeMoveReceipt {
  readonly intentId: string;
  readonly targetWorktree: string;
  readonly status: "applied" | "cancelled" | "changed";
}

const moveDigest = (value: string) => createHash("sha256").update(value).digest("hex");

export async function readQueuedCodeMove(storage: StorageProvider, channel: string) {
  const key = queuedCodeMoveKey(channel);
  const raw = await storage.get(key);
  if (raw === null) return;
  const intent = JSON.parse(raw) as QueuedCodeMove;
  return { key, raw, intent, intentId: moveDigest(raw) };
}
const requestPrefix = (scope: string) => "coding-request:" + scope;
const movedRequestKey = (scope: string, id: string) =>
  "coding-moved-request:" + scope + id;

export function movedCodeRequest(
  storage: StorageProvider,
  scope: string,
  id: string,
) {
  return storage.get(movedRequestKey(scope, id));
}
const unsettled = new Set(["pending", "running"]);
const moveMutationLimit = 4096;

export function movedCodeSession(storage: StorageProvider, channel: string) {
  return storage.get(movedKey(channel));
}

/** Take the locks used by normal queue, instruction, selection and viewed mutations. */
export function codeSessionLocationLock(channel: string) {
  return "coding-location:" + channel;
}

async function withLocks<T>(
  keys: readonly string[],
  run: () => Promise<T>,
): Promise<T> {
  const [first, ...remaining] = keys;
  return first
    ? await navigator.locks.request(first, () => withLocks(remaining, run))
    : await run();
}

async function checkoutIdentity({ repository }: Worktree) {
  const info = await Deno.lstat(repository);
  if (!info.isDirectory || info.isSymlink || await Deno.realPath(repository) !== repository) {
    throw new CodeSessionMoveError("The reviewed Code checkout is unavailable.");
  }
  return [repository, info.dev, info.ino];
}

async function queuedMoveBinding(
  source: Worktree, target: Worktree, session: string, runtimeId: string,
  authority: string, preceding: readonly string[],
) {
  const checkout = await Promise.all([checkoutIdentity(source), checkoutIdentity(target)]);
  return moveDigest(JSON.stringify([
    "queued", source.channelPrefix, target.channelPrefix, session, runtimeId, authority, preceding, checkout,
  ]));
}

/** Review and optionally admit an intent without altering the live source execution. */
export async function queueCodeSessionMove(options: {
  readonly storage: StorageProvider;
  readonly source: Worktree;
  readonly target: Worktree;
  readonly session: string;
  readonly apply: boolean;
  readonly token?: unknown;
  readonly authority: string;
  readonly authorize: () => Promise<void>;
}) {
  const { storage, source, target, session, apply, token, authority, authorize } = options;
  if (source.project !== target.project || source.classification !== target.classification ||
    source.worktree === target.worktree || !storage.compareAndSetBatch) {
    throw new CodeSessionMoveError("Choose another worktree in the same classified repository.");
  }
  const from = source.channelPrefix + session;
  const to = target.channelPrefix + session;
  const location = { project: target.project, worktree: target.worktree, session };
  return await withLocks([
    codeSessionLocationLock(from), codeSessionLocationLock(to), codePromptQueueLock(from),
  ].sort(), async () => {
    await authorize();
    const fromPointer = "session-id:" + from;
    const toPointer = "session-id:" + to;
    const meta = await publishedProjectSession(storage, fromPointer);
    const record = meta && JSON.parse(meta);
    if (!record || record.archived || typeof record.id !== "string" ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(record.id) ||
      await storage.get(toPointer) !== null ||
      await deletedProjectSession(storage, toPointer) ||
      await storage.get("project:transcript-staging:" + toPointer) !== null) {
      throw new CodeSessionMoveError("The Code session or destination is unavailable.");
    }
    const queueKey = promptQueueKey(from);
    const queue = await storage.get(queueKey);
    const observed = queue === null ? [] : (JSON.parse(queue).items as { id: string }[]).map(({ id }) => id);
    const existing = await readQueuedCodeMove(storage, from);
    if (existing && existing.intent.targetWorktree !== target.worktree) {
      throw new CodeSessionMoveError("A Code move is already queued for this session.");
    }
    const preceding = existing?.intent.preceding ?? observed;
    const binding = await queuedMoveBinding(source, target, session, record.id, authority, preceding);
    const receiptKey = queuedCodeMoveReceiptKey(from);
    const receipt = await storage.get(receiptKey);
    const review = receipt === null ? binding : moveDigest(JSON.stringify([binding, receipt]));
    if (!apply) return { applied: false, queued: false, token: review, location };
    if (token !== review) throw new CodeSessionMoveError("Preview the Code session move again.");
    if (existing && existing.intent.binding !== binding) {
      throw new CodeSessionMoveError("A Code move is already queued for this session.");
    }
    const raw = existing?.raw ?? JSON.stringify({
      targetWorktree: target.worktree, binding, preceding,
      admission: crypto.randomUUID(), runtimeId: record.id,
    } satisfies QueuedCodeMove);
    await authorize();
    if (await queuedMoveBinding(source, target, session, record.id, authority, preceding) !== binding ||
      !await storage.compareAndSetBatch!([
        { key: fromPointer, expected: meta, value: meta },
        { key: toPointer, expected: null, value: null },
        { key: queueKey, expected: queue, value: queue },
        { key: queuedCodeMoveKey(from), expected: existing?.raw ?? null, value: raw },
        { key: receiptKey, expected: receipt, value: receipt },
      ])) throw new CodeSessionMoveError("The Code session changed. Preview its move again.");
    return { applied: false, queued: true, status: "pending", intentId: moveDigest(raw), location };
  });
}

/** Withdraw just this admission. A later admission has a different identity. */
export async function cancelQueuedCodeMove(options: {
  readonly storage: StorageProvider;
  readonly source: Worktree;
  readonly targetWorktree: string;
  readonly session: string;
  readonly intentId: string;
  readonly authorize: () => Promise<void>;
}) {
  const { storage, source, targetWorktree, session, intentId, authorize } = options;
  const channel = source.channelPrefix + session;
  const location = { project: source.project, worktree: targetWorktree, session };
  if (!/^[0-9a-f]{64}$/.test(intentId) || !storage.compareAndSetBatch) {
    throw new CodeSessionMoveError("Check the queued Code move before cancelling.");
  }
  return await withLocks([codeSessionLocationLock(channel)], async () => {
    await authorize();
    const pending = await readQueuedCodeMove(storage, channel);
    const receiptKey = queuedCodeMoveReceiptKey(channel);
    const receipt = await storage.get(receiptKey);
    const saved: QueuedCodeMoveReceipt | undefined = receipt === null ? undefined : JSON.parse(receipt);
    if (!pending && saved?.intentId === intentId && saved.targetWorktree === targetWorktree) {
      return {
        applied: saved.status === "applied",
        queued: false,
        status: saved.status,
        location,
      };
    }
    if (!pending || pending.intentId !== intentId || pending.intent.targetWorktree !== targetWorktree) {
      return { applied: false, queued: pending?.intent.targetWorktree === targetWorktree, status: "changed", location };
    }
    const pointer = "session-id:" + channel;
    const meta = await publishedProjectSession(storage, pointer);
    if (!meta || pending.intent.runtimeId && JSON.parse(meta).id !== pending.intent.runtimeId) {
      return { applied: false, queued: true, status: "changed", location };
    }
    await authorize();
    const status = await storage.compareAndSetBatch!([
      { key: pointer, expected: meta, value: meta },
      { key: pending.key, expected: pending.raw, value: null },
      { key: receiptKey, expected: receipt, value: JSON.stringify({
        intentId, targetWorktree, status: "cancelled",
      } satisfies QueuedCodeMoveReceipt) },
    ]) ? "cancelled" : "changed";
    return { applied: false, queued: status === "changed", status, location };
  });
}

export async function moveCodeSession(options: {
  readonly storage: StorageProvider;
  readonly messages: MessageStore;
  readonly source: Worktree;
  readonly target: Worktree;
  readonly session: string;
  readonly apply: boolean;
  readonly token: unknown;
  readonly authorize: () => Promise<void>;
  /**
   * Settle source receipts left unsettled with no live execution (after a
   * restart) before they are inspected. Runs under the move locks after
   * authorization, so a preview and its apply observe the same state.
   */
  readonly recover?: () => Promise<void>;
  /** The exact durable owner intent consumed by the same location transaction. */
  readonly queued?: Awaited<ReturnType<typeof readQueuedCodeMove>> & { readonly authority: string };
}) {
  const {
    storage,
    messages,
    source,
    target,
    session,
    apply,
    token,
    authorize,
    recover,
    queued,
  } = options;
  if (
    source.project !== target.project ||
    source.classification !== target.classification ||
    source.worktree === target.worktree || !storage.compareAndSetBatch
  ) {
    throw new CodeSessionMoveError(
      "Choose another worktree in the same classified repository.",
    );
  }
  const from = source.channelPrefix + session;
  const to = target.channelPrefix + session;
  const locks = [from, to].flatMap((channel) => [
    codeSessionLocationLock(channel),
    codePromptQueueLock(channel),
    instructionEntriesKey(channel),
    codeSessionSelectionKey(channel),
  ]).sort();
  return await withLocks(locks, async () => {
    await authorize();
    const fromPointer = "session-id:" + from;
    const toPointer = "session-id:" + to;
    const meta = await publishedProjectSession(storage, fromPointer);
    if (!meta) {
      throw new CodeSessionMoveError("The source Code session is unavailable.");
    }
    const record = JSON.parse(meta);
    if (
      record.archived === true ||
      typeof record.id !== "string" ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(record.id)
    ) throw new CodeSessionMoveError("Choose a current Code session.");
    const pendingKey = queuedCodeMoveKey(from);
    const pending = await storage.get(pendingKey);
    if (queued && (queued.key !== pendingKey || queued.raw !== pending ||
      queued.intent.targetWorktree !== target.worktree ||
      await queuedMoveBinding(source, target, session, record.id, queued.authority, queued.intent.preceding) !== queued.intent.binding)) {
      throw new CodeSessionMoveError("The reviewed Code move authority changed.");
    }
    if (recover) {
      await recover();
      await authorize();
    }
    if (
      await storage.get(toPointer) !== null ||
      await deletedProjectSession(storage, toPointer) ||
      await storage.get("project:transcript-staging:" + toPointer) !== null
    ) {
      throw new CodeSessionMoveError(
        "A Code session conflicts at the destination.",
      );
    }

    const transcript = await messages.loadSession(record.id);
    if (
      transcript.some(({ classification }) =>
        !canFlowTo(classification, target.classification)
      )
    ) {
      throw new CodeSessionMoveError(
        "The transcript exceeds the destination classification.",
      );
    }
    const mutations: StorageCompareAndSet[] = [
      { key: fromPointer, expected: meta, value: null },
      { key: toPointer, expected: null, value: meta },
      { key: movedKey(from), expected: null, value: to },
      {
        key: movedKey(to),
        expected: await movedCodeSession(storage, to),
        value: null,
      },
    ];
    if (pending !== null) {
      const intent = JSON.parse(pending) as QueuedCodeMove;
      const receiptKey = queuedCodeMoveReceiptKey(from);
      mutations.push(
        { key: pendingKey, expected: pending, value: null },
        {
          key: receiptKey,
          expected: await storage.get(receiptKey),
          value: JSON.stringify({
            intentId: moveDigest(pending), targetWorktree: intent.targetWorktree,
            status: intent.targetWorktree === target.worktree ? "applied" : "changed",
          } satisfies QueuedCodeMoveReceipt),
        },
      );
    }

    // Idle cell state is deliberately checkout-bound, including moves back.
    for (const channel of [from, to]) {
      const key = codeReplKey(channel);
      const expected = await storage.get(key);
      mutations.push({ key, expected, value: null });
    }

    async function transfer(
      key: string,
      next: string,
      transform?: (value: string) => string | null | Promise<string | null>,
    ) {
      const value = await storage.get(key);
      const expected = await storage.get(next);
      if (expected !== null) {
        throw new CodeSessionMoveError(
          "Code session metadata conflicts at the destination.",
        );
      }
      mutations.push(
        { key, expected: value, value: null },
        {
          key: next,
          expected,
          value: value === null || !transform ? value : await transform(value),
        },
      );
    }
    function rejectArtifacts(value: string) {
      const saved = JSON.parse(value);
      if (saved.snapshot || saved.recoverySnapshot || saved.patch?.length) {
        throw checkoutArtifact();
      }
      if (
        unsettled.has(saved.status) || unsettled.has(saved.outcome) ||
        saved.running
      ) {
        throw new CodeSessionMoveError(
          "Resolve the unfinished Code work before moving.",
        );
      }
      return value;
    }
    for (
      const prefix of ["coding-revert-reverted:", "coding-revert-retired:"]
    ) {
      if (await storage.get(prefix + from) !== null) throw checkoutArtifact();
    }
    for (
      const path of await storage.list(
        "coding-revert-abandoned:" + source.channelPrefix,
      )
    ) {
      const value = await storage.get(path);
      if (value && JSON.parse(value).transition?.channel === from) {
        throw checkoutArtifact();
      }
    }
    // Old transcripts may predate undo journaling. Refuse historical tool effects
    // with no portable way to prove their checkout-specific artifacts survived.
    const checkoutTools = new Set([
      "write_file",
      "edit_file",
      "run_command",
      "code_terminal",
      "coding_delegate",
    ]);
    if (
      transcript.some((row) =>
        row.tool_name && checkoutTools.has(row.tool_name) ||
        row.tool_calls?.some((call) => {
          const tool = call as
            | { name?: string; function?: { name?: string } }
            | null;
          const name = tool?.name ?? tool?.function?.name;
          return typeof name === "string" && checkoutTools.has(name);
        })
      )
    ) throw checkoutArtifact();

    for (
      const prefix of [
        "coding-idle:",
        "coding-viewed:",
        "coding-usage:",
        "coding-last-turn:",
        "coding-revert-head:",
      ]
    ) {
      await transfer(prefix + from, prefix + to, rejectArtifacts);
    }
    await transfer(codeFileRewindKey(from),codeFileRewindKey(to),(raw) => {
      if (JSON.parse(raw).fileCursor) throw checkoutArtifact();
      return raw;
    });
    await transfer(codeSessionResultsKey(from), codeSessionResultsKey(to), (raw) => {
      if (JSON.parse(raw).edits?.length) throw checkoutArtifact();
      return raw;
    });
    const targetLog = sessionEventLogKey(to);
    await transfer(sessionEventLogKey(from), targetLog, rejectArtifacts);
    await transfer(instructionEntriesKey(from), instructionEntriesKey(to));
    await transfer(codeSessionSelectionKey(from), codeSessionSelectionKey(to), (raw) => {
      let selection: unknown;
      try {
        selection = JSON.parse(raw);
      } catch {
        return raw;
      }
      if (!selection || typeof selection !== "object" || !Object.hasOwn(selection, "cwd")) return raw;
      const { cwd: _sourceDirectory, ...portable } = selection as Record<string, unknown>;
      return Object.keys(portable).length ? JSON.stringify(portable) : null;
    });
    const waiting = new Set<string>();
    await transfer(promptQueueKey(from), promptQueueKey(to), async (raw) => {
      const saved = JSON.parse(raw) as { items: readonly { id: string }[] };
      if (queued && saved.items.some(({ id }) => queued.intent.preceding.includes(id))) {
        throw new CodeQueuedMoveWaiting("The queued move is waiting for earlier Code prompts.");
      }
      const record = relocateCodePromptQueue(raw, source, target, session);
      for (const { id } of record.items) waiting.add(id);
      for (const { value } of record.items) {
        if (
          value.directory &&
          !(await Deno.lstat(
            await projectPath(target.repository, value.directory),
          )).isDirectory
        ) {
          throw new CodeSessionMoveError(
            "A queued prompt directory is unavailable in the destination.",
          );
        }
      }
      return JSON.stringify(record);
    });
    if (waiting.size) {
      const queues = await storage.list(promptQueueKey(target.channelPrefix));
      if (queues.length > 4096) {
        throw new CodeSessionMoveError(
          "The destination queue inventory exceeds the move limit.",
        );
      }
      for (const key of queues) {
        const existing = await storage.get(key);
        if (!existing) continue;
        const queue = JSON.parse(existing);
        if (queue.items.some(({ id }: { id: string }) => waiting.has(id))) {
          throw new CodeSessionMoveError(
            "A queued prompt ID conflicts at the destination.",
          );
        }
      }
      for (const id of waiting) {
        if (
          await storage.get(requestPrefix(source.channelPrefix) + id) !==
            null ||
          await storage.get(requestPrefix(target.channelPrefix) + id) !==
            null ||
          await movedCodeRequest(storage, target.channelPrefix, id) !== null
        ) {
          throw new CodeSessionMoveError(
            "Resolve the previously admitted queued prompt before moving.",
          );
        }
      }
    }
    for (
      const prefix of [
        "coding-job:",
        "coding-question:",
        "coding-revert-history:",
      ]
    ) {
      const oldPrefix = prefix + from + ":";
      const newPrefix = prefix + to + ":";
      if ((await storage.list(newPrefix)).length) {
        throw new CodeSessionMoveError(
          "Code session metadata conflicts at the destination.",
        );
      }
      for (const key of await storage.list(oldPrefix)) {
        await transfer(
          key,
          newPrefix + key.slice(oldPrefix.length),
          (value) => {
            const saved = JSON.parse(value);
            if (
              prefix === "coding-question:" && (
                saved.status === "pending" || saved.status === "interrupted" ||
                saved.status === "answered" && !saved.delivered
              )
            ) {
              throw new CodeSessionMoveError(
                "Resolve the pending Code question before moving.",
              );
            }
            return rejectArtifacts(value);
          },
        );
      }
    }
    const receipts = await storage.list(requestPrefix(source.channelPrefix));
    if (receipts.length > 20_000) {
      throw new CodeSessionMoveError(
        "The Code receipt history exceeds the move limit.",
      );
    }
    for (const key of receipts) {
      const raw = await storage.get(key);
      if (raw === null || JSON.parse(raw).session !== session) continue;
      rejectArtifacts(raw);
      const id = key.slice(requestPrefix(source.channelPrefix).length);
      const checkpoint = await storage.get(
        codeTurnRecoveryKey(source.channelPrefix, id),
      );
      if (checkpoint) {
        if (
          JSON.parse(raw).outcome === "interrupted" &&
          !JSON.parse(raw).cancelled &&
          await createCodeTurnRecovery(storage, messages).read(
            source.channelPrefix,
            id,
            session,
            record.id,
            source.classification,
          )
        ) {
          throw new CodeSessionMoveError(
            "Resolve the resumable Code turn before moving the session.",
          );
        }
        mutations.push({
          key: codeTurnRecoveryKey(source.channelPrefix, id),
          expected: checkpoint,
          value: null,
        });
      }
      const next = requestPrefix(target.channelPrefix) + id;
      const previous = await storage.get(next);
      if (previous !== null && previous !== raw) {
        throw new CodeSessionMoveError(
          "A Code request ID conflicts at the destination.",
        );
      }
      // Preserve a reservation in the old worktree so stale clients cannot
      // resubmit an already completed request as a new execution.
      const reservation = movedRequestKey(source.channelPrefix, id);
      const oldReservation = await storage.get(reservation);
      if (oldReservation !== null && oldReservation !== session) {
        throw new CodeSessionMoveError(
          "A Code request ID conflicts with an earlier move.",
        );
      }
      mutations.push(
        { key, expected: raw, value: raw },
        { key: next, expected: previous, value: raw },
        { key: reservation, expected: oldReservation, value: session },
      );
    }
    if (mutations.length > moveMutationLimit) {
      throw new CodeSessionMoveError(
        "The Code session exceeds the move limit.",
      );
    }
    const checkout = await Promise.all([checkoutIdentity(source), checkoutIdentity(target)]);
    mutations.sort((left, right) => left.key.localeCompare(right.key));
    const preview = createHash("sha256").update(
      JSON.stringify({ checkout, mutations }),
    )
      .digest("hex");
    const location = {
      project: target.project,
      worktree: target.worktree,
      session,
    };
    await authorize();
    if (!apply) return { applied: false, token: preview, location };
    if (!queued && token !== preview) {
      throw new CodeSessionMoveError("Preview the Code session move again.");
    }
    if (JSON.stringify(await Promise.all([checkoutIdentity(source), checkoutIdentity(target)])) !==
      JSON.stringify(checkout)) throw new CodeSessionMoveError("The reviewed Code checkout changed.");
    if (queued && await queuedMoveBinding(source, target, session, record.id, queued.authority, queued.intent.preceding) !== queued.intent.binding) {
      throw new CodeSessionMoveError("The reviewed Code move authority changed.");
    }
    const commit = mutations.map((mutation) =>
      mutation.key === targetLog
        ? {
          ...mutation,
          value: relocateSessionEventLog(mutation.value, target.classification),
        }
        : mutation
    );
    if (!await storage.compareAndSetBatch!(commit)) {
      throw new CodeSessionMoveError(
        "The Code session changed. Preview its move again.",
      );
    }
    return { applied: true, location };
  });
}

function checkoutArtifact() {
  return new CodeSessionMoveError(
    "This Code session retains checkout-specific file history that cannot move safely.",
  );
}
