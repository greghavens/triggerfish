/**
 * Contracts for side-question selection, workers, and results.
 *
 * @module
 */

import { type ExecutionTraceRole } from "../core/execution_traces.ts";
import type { MessageStore } from "../core/conversation/mod.ts";
import type { ChatEvent } from "../core/types/chat_event.ts";
import { type ClassificationLevel } from "../core/types/classification.ts";
import type { LlmProviderRegistry } from "../core/types/llm.ts";

export type SideQuestionWorker = {
  readonly revision: number;
  readonly taskId: string;
};

export type SideQuestionSelection =
  | { readonly kind: "chat" }
  | { readonly kind: "session"; readonly id: string }
  | SideQuestionRun
  | {
    readonly kind: "sentinel";
    readonly caseId: string;
    readonly path: string;
    readonly worker: SideQuestionWorker;
  };

export type SideQuestionRun = {
  readonly kind: "run";
  readonly role: ExecutionTraceRole | "team_delivery";
  readonly id: string;
  readonly ordinal?: number;
  readonly latestReceipt?: true;
};

export type SideQuestionEntry = Extract<
  ChatEvent,
  { type: "side_answer" }
>["entry"];

export interface SideQuestionContext {
  readonly key: readonly string[];
  readonly taint: ClassificationLevel;
  readonly ceiling: ClassificationLevel;
  readonly context: unknown;
  readonly receiptOrdinal?: number;
}

export interface SideQuestionOptions<Selection> {
  readonly messages?: MessageStore;
  readonly providers: LlmProviderRegistry;
  readonly context: (
    selection: Selection,
  ) => Promise<SideQuestionContext | undefined>;
  readonly approveOutput: (
    text: string,
    taint: ClassificationLevel,
    ceiling: ClassificationLevel,
  ) => Promise<boolean>;
  readonly approveInput: (
    text: string,
    taint: ClassificationLevel,
  ) => Promise<boolean>;
  readonly isCurrentOwner: (sessionId: string) => boolean;
}

export interface SideQuestionService<Selection = SideQuestionSelection> {
  history(
    selection: Selection,
    pinReceipt?: (ordinal: number) => void,
  ): Promise<readonly SideQuestionEntry[]>;
  ask(
    selection: Selection,
    question: string,
    signal: AbortSignal,
    pinReceipt?: (ordinal: number) => void,
  ): Promise<SideQuestionEntry>;
}
