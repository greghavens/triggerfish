/** Exact input and completed tool checkpoints for admitted Code turns. @module */

import { createHash } from "node:crypto";
import {
  type ConversationRecord,
  type MessageStore,
  serialiseConvRecord,
} from "../core/conversation/mod.ts";
import type {
  AgentTurnCheckpoint,
  ProcessMessageOptions,
} from "../core/types/orchestrator.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";

export class CodeTurnRecoveryError extends Error {}

export interface CodeRecoveryTurn {
  readonly mode: "build" | "plan";
  readonly directory?: string;
  readonly model?: string;
  readonly agent?: string;
}

interface Checkpoint {
  readonly session: string;
  readonly runtime: string;
  readonly messageId: string;
  readonly transcript: string;
  readonly context: string;
  readonly options: CodeRecoveryTurn;
  readonly completedRead?: {
    readonly checkpoint: AgentTurnCheckpoint;
    readonly ownerIndex: number;
    readonly call: NonNullable<
      ProcessMessageOptions["resumeToolCalls"]
    >[number];
    readonly transcript: string;
    readonly write?: { readonly after: string; readonly journal: string };
  };
}

export const codeTurnRecoveryKey = (scope: string, id: string) =>
  "coding-resume:" + scope + id;

export function codeRecoveryDigest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function evidence(
  rows: readonly ConversationRecord[],
  classification: ClassificationLevel,
) {
  if (
    !rows.length || rows.length > 128 ||
    rows.some((row, index) =>
      row.sequence !== index ||
      (row.role !== "user" && row.role !== "assistant") ||
      !canFlowTo(row.classification, classification) ||
      row.compaction || row.compacted || row.tool_calls?.length ||
      row.tool_name ||
      row.multimodal_content || row.generatedImage || row.vision_text ||
      row.image_model_route || row.managedTranscriptIdentity ||
      row.triggerSource ||
      row.workerResultId || row.reviewRedirected || row.toolProgress
    )
  ) return;
  const encoded = rows.map(serialiseConvRecord);
  if (encoded.reduce((bytes, row) => bytes + row.length, 0) > 128_000) return;
  return codeRecoveryDigest(encoded);
}

const exactDigest = (rows: readonly ConversationRecord[]) =>
  codeRecoveryDigest(rows.map(serialiseConvRecord));

export function createCodeTurnRecovery(
  storage: StorageProvider,
  messages: MessageStore,
) {
  async function commit(
    key: string,
    expected: string | null,
    next: string,
  ): Promise<boolean> {
    if (!storage.compareAndSet) return false;
    try {
      return await storage.compareAndSet(key, expected, next);
    } catch {
      // A transport error may follow a committed CAS. Only the exact expected
      // or written value can settle it. Never authorize dispatch on uncertainty.
      const current = await storage.get(key).catch(() => undefined);
      if (current === next) return true;
      if (current === expected) return false;
      throw new CodeTurnRecoveryError(
        "The Code checkpoint could not be verified.",
      );
    }
  }

  return {
    async record(
      scope: string,
      requestId: string,
      session: string,
      saved: ConversationRecord,
      context: string,
      options: CodeRecoveryTurn,
      classification: ClassificationLevel,
    ) {
      const rows = await messages.loadSession(saved.session_id);
      const transcript = evidence(rows, classification);
      if (
        !transcript || rows.at(-1)?.message_id !== saved.message_id ||
        saved.role !== "user"
      ) return;
      const raw = JSON.stringify(
        {
          session,
          runtime: saved.session_id,
          messageId: saved.message_id,
          transcript,
          context,
          options,
        } satisfies Checkpoint,
      );
      if (
        !await commit(
          codeTurnRecoveryKey(scope, requestId),
          null,
          raw,
        )
      ) {
        throw new CodeTurnRecoveryError(
          "The Code checkpoint could not be recorded.",
        );
      }
      return raw;
    },
    async recordCompletedTool(
      scope: string,
      requestId: string,
      initial: string,
      sealed: string,
      batch: AgentTurnCheckpoint,
      classification: ClassificationLevel,
      attest: (
        name: string,
        args: Record<string, unknown>,
        result: string,
      ) => Promise<
        {
          readonly write?: { readonly after: string; readonly journal: string };
        } | undefined
      >,
    ) {
      if (batch.completedIterations !== 1) return;
      const base = JSON.parse(initial) as Checkpoint;
      const records = await messages.loadSession(base.runtime);
      const plain = records.slice(0, -2);
      const request = records.at(-2);
      const result = records.at(-1);
      const call = request?.tool_calls?.[0] as {
        id?: string;
        function?: { name?: string; arguments?: string };
      } | undefined;
      const path = result?.tool_args?.path;
      const lastFrame = batch.history.at(-1);
      if (
        !request || !result || request.role !== "assistant" ||
        request.tool_calls?.length !== 1 ||
        result.role !== "tool_call" ||
        !canFlowTo(request.classification, classification) ||
        !canFlowTo(result.classification, classification) ||
        !call?.id || !call.function?.name ||
        result.tool_name !== call.function.name ||
        result.tool_call_id !== call.id ||
        typeof path !== "string" ||
        result.content.length > 16_384 || lastFrame?.role !== "tool" ||
        lastFrame.tool_call_id !== call.id ||
        lastFrame.content !== result.content ||
        plain.at(-1)?.message_id !== base.messageId ||
        evidence(plain, classification) !== base.transcript
      ) return;
      let args: unknown;
      try {
        args = JSON.parse(call.function.arguments ?? "null");
      } catch {
        return;
      }
      if (
        !args || typeof args !== "object" || Array.isArray(args) ||
        JSON.stringify(args) !== JSON.stringify(result.tool_args)
      ) return;
      const name = call.function.name;
      const reviewed = await attest(
        name,
        args as Record<string, unknown>,
        result.content,
      )
        .catch(() => undefined);
      if (!reviewed) return;

      // Retain only committed plain messages and the approved result. Private
      // reasoning, provider signatures, and transient instructions never enter this checkpoint.
      const completedRead = {
        checkpoint: {
          ...(batch.modelRouteIdentity !== undefined &&
            { modelRouteIdentity: batch.modelRouteIdentity }),
          history: [
            ...plain.map(({ role, content }) => ({
              role: role as "user" | "assistant",
              content,
            })),
            {
              role: "assistant",
              content: " ",
              tool_calls: [{
                id: call.id,
                type: "function",
                function: {
                  name,
                  arguments: reviewed.write ? "{}" : JSON.stringify(args),
                },
              }],
            },
            { role: "tool", content: result.content, tool_call_id: call.id },
          ],
          completedIterations: 1,
          tokenUsage: {
            inputTokens: batch.tokenUsage.inputTokens,
            outputTokens: batch.tokenUsage.outputTokens,
          },
          nudgeCount: 0,
          eosRetries: 0,
          toolCallCounts: [],
        },
        ownerIndex: plain.length - 1,
        call: {
          name,
          args: reviewed.write ? {} : args as Record<string, unknown>,
          resultReceipt: {
            toolCallId: call.id,
            sha256: createHash("sha256").update(result.content).digest("hex"),
          },
        },
        transcript: exactDigest(records),
        ...reviewed,
      } satisfies NonNullable<Checkpoint["completedRead"]>;
      const raw = JSON.stringify(
        { ...base, completedRead } satisfies Checkpoint,
      );
      if (
        raw.length <= 192_000 && await commit(
          codeTurnRecoveryKey(scope, requestId),
          sealed,
          raw,
        )
      ) return raw;
    },
    async read(
      scope: string,
      requestId: string,
      session: string,
      runtime: string,
      classification: ClassificationLevel,
    ) {
      const raw = await storage.get(codeTurnRecoveryKey(scope, requestId));
      if (!raw) return;
      const state = JSON.parse(raw) as Checkpoint | { sealed: true };
      if (
        "sealed" in state || state.session !== session ||
        state.runtime !== runtime
      ) return;
      const rows = await messages.loadSession(runtime);
      if (state.completedRead) {
        const { ownerIndex, transcript } = state.completedRead;
        const user = rows[ownerIndex];
        if (
          !user || user.role !== "user" ||
          user.message_id !== state.messageId ||
          rows.length !== ownerIndex + 3 || !rows.every((row) =>
            canFlowTo(row.classification, classification)
          ) ||
          exactDigest(rows) !== transcript ||
          evidence(rows.slice(0, ownerIndex + 1), classification) !==
            state.transcript
        ) return;
        if (state.completedRead.write) {
          const args = rows.at(-1)?.tool_args;
          const { call } = state.completedRead;
          if (!args || !call.resultReceipt) return;
          return {
            state: {
              ...state,
              completedRead: {
                ...state.completedRead,
                call: { ...state.completedRead.call, args },
                checkpoint: {
                  ...state.completedRead.checkpoint,
                  history: [
                    ...state.completedRead.checkpoint.history.slice(0, -2),
                    {
                      role: "assistant" as const,
                      content: " ",
                      tool_calls: [{
                        id: call.resultReceipt.toolCallId,
                        type: "function",
                        function: {
                          name: call.name,
                          arguments: JSON.stringify(args),
                        },
                      }],
                    },
                    state.completedRead.checkpoint.history.at(-1)!,
                  ],
                },
              },
            },
            raw,
            prompt: user.content,
          };
        }
        return { state, raw, prompt: user.content };
      }
      const head = rows.at(-1);
      if (
        !head || head.message_id !== state.messageId || head.role !== "user" ||
        evidence(rows, classification) !== state.transcript
      ) return;
      return { state, raw, prompt: head.content };
    },
    async seal(scope: string, requestId: string, checkpoint: string) {
      const sealed = JSON.stringify({
        sealed: true,
        session: (JSON.parse(checkpoint) as Checkpoint).session,
        nonce: crypto.randomUUID(),
      });
      if (
        !await commit(
          codeTurnRecoveryKey(scope, requestId),
          checkpoint,
          sealed,
        )
      ) {
        throw new CodeTurnRecoveryError(
          "The Code checkpoint changed before execution.",
        );
      }
      return sealed;
    },
    async purge(scope: string, session: string) {
      for (
        const pointer of await storage.list(codeTurnRecoveryKey(scope, ""))
      ) {
        const raw = await storage.get(pointer);
        if (raw && JSON.parse(raw).session === session) {
          await storage.delete(pointer);
        }
      }
    },
  };
}
