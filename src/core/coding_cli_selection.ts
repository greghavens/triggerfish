/**
 * Parses the coding CLI agent and model selection.
 *
 * @module
 */

import type { ClassificationLevel } from "./types/classification.ts";

/** Installed coding assistants supported by Triggerfish subagents. */
export const codingCliAgents = [
  "claude-code",
  "codex-cli",
  "opencode",
] as const;

/** One model selection bound to a live owner assignment. */
export interface CodingCliSelection {
  readonly agent: typeof codingCliAgents[number];
  readonly backend?: string;
  readonly model?: string;
  readonly reasoning?: string;
  readonly classification: ClassificationLevel;
  readonly isCurrent: () => boolean;
}

/** Identify an installed coding CLI choice. */
export function isCodingCliAgent(
  value: unknown,
): value is CodingCliSelection["agent"] {
  return codingCliAgents.some((agent) => agent === value);
}

/** Parse run-specific overrides, leaving omitted options to the CLI's defaults. */
export function parseCodingCliSelection(
  agent: CodingCliSelection["agent"],
  { backend, model, reasoning }: {
    backend?: unknown;
    model?: unknown;
    reasoning?: unknown;
  },
): Omit<CodingCliSelection, "isCurrent" | "classification"> | undefined {
  if (
    (backend !== undefined &&
      (typeof backend !== "string" ||
        !/^[a-z\d][a-z\d_-]{0,63}$/i.test(backend))) ||
    (model !== undefined &&
      (typeof model !== "string" ||
        !/^[a-z\d][a-z\d._:/-]{0,255}$/i.test(model))) ||
    (reasoning !== undefined &&
      (typeof reasoning !== "string" ||
        !/^[a-z\d][a-z\d._-]{0,63}$/i.test(reasoning)))
  ) return;
  if (agent === "claude-code" && backend !== undefined) return;
  if (
    agent === "opencode" &&
    (model ? !backend && !model.includes("/") : !!reasoning || !!backend)
  ) return;
  return { agent, backend, model, reasoning };
}
