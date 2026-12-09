import type { JevQuestions, JevResponse, JevState } from "fast-jev-compaction";

export type AskSystemOne = (
  state: JevState,
  questions: JevQuestions,
  current?: () => boolean,
) => Promise<JevResponse>;

export interface SystemOneProvider {
  readonly allowedClassifications?: readonly import("./classification.ts").ClassificationLevel[];
  readonly name: string;
  readonly model: string;
  ask(
    state: JevState,
    questions: JevQuestions,
    signal?: AbortSignal,
    sessionId?: string,
    current?: () => boolean,
  ): Promise<JevResponse>;
}
