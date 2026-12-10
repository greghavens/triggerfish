/**
 * Pins a model selection for a subagent.
 *
 * @module
 */

import { isOpenAiCodexModel } from "./openai_codex.ts";
import {
  isSelectedModelProfile,
  type ModelProfileAllowlistSource,
  selectedModelProvider,
} from "../../core/model_profile_selection.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import type { LlmProviderRegistry } from "../../core/types/llm.ts";

export type SubagentModel = "claude" | "codex";

export interface SubagentModelSelection {
  readonly agent: SubagentModel;
  readonly classification: ClassificationLevel;
  readonly isCurrent: () => boolean;
}

/** Give the delegated run exactly one approved model and no fallback. */
export function pinSubagentModel(
  registry: LlmProviderRegistry,
  selection: SubagentModelSelection,
  allowlists: ModelProfileAllowlistSource | undefined,
): LlmProviderRegistry {
  const name = selection.agent === "claude" ? "anthropic" : "openai";
  const provider = registry.get(name);
  const model = provider?.model;
  const matchesFamily = selection.agent === "claude"
    ? /^claude-/i.test(model ?? "")
    : isOpenAiCodexModel(model ?? "");
  const profile = { provider: name, model };
  const level = selection.classification;
  if (
    !provider || !matchesFamily || !isSelectedModelProfile(profile) ||
    !selection.isCurrent() ||
    selectedModelProvider(registry, profile, level, allowlists) !== provider
  ) {
    throw new Error(
      "The requested subagent model is unavailable at this classification.",
    );
  }

  const resolve = (classification: ClassificationLevel) =>
    classification === level && selection.isCurrent() &&
      selectedModelProvider(registry, profile, level, allowlists) === provider
      ? provider
      : undefined;
  return {
    ...registry,
    snapshotForTurn: undefined,
    requireExactClassification: true,
    getDefault: () => undefined,
    getForClassification: resolve,
    getClassificationOverride: resolve,
  };
}
