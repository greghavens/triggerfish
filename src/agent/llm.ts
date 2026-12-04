/**
 * LLM provider abstraction for multi-provider support.
 *
 * Interfaces are defined in core/types/llm.ts and re-exported here.
 * This module provides the factory function for creating provider registries.
 *
 * @module
 */

export type {
  LlmCompletionResult,
  LlmMessage,
  LlmProvider,
  LlmProviderRegistry,
  LlmStreamChunk,
  LlmUsage,
} from "../core/types/llm.ts";

import type { LlmProvider, LlmProviderRegistry } from "../core/types/llm.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";

export interface EffectiveModelProfile {
  readonly classification: ClassificationLevel;
  readonly provider: string;
  readonly model?: string;
}

/** Report the same routes the orchestrator selects at each permitted taint. */
export function listEffectiveModelProfiles(
  registry: LlmProviderRegistry,
  ceiling: ClassificationLevel,
): readonly EffectiveModelProfile[] {
  try {
    registry = registry.snapshotForTurn?.() ?? registry;
  } catch {
    return [];
  }
  const levels = ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"] as const;
  return levels.flatMap((classification) => {
    if (!canFlowTo(classification, ceiling)) return [];
    const provider = registry.getForClassification(classification);
    if (!provider) return [];
    return [{
      classification,
      provider: provider.name,
      ...(provider.model !== undefined && { model: provider.model }),
    }];
  });
}

/**
 * Create a new LLM provider registry.
 *
 * @returns An empty LlmProviderRegistry ready for provider registration
 */
export function createProviderRegistry(): LlmProviderRegistry {
  let providers = new Map<string, LlmProvider>();
  let additionalModels = new Map<string, LlmProvider>();
  let classificationOverrides = new Map<string, LlmProvider>();
  let defaultName: string | undefined;
  let defaultModel: string | undefined;
  let defaultVariant: string | undefined;
  let systemOne: import("../core/types/system_one.ts").SystemOneProvider | undefined;
  let publicCompaction: LlmProvider | undefined;

  const registry: LlmProviderRegistry = {
    register(provider: LlmProvider): void {
      providers.set(provider.name, provider);
    },

    get(name: string): LlmProvider | undefined {
      return providers.get(name);
    },

    registerModel(provider) {
      additionalModels.set(
        JSON.stringify([provider.name, provider.model]),
        provider,
      );
    },

    listModels() {
      const models = new Map(additionalModels);
      for (const provider of providers.values()) {
        models.set(JSON.stringify([provider.name, provider.model]), provider);
      }
      return [...models.values()];
    },

    replaceConfiguration(replacement) {
      const members = replacement.listModels?.();
      const primary = replacement.getDefault();
      if (!members || !primary) {
        throw new Error("The model configuration has no default.");
      }
      const newProviders = new Map<string, LlmProvider>();
      const newModels = new Map<string, LlmProvider>();
      const newRoutes = new Map<string, LlmProvider>();
      for (const provider of members) {
        const configured = replacement.get(provider.name);
        if (configured) newProviders.set(provider.name, configured);
        if (provider !== configured) {
          newModels.set(
            JSON.stringify([provider.name, provider.model]),
            provider,
          );
        }
      }
      for (
        const level of [
          "PUBLIC",
          "INTERNAL",
          "CONFIDENTIAL",
          "RESTRICTED",
        ] as const
      ) {
        const provider = replacement.getClassificationOverride?.(level);
        if (provider) newRoutes.set(level, provider);
      }
      providers = newProviders;
      additionalModels = newModels;
      classificationOverrides = newRoutes;
      registry.setDefault(primary.name, primary.model, primary.variant);
      systemOne = replacement.getSystemOne?.();
      publicCompaction = replacement.getPublicCompactionModel?.();
    },

    snapshotForTurn(prior) {
      if (prior !== undefined) {
        throw new Error("The prior route is unavailable.");
      }
      const snapshot = createProviderRegistry();
      if (!registry.getDefault()) return registry;
      snapshot.replaceConfiguration?.(registry);
      return snapshot;
    },

    setDefault(name, model, variant): void {
      defaultName = name;
      defaultModel = model;
      defaultVariant = variant;
    },

    setSystemOne(provider) { systemOne = provider; },
    getSystemOne: () => systemOne,

    setPublicCompactionModel(provider) {
      publicCompaction = provider;
    },

    getPublicCompactionModel: () => publicCompaction,

    getDefault(): LlmProvider | undefined {
      if (defaultName === undefined) return undefined;
      const base = providers.get(defaultName);
      const selected =
        defaultModel === undefined || base?.model === defaultModel
          ? base
          : additionalModels.get(JSON.stringify([defaultName, defaultModel]));
      return defaultVariant ? selected?.forVariant?.(defaultVariant) : selected;
    },

    registerClassificationOverride(
      level: ClassificationLevel,
      provider: LlmProvider,
    ): void {
      classificationOverrides.set(level, provider);
    },

    getForClassification(level: ClassificationLevel): LlmProvider | undefined {
      return classificationOverrides.get(level) ?? this.getDefault();
    },
    getClassificationOverride(level) {
      return classificationOverrides.get(level);
    },
  };
  return registry;
}
