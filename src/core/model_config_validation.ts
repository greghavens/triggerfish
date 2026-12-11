/**
 * Validation for the `models` section of a Triggerfish configuration.
 *
 * Covers the primary model, provider connections and their configured models,
 * generation connections, System One, public compaction and per-classification
 * model routing. Each check returns the first error in a fixed order.
 * @module
 */

import type { Result } from "./config_types.ts";
import { validateGenerationConnections } from "./generation_config.ts";
import {
  isCatalogPriceSnapshot,
  isProviderOAuthConfig,
  modelInventoryURL,
  validModelId,
} from "./model_connection_config.ts";
import { isModelProfileName } from "./model_profile_selection.ts";

/** Whether a config value is a mapping (non-null, non-array object). */
export function modelRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Validate the `models` section of a parsed config.
 *
 * The caller must already have confirmed that `models` is a non-null object.
 *
 * @param models - The `models` mapping from the parsed config.
 * @returns Result indicating validity or the first model validation error.
 */
export function validateModelsConfig(
  models: Record<string, unknown>,
): Result<void, string> {
  const primaryResult = validatePrimaryModel(models);
  if (!primaryResult.ok) return primaryResult;

  const connectionError = validateModelConnections(models.providers) ??
    validateGenerationConnections(models);
  if (connectionError) return { ok: false, error: connectionError };

  const systemOneError = validateSystemOneModel(models.system_one);
  if (systemOneError) return { ok: false, error: systemOneError };

  const compactionError = validatePublicCompactionModel(
    models.public_compaction_model,
  );
  if (compactionError) return { ok: false, error: compactionError };

  return validateClassificationModels(models);
}

/** Validate the models.primary field (string or structured object). */
function validatePrimaryModel(
  models: Record<string, unknown>,
): Result<void, string> {
  if (typeof models.primary === "string") {
    if (models.primary.length === 0) {
      return { ok: false, error: "models.primary must not be empty" };
    }
  } else if (typeof models.primary === "object" && models.primary !== null) {
    const primary = models.primary as Record<string, unknown>;
    const error = validateStructuredPrimaryModel(primary);
    if (error) return { ok: false, error };
  } else {
    return {
      ok: false,
      error:
        "models.primary must be a string or object with provider and model",
    };
  }
  return { ok: true, value: undefined };
}

function validateStructuredPrimaryModel(
  primary: Record<string, unknown>,
): string | undefined {
  if (typeof primary.provider !== "string" || primary.provider.length === 0) {
    return "Missing required field: models.primary.provider";
  }
  if (
    primary.variant !== undefined &&
    (typeof primary.variant !== "string" || !primary.variant.trim())
  ) {
    return "models.primary.variant must be a non-empty string";
  }
  // The Triggerfish Gateway selects models internally; the agent does not
  // send a model field. All other providers require an explicit model.
  if (primary.provider !== "triggerfish") {
    if (typeof primary.model !== "string" || primary.model.length === 0) {
      return "Missing required field: models.primary.model";
    }
  }
  return undefined;
}

function validateModelConnections(providers: unknown): string | undefined {
  if (providers === undefined) return;
  if (!modelRecord(providers)) return "models.providers must be an object";
  for (const [provider, entry] of Object.entries(providers)) {
    const path = `models.providers.${provider}`;
    if (!isModelProfileName(provider) || !modelRecord(entry)) {
      return `Invalid provider entry: ${path}`;
    }
    const error = validateProviderAccount(path, entry) ??
      validateProviderSettings(path, entry) ??
      validateConfiguredModels(path, entry);
    if (error) return error;
  }
}

function validateProviderAccount(
  path: string,
  entry: Record<string, unknown>,
): string | undefined {
  if (
    entry.catalogProvider !== undefined &&
    !isModelProfileName(entry.catalogProvider)
  ) {
    return `${path}.catalogProvider must be a provider ID`;
  }
  if (entry.oauth !== undefined && !isProviderOAuthConfig(entry.oauth)) {
    return `${path}.oauth must describe a registered HTTPS device application`;
  }
  if (
    entry.account !== undefined && entry.account !== "chatgpt" &&
    entry.account !== "copilot"
  ) {
    return `${path}.account must select a supported account connection`;
  }
  if (entry.account === "chatgpt" && entry.oauth !== undefined) {
    return `${path}.account uses the built-in ChatGPT authorization flow`;
  }
  if (
    entry.account === "copilot" && isProviderOAuthConfig(entry.oauth) &&
    (entry.oauth.deviceUrl !== "https://github.com/login/device/code" ||
      entry.oauth.tokenUrl !== "https://github.com/login/oauth/access_token" ||
      entry.oauth.audience !== "https://api.github.com")
  ) {
    return `${path}.oauth must point to the legacy GitHub authorization endpoints`;
  }
  return undefined;
}

function validateProviderSettings(
  path: string,
  entry: Record<string, unknown>,
): string | undefined {
  if (entry.modelsURL !== undefined && !modelInventoryURL(entry.modelsURL)) {
    return `${path}.modelsURL must be an HTTPS or loopback HTTP URL`;
  }
  if (entry.model !== undefined && !validModelId(entry.model)) {
    return `${path}.model must be a model ID`;
  }
  if (entry.package !== undefined && !validModelId(entry.package)) {
    return `${path}.package must be a provider package name`;
  }
  if (
    entry.env !== undefined && (!Array.isArray(entry.env) ||
      !entry.env.every((name) =>
        typeof name === "string" && /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(name)
      ))
  ) {
    return `${path}.env must be a list of environment variable names`;
  }
  if (entry.settings !== undefined && !modelRecord(entry.settings)) {
    return `${path}.settings must be an object`;
  }
  return undefined;
}

function validateConfiguredModels(
  path: string,
  entry: Record<string, unknown>,
): string | undefined {
  if (entry.models === undefined) return undefined;
  if (!modelRecord(entry.models)) return `${path}.models must be an object`;
  for (const [id, model] of Object.entries(entry.models)) {
    const error = validateConfiguredModel(`${path}.models.${id}`, id, model);
    if (error) return error;
  }
  return undefined;
}

function validateConfiguredModel(
  modelPath: string,
  id: string,
  model: unknown,
): string | undefined {
  if (
    !validModelId(id) || !modelRecord(model) ||
    (model.modelID !== undefined && !validModelId(model.modelID)) ||
    (model.package !== undefined && !validModelId(model.package)) ||
    (model.settings !== undefined && !modelRecord(model.settings))
  ) {
    return `Invalid model entry: ${modelPath}`;
  }
  if (model.catalogPrice !== undefined && !isCatalogPriceSnapshot(model.catalogPrice)) {
    return `${modelPath}.catalogPrice is invalid`;
  }
  if (
    model.variants !== undefined &&
    (!modelRecord(model.variants) ||
      Object.entries(model.variants).some(([name, variant]) =>
        invalidModelVariant(name, variant)
      ))
  ) return `${modelPath}.variants is invalid`;
  for (const limit of ["contextWindow", "maxTokens"]) {
    const value = model[limit];
    if (
      value !== undefined && (typeof value !== "number" ||
        !Number.isSafeInteger(value) || value <= 0)
    ) {
      return `${modelPath}.${limit} must be a positive integer`;
    }
  }
  return undefined;
}

function invalidModelVariant(name: string, variant: unknown): boolean {
  return !isModelProfileName(name) || !modelRecord(variant) ||
    Object.keys(variant).some((field) =>
      !["contextWindow", "maxTokens", "temperature", "providerOptions"]
        .includes(field)
    ) ||
    (variant.contextWindow !== undefined &&
      (typeof variant.contextWindow !== "number" ||
        !Number.isSafeInteger(variant.contextWindow) ||
        variant.contextWindow <= 0)) ||
    (variant.providerOptions !== undefined &&
      !modelRecord(variant.providerOptions)) ||
    (variant.maxTokens !== undefined &&
      (typeof variant.maxTokens !== "number" ||
        !Number.isSafeInteger(variant.maxTokens) ||
        variant.maxTokens <= 0)) ||
    (variant.temperature !== undefined &&
      (typeof variant.temperature !== "number" ||
        !Number.isFinite(variant.temperature) ||
        variant.temperature < 0 || variant.temperature > 2));
}

function validateSystemOneModel(systemOne: unknown): string | undefined {
  if (
    systemOne !== undefined && (!modelRecord(systemOne) ||
      (systemOne.enabled !== undefined &&
        typeof systemOne.enabled !== "boolean") ||
      (systemOne.model !== undefined && !validModelId(systemOne.model)) ||
      (systemOne.provider !== undefined &&
        !isModelProfileName(systemOne.provider)))
  ) {
    return "Invalid models.system_one provider, model or enabled setting";
  }
  return undefined;
}

function validatePublicCompactionModel(
  compaction: unknown,
): string | undefined {
  if (
    compaction !== undefined && (!modelRecord(compaction) ||
      !isModelProfileName(compaction.provider) ||
      !validModelId(compaction.model))
  ) {
    return "models.public_compaction_model requires a provider and model ID";
  }
  return undefined;
}

/** Validate the optional models.classification_models block. */
function validateClassificationModels(
  models: Record<string, unknown>,
): Result<void, string> {
  if (
    models.classification_models === undefined ||
    models.classification_models === null
  ) {
    return { ok: true, value: undefined };
  }

  if (typeof models.classification_models !== "object") {
    return {
      ok: false,
      error: "models.classification_models must be an object",
    };
  }
  const validLevels = new Set([
    "RESTRICTED",
    "CONFIDENTIAL",
    "INTERNAL",
    "PUBLIC",
  ]);
  const classModels = models.classification_models as Record<string, unknown>;
  for (const [level, ref] of Object.entries(classModels)) {
    const error = validateClassificationModel(validLevels, level, ref);
    if (error) return { ok: false, error };
  }
  return { ok: true, value: undefined };
}

function validateClassificationModel(
  validLevels: ReadonlySet<string>,
  level: string,
  ref: unknown,
): string | undefined {
  if (!validLevels.has(level)) {
    return `models.classification_models: invalid classification level "${level}"`;
  }
  if (typeof ref !== "object" || ref === null) {
    return `models.classification_models.${level} must be an object with provider and model`;
  }
  const entry = ref as Record<string, unknown>;
  if (typeof entry.provider !== "string" || entry.provider.length === 0) {
    return `models.classification_models.${level}: missing required field "provider"`;
  }
  if (typeof entry.model !== "string" || entry.model.length === 0) {
    return `models.classification_models.${level}: missing required field "model"`;
  }
  return undefined;
}
