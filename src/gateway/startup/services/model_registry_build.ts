/**
 * Builds a provider registry from a models section through the same path
 * startup uses, so a reload creates exactly the providers a restart would.
 *
 * @module
 */

import { createProviderRegistry } from "../../../agent/llm.ts";
import { loadProvidersFromConfig } from "../../../agent/providers/config.ts";
import { monitorProviderRegistry } from "../../../agent/providers/monitoring.ts";
import type { RetryOptions } from "../../../agent/providers/retry.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";

/** Fail when a reviewed route allowlist names a provider the registry lacks. */
function requireReviewedProviders(
  models: TriggerFishConfig["models"],
  registry: LlmProviderRegistry,
): void {
  for (const names of Object.values(models.live_route_allowlists ?? {})) {
    const missing = names?.find((name) => !registry.get(name));
    if (missing !== undefined) {
      throw new Error(`Reviewed model provider is missing: ${missing}`);
    }
  }
}

/**
 * Load a models section into a registry and run the startup checks: every
 * provider reference (primary, classification routes, System One, public
 * compaction model, reviewed allowlists) must resolve to its own providers.
 */
function loadCheckedProviders(
  models: TriggerFishConfig["models"],
  registry: LlmProviderRegistry,
  retryPolicy?: () => RetryOptions | undefined,
): void {
  loadProvidersFromConfig(models, registry, retryPolicy);
  if (!registry.getDefault()) {
    throw new Error("A configured default model is required.");
  }
  requireReviewedProviders(models, registry);
}

/**
 * Check that a models section could start the gateway on its own, resolving
 * every provider reference against its own `providers` only. Throws the
 * startup error when it could not. Builds no monitored registry.
 */
export function validateModelsSection(
  models: TriggerFishConfig["models"],
): void {
  loadCheckedProviders(models, createProviderRegistry());
}

/**
 * Create and validate a provider registry for a models section. Throws when
 * the section has no usable default model or names a missing provider
 * (classification routes are checked by `loadProvidersFromConfig`).
 */
export function buildModelRegistry(
  baseDir: string,
  models: TriggerFishConfig["models"],
): LlmProviderRegistry {
  const next = monitorProviderRegistry(createProviderRegistry(), baseDir);
  loadCheckedProviders(models, next.registry, next.retryPolicy);
  return next.registry;
}
