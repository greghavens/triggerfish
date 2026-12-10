/**
 * Provider configuration loader.
 *
 * Parses triggerfish.yaml provider config and instantiates the
 * appropriate LLM providers, registering them in the provider registry.
 *
 * @module
 */

import type { ModelProfileAllowlists } from "../../core/model_profile_selection.ts";
import type { LlmProvider, LlmProviderRegistry } from "../llm.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import { createLogger } from "../../core/logger/logger.ts";
import { createAnthropicProvider } from "./anthropic.ts";
import { createOpenAiProvider } from "./openai.ts";
import { createGoogleProvider } from "./google/mod.ts";
import { createLocalProvider } from "./local.ts";
import { createOpenRouterProvider } from "./openrouter/mod.ts";
import { createZenMuxProvider } from "./zenmux.ts";
import { createZaiProvider } from "./zai.ts";
import { createFireworksProvider } from "./fireworks.ts";
import { createTriggerfishProvider } from "./triggerfish.ts";
import type {
  ProviderConnectionConfig,
  ProviderConnections,
} from "../../core/model_connection_config.ts";
import { createGatewayProvider, usesGatewayTransport } from "./gateway.ts";
import { resolveSystemOne } from "./system_one.ts";
import { type RetryOptions, withRetry } from "./retry.ts";

/** Provider block from triggerfish.yaml. */
export type ProvidersConfig = ProviderConnections;

/** Explicit provider + model pair for the primary model. */
export interface PrimaryModelRef {
  readonly variant?: string;
  readonly provider: string;
  readonly model?: string;
}

/** Per-classification provider+model reference. */
export interface ClassificationModelRef {
  readonly provider: string;
  readonly model: string;
}

/** Full models section from triggerfish.yaml. */
export interface ModelsConfig {
  readonly primary: PrimaryModelRef;
  readonly live_route_allowlists?: ModelProfileAllowlists;
  readonly system_one?:
    import("../../core/model_connection_config.ts").SystemOneConfig;
  readonly public_compaction_model?: ClassificationModelRef;
  /** Optional vision model for describing images when the primary model lacks vision. */
  readonly vision?: string;
  /** Enable streaming responses from the LLM provider. Default: true. */
  readonly streaming?: boolean;
  readonly providers: ProvidersConfig;
  /**
   * Optional per-classification-level model overrides.
   * Unlisted levels fall back to `primary`.
   */
  readonly classification_models?: Readonly<
    Partial<Record<string, ClassificationModelRef>>
  >;
}

/**
 * Load providers from config and register them in the registry.
 *
 * Instantiates each configured provider and sets the default based
 * on models.primary.provider — the provider is explicit, no heuristics needed.
 *
 * @param modelsConfig - The models section from triggerfish.yaml
 * @param registry - The provider registry to populate
 */
export function loadProvidersFromConfig(
  modelsConfig: ModelsConfig,
  registry: LlmProviderRegistry,
  retryPolicy?: () => RetryOptions | undefined,
): void {
  const retryProvider = (provider: LlmProvider) =>
    withRetry(provider, retryPolicy);
  const log = createLogger("providers");
  const providers = modelsConfig.providers;

  registry.setSystemOne?.(resolveSystemOne(modelsConfig));

  for (const [name, connection] of Object.entries(providers ?? {})) {
    const defaultModel = (name === modelsConfig.primary.provider
      ? modelsConfig.primary.model
      : undefined) ??
      connection.model ?? Object.keys(connection.models ?? {})[0];
    const provider = createProviderByName(name, connection, defaultModel);
    if (!provider) {
      log.warn("Configured provider has no model", { provider: name });
      continue;
    }
    registry.register(retryProvider(provider));
    if (name === "triggerfish") {
      continue;
    }
    const models = new Set([
      ...Object.keys(connection.models ?? {}),
      ...(connection.model ? [connection.model] : []),
    ]);
    for (const model of models) {
      if (model === provider.model) {
        continue;
      }
      const alternate = createProviderByName(name, connection, model);
      if (alternate) {
        registry.registerModel?.(retryProvider(alternate));
      }
    }
  }

  // Set default provider directly from models.primary.provider
  const defaultProvider = modelsConfig.primary.provider;
  if (defaultProvider && registry.get(defaultProvider)) {
    registry.setDefault(
      defaultProvider,
      registry.get(defaultProvider)?.model,
      modelsConfig.primary.variant,
    );
    log.info("Primary provider set", {
      provider: defaultProvider,
      model: modelsConfig.primary.model,
    });
  } else {
    log.warn("Primary provider not found in registry", {
      provider: defaultProvider,
    });
  }

  registerClassificationOverrides(modelsConfig, registry, retryProvider);
  const compaction = modelsConfig.public_compaction_model;
  if (compaction) {
    const selected = registry.listModels?.().find((provider) =>
      provider.name === compaction.provider &&
      provider.model === compaction.model
    );
    if (!selected) {
      throw new Error(
        "The public compaction model must be a configured model.",
      );
    }
    if (
      !Object.hasOwn(modelsConfig.live_route_allowlists ?? {}, "PUBLIC") &&
      !Object.hasOwn(modelsConfig.classification_models ?? {}, "PUBLIC")
    ) {
      registry.setPublicCompactionModel?.(selected);
    }
  }
}

/**
 * Register the per-classification provider overrides. Fails closed: a route
 * to a provider that is not configured, or that cannot be created, throws
 * instead of silently falling back to the primary model. Startup and config
 * reload both load providers through here, so they reject the same configs.
 */
function registerClassificationOverrides(
  modelsConfig: ModelsConfig,
  registry: LlmProviderRegistry,
  retryProvider: (provider: LlmProvider) => LlmProvider,
): void {
  const routes = Object.entries(modelsConfig.classification_models ?? {});
  for (const [level, ref] of routes) {
    if (!ref) continue;
    registry.registerClassificationOverride(
      level as ClassificationLevel,
      retryProvider(createClassificationOverride(modelsConfig, level, ref)),
    );
    createLogger("providers").info("Classification model override registered", {
      operation: "registerClassificationOverrides",
      level,
      provider: ref.provider,
      model: ref.model,
    });
  }
}

/** Create one classification route's provider, or throw when it is unavailable. */
function createClassificationOverride(
  modelsConfig: ModelsConfig,
  level: string,
  ref: ClassificationModelRef,
): LlmProvider {
  const providers = modelsConfig.providers ?? {};
  const connection = Object.hasOwn(providers, ref.provider)
    ? providers[ref.provider]
    : undefined;
  const override = connection &&
    createProviderByName(ref.provider, connection, ref.model);
  if (override) return override;
  createLogger("providers").error(
    "Classification model route rejected: provider unavailable",
    {
      operation: "registerClassificationOverrides",
      level,
      provider: ref.provider,
      reason: connection ? "creation failed" : "not configured",
    },
  );
  throw new Error(`A configured provider is required for ${level}.`);
}

/**
 * Create a provider instance by name with a specific model override.
 *
 * Dispatches to the appropriate factory function based on provider name,
 * reusing credentials from the provider config block. Used for both
 * classification-level overrides and dedicated vision providers.
 */
export function createProviderByName(
  providerName: string,
  providerConfig: ProviderConnectionConfig,
  model?: string,
): LlmProvider | undefined {
  if (providerConfig.account === "copilot") {
    return createGatewayProvider(
      providerName,
      model ?? "copilot",
      providerConfig,
    );
  }
  const { apiKey, endpoint } = providerConfig;
  if (providerName === "triggerfish") {
    return createTriggerfishProvider(providerConfig);
  }
  if (model && usesGatewayTransport(providerName, providerConfig, model)) {
    return createGatewayProvider(providerName, model, providerConfig);
  }
  switch (providerName) {
    case "anthropic":
      return createAnthropicProvider({ model, apiKey });
    case "openai":
      return createOpenAiProvider({ model, apiKey });
    case "google":
      return createGoogleProvider({ model, apiKey });
  }
  if (!model) return;
  switch (providerName) {
    case "zai":
      return createZaiProvider({ model, apiKey });
    case "openrouter":
      return createOpenRouterProvider({ model, apiKey });
    case "zenmux":
      return createZenMuxProvider({ model, apiKey });
    case "ollama":
      return createLocalProvider({ model, endpoint });
    case "lmstudio":
      return createLocalProvider({
        name: "lmstudio",
        model,
        endpoint: endpoint ?? "http://localhost:1234",
      });
    case "fireworks":
      return createFireworksProvider({ model, apiKey });
  }
}

/**
 * Resolve the vision provider from config.
 *
 * Creates a dedicated LlmProvider configured with the vision model,
 * reusing credentials from the primary provider's config block.
 * Returns undefined if no vision model is configured.
 *
 * @param modelsConfig - The models section from triggerfish.yaml
 * @returns An LlmProvider for vision, or undefined
 */
export function resolveVisionProvider(
  modelsConfig: ModelsConfig,
): LlmProvider | undefined {
  if (!modelsConfig.vision) return undefined;

  const visionModel = modelsConfig.vision;
  const providerName = modelsConfig.primary.provider;

  // Look up the provider config block for credentials
  const providerConfig =
    Object.hasOwn(modelsConfig.providers ?? {}, providerName)
      ? modelsConfig.providers[providerName]
      : undefined;
  if (!providerConfig) return undefined;

  const provider = createProviderByName(
    providerName,
    providerConfig,
    visionModel,
  );
  return provider ? withRetry(provider) : undefined;
}

/**
 * Resolve the vision provider from the models section that is current when
 * called. A reloaded models section yields a new provider; the same section
 * keeps returning the same instance.
 *
 * @param currentModels - Returns the active models section
 * @returns A function returning the current vision provider, if configured
 */
export function createLiveVisionResolver(
  currentModels: () => ModelsConfig,
): () => LlmProvider | undefined {
  let resolvedFor: ModelsConfig | undefined;
  let provider: LlmProvider | undefined;
  return () => {
    const models = currentModels();
    if (models !== resolvedFor) {
      provider = resolveVisionProvider(models);
      resolvedFor = models;
    }
    return provider;
  };
}
