/** @module core/types/system_one */

import type { JevQuestions, JevResponse, JevState } from "fast-jev-compaction";

export type AskSystemOne = (
  state: JevState,
  questions: JevQuestions,
  current?: () => boolean,
) => Promise<JevResponse>;

export interface SystemOneProvider {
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
