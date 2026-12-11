/** Durable idle state of a completed, authorized Code cell. */
import type { MessageStore } from "../core/conversation/mod.ts";
import {
  sessionEventLogKey,
  type SessionLogEvent,
} from "../core/conversation/session_event_log.ts";
import type { ToolExecutionContext } from "../core/types/tool.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  type Result,
} from "../core/types/classification.ts";
import {
  maximumProjectReplSnapshotBytes,
  type ProjectReplResult,
} from "../exec/project_repl.ts";
import { codeTranscriptCheckpoint } from "./code_turn_revert.ts";

export const codeReplKey = (channel: string) => "coding-repl:" + channel;
export type CodeReplMode = "cell" | "fresh" | "reset";
type Checkpoint = NonNullable<ReturnType<typeof codeTranscriptCheckpoint>>;

interface PendingCell {
  readonly pending: true;
  readonly runtime: string;
  readonly turn: string;
  readonly sequence: number;
}

interface SavedCell {
  readonly version: 1;
  readonly binding: string;
  readonly runtime: string;
  readonly turn: string;
  readonly head: Checkpoint;
  readonly sequence: number;
  readonly state: string;
}

const unavailable = {
  ok: false,
  error: "The Code cell state is unavailable.",
} as const;
const maximumEncodedSnapshot = 4 *
  Math.ceil(maximumProjectReplSnapshotBytes / 3);

export function createCodeReplTurn(options: {
  readonly storage: StorageProvider;
  readonly messages: MessageStore;
  readonly channel: string;
  readonly runtime: string;
  readonly classification: ClassificationLevel;
  readonly binding: string;
  readonly turn: string;
  readonly before: Checkpoint;
  /** Return the exact published runtime pointer after checking live authority. */
  readonly authorize: () => Promise<string | undefined>;
}) {
  const {
    storage,
    messages,
    channel,
    runtime,
    classification,
    binding,
    turn,
    before,
    authorize,
  } = options;
  const key = codeReplKey(channel);
  let observed: string | null | undefined;
  let staged: Uint8Array | null | undefined;
  let pending: string | undefined;
  let activeAttempt: object | undefined;

  const rows = async () => {
    const records = (await messages.loadSession(runtime)).sort((a, b) =>
      a.sequence - b.sequence
    );
    if (
      !records.every((row) => canFlowTo(row.classification, classification)) ||
      codeTranscriptCheckpoint(records.slice(0, before.count))?.digest !==
        before.digest
    ) return;
    return records;
  };

  async function restore(): Promise<Uint8Array | undefined> {
    if (!observed || observed.length > maximumEncodedSnapshot + 1024) return;
    try {
      const saved = JSON.parse(observed) as SavedCell | PendingCell;
      if ("pending" in saved) return;
      // Older records predate the acceptance fence and cannot prove continuity.
      if (
        saved.version !== 1 || saved.runtime !== runtime ||
        saved.binding !== binding ||
        typeof saved.turn !== "string" || saved.turn === turn ||
        !Number.isInteger(saved.head.count) || saved.head.count < 1 ||
        saved.head.count > before.count ||
        typeof saved.state !== "string" ||
        saved.state.length > maximumEncodedSnapshot
      ) return;
      const records = await rows();
      if (
        !records ||
        records[saved.head.count - 1]?.sequence !== saved.sequence ||
        codeTranscriptCheckpoint(records.slice(0, saved.head.count))?.digest !==
          saved.head.digest
      ) return;
      const bytes = Uint8Array.fromBase64(saved.state);
      if (bytes.length && bytes.length <= maximumProjectReplSnapshotBytes) {
        return bytes;
      }
    } catch {
      // Unreadable state has no authority to enter the sandbox.
    }
  }

  async function fenceAcceptedCell(pointer: string, current: () => boolean) {
    if (observed === undefined || !storage.compareAndSetBatch) return false;
    const records = await rows();
    const input = records?.slice(before.count).find(({ role }) =>
      role === "user"
    );
    if (!input || await authorize() !== pointer || !current()) return false;
    const marker = pending ?? JSON.stringify(
      {
        pending: true,
        runtime,
        turn,
        sequence: input.sequence,
      } satisfies PendingCell,
    );
    const committed = await storage.compareAndSetBatch([
      { key: "session-id:" + channel, expected: pointer, value: pointer },
      { key, expected: observed, value: marker },
    ]).catch(async () => await storage.get(key) === marker);
    if (!committed) return false;
    // The accepted result supersedes older state even if the turn later stops
    // or cannot publish a replacement checkpoint.
    observed = pending = marker;
    return current();
  }

  return {
    async evaluate(
      mode: CodeReplMode,
      run: (
        previous: Uint8Array | undefined,
      ) => Promise<Result<ProjectReplResult, string>>,
      current: () => boolean,
      review: NonNullable<ToolExecutionContext["afterApprovedResponse"]>,
      signal: AbortSignal,
    ): Promise<Result<string, string>> {
      if (
        activeAttempt || signal.aborted || !storage.compareAndSetBatch ||
        !current()
      ) {
        return unavailable;
      }
      const attempt = {};
      activeAttempt = attempt;
      let pendingReview = false;
      const release = () => {
        if (activeAttempt === attempt) activeAttempt = undefined;
        signal.removeEventListener("abort", release);
      };
      try {
        const pointer = await authorize();
        if (!pointer || !current()) return unavailable;
        if (observed === undefined) observed = await storage.get(key);
        const prior = mode === "cell"
          ? staged === undefined ? await restore() : staged ?? undefined
          : undefined;
        if (await authorize() !== pointer || !current()) return unavailable;
        const result = mode === "reset"
          ? {
            ok: true,
            value: { output: "Cell state reset.", snapshot: null },
          } as const
          : await run(prior);
        if (await authorize() !== pointer || !current()) return unavailable;
        if (!result.ok) return result;
        if (
          result.value.snapshot &&
          (!result.value.snapshot.length ||
            result.value.snapshot.length > maximumProjectReplSnapshotBytes)
        ) return unavailable;
        const { output, snapshot } = result.value;
        review(async (projection) => {
          try {
            if (
              projection !== output || signal.aborted ||
              !await fenceAcceptedCell(
                pointer,
                () => !signal.aborted && current(),
              )
            ) throw Error(unavailable.error);
            staged = snapshot;
          } finally {
            release();
          }
        });
        pendingReview = true;
        signal.addEventListener("abort", release, { once: true });
        if (signal.aborted) release();
        return { ok: true, value: output };
      } catch {
        return unavailable;
      } finally {
        if (!pendingReview) release();
      }
    },

    async finish(finalMessages: readonly string[]): Promise<boolean> {
      if (staged === undefined) return true;
      if (
        activeAttempt || !pending ||
        !storage.compareAndSetBatch ||
        !finalMessages.length
      ) return false;
      const pointer = await authorize();
      if (!pointer) return false;
      const records = await rows();
      if (!records || records.length <= before.count) return false;
      const head = codeTranscriptCheckpoint(records);
      const end = records.at(-1);
      if (
        !head || end?.role !== "assistant" ||
        !finalMessages.includes(end.message_id) ||
        !records.slice(before.count).some((row) => row.role === "user")
      ) return false;
      const journalKey = sessionEventLogKey(channel);
      const journal = await storage.get(journalKey);
      if (!journal) return false;
      const { events } = JSON.parse(journal) as {
        events: readonly SessionLogEvent[];
      };
      if (
        !events.some((event) =>
          event.type === "turn.finished" && event.turnId === turn &&
          event.outcome === "completed"
        ) ||
        !events.some((event) =>
          event.type === "message.published" && event.turnId === turn &&
          event.messageId === end.message_id
        ) || await authorize() !== pointer
      ) return false;
      const value = staged && JSON.stringify(
        {
          version: 1,
          runtime,
          binding,
          turn,
          head,
          sequence: end.sequence,
          state: staged.toBase64(),
        } satisfies SavedCell,
      );
      const committed = await storage.compareAndSetBatch([
        { key: "session-id:" + channel, expected: pointer, value: pointer },
        { key: journalKey, expected: journal, value: journal },
        { key, expected: pending, value },
      ]).catch(async () => await storage.get(key) === value);
      if (!committed) return false;
      if (await authorize() === pointer) return true;
      // Withdraw only this turn's newly written snapshot. A successful reset
      // already removed it and has no state to withdraw.
      if (value !== null) {
        await storage.compareAndSetBatch([
          { key: "session-id:" + channel, expected: pointer, value: pointer },
          { key, expected: value, value: pending },
        ]);
      }
      return false;
    },
  };
}
