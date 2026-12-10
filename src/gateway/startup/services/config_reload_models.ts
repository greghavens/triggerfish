/**
 * The models slice of a configuration reload: diff the saved connections and
 * build the replacement provider registry before anything changes.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import { isDeepStrictEqual } from "node:util";
import { changedConfigKeys } from "./config_bus.ts";
import { buildModelRegistry } from "./model_registry_build.ts";

/** Names of saved connections added, removed or changed between two models sections. */
export function diffModelConnections(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
) {
  const before = active.providers ?? {};
  const after = next.providers ?? {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const name of [...names].sort()) {
    if (!Object.hasOwn(before, name)) added.push(name);
    else if (!Object.hasOwn(after, name)) removed.push(name);
    else if (!isDeepStrictEqual(before[name], after[name])) changed.push(name);
  }
  return { added, removed, changed };
}

/** A staged models change: validated, applied only on commit. */
export interface StagedModelsChange {
  /** Log fields naming what changed. Contains names only, never secrets. */
  readonly detail: Readonly<Record<string, unknown>>;
  /** Swap the live registry. Turns already in flight keep their snapshot. */
  commit(): void;
}

/** Log fields describing a models change by name. */
function describeModelsChange(
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): Record<string, unknown> {
  const changedKeys = changedConfigKeys(
    active as unknown as TriggerFishConfig,
    next as unknown as TriggerFishConfig,
  );
  return {
    ...diffModelConnections(active, next),
    changedSettings: changedKeys.filter((key) => key !== "providers"),
    primary: `${next.primary.provider}/${next.primary.model ?? ""}`,
    classificationLevels: Object.keys(next.classification_models ?? {}).sort(),
  };
}

/**
 * Build the provider registry for the new models section. Throws when the
 * section is invalid, which rejects the reload and keeps the active models.
 */
export function stageModelsChange(
  baseDir: string,
  registry: LlmProviderRegistry,
  active: TriggerFishConfig["models"],
  next: TriggerFishConfig["models"],
): StagedModelsChange {
  if (!registry.replaceConfiguration) {
    throw new Error("Models reload unavailable: registry cannot be replaced");
  }
  const replacement = takePrebuiltRegistry(registry, next) ??
    buildModelRegistry(baseDir, next);
  const replace = registry.replaceConfiguration.bind(registry);
  return {
    detail: describeModelsChange(active, next),
    commit: () => replace(replacement),
  };
}

/** A replacement registry already built (and checked) for a models section. */
interface PrebuiltRegistry {
  readonly models: TriggerFishConfig["models"];
  readonly replacement: LlmProviderRegistry;
}

const prebuilt = new WeakMap<LlmProviderRegistry, PrebuiltRegistry>();

/**
 * Offer a registry already built for `models`, so the models subscriber
 * swaps it in instead of building another one when that section is
 * published. Model management builds one to verify a credential first.
 */
export function offerPrebuiltRegistry(
  registry: LlmProviderRegistry,
  models: TriggerFishConfig["models"],
  replacement: LlmProviderRegistry,
): void {
  prebuilt.set(registry, { models, replacement });
}

/**
 * Take the offered registry when it was built for exactly `models`. Returns
 * undefined (and drops any stale offer) otherwise.
 */
export function takePrebuiltRegistry(
  registry: LlmProviderRegistry,
  models: TriggerFishConfig["models"],
): LlmProviderRegistry | undefined {
  const offer = prebuilt.get(registry);
  prebuilt.delete(registry);
  return offer && isDeepStrictEqual(offer.models, models)
    ? offer.replacement
    : undefined;
}
