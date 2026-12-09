import { codingNamePattern, isCodingProject } from "./coding_config.ts";
/**
 * Triggerfish configuration loading, validation, and secret resolution.
 *
 * Provides the TriggerFishConfig interface along with loadConfig,
 * enforceConfig, and loadConfigWithSecrets helpers.
 * @module
 */

import { parse as parseYaml } from "@std/yaml";
import { validateGenerationConnections } from "./generation_config.ts";
import { validPlannerHeartbeatSeconds } from "./evidence_task_progression.ts";
import {
  isProviderOAuthConfig,
  retiredCopilotConnection,
  modelInventoryURL,
  validModelId,
} from "./model_connection_config.ts";
import { isModelProfileName } from "./model_profile_selection.ts";
import { resolveConfigSecrets } from "./secrets/resolver.ts";
import type { SecretStore } from "./secrets/keychain/keychain.ts";

// Re-export all types so existing importers continue to work
export type {
  Err,
  Ok,
  PluginConfigEntry,
  Result,
  TriggerFishConfig,
} from "./config_types.ts";
import {
  MAX_SENTINEL_ASSESSMENT_CONCURRENCY,
  scheduledObservationGrantSource,
  selectSentinelDelegatedObservationRead,
  selectSentinelScheduledObservationRead,
  selectSentinelTeamObservationRead,
  sentinelOutputLanguages,
} from "./config_types.ts";
import type { Err, Result, TriggerFishConfig } from "./config_types.ts";

/**
 * Load and parse a triggerfish YAML configuration file.
 *
 * @param path - Absolute path to the YAML file.
 * @returns Result with parsed config or error string.
 */
export function loadConfig(path: string): Result<TriggerFishConfig, string> {
  const source = readConfigSource(path);
  return source.ok ? parseConfigSource(source.value) : source;
}

function readConfigSource(path: string): Result<string, string> {
  try {
    const raw = new TextDecoder("utf-8", { ignoreBOM: true }).decode(
      Deno.readFileSync(path),
    );
    return { ok: true, value: raw };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to load config: ${message}` };
  }
}

function parseConfigSource(raw: string): Result<TriggerFishConfig, string> {
  try {
    const parsed = parseYaml(raw);

    if (typeof parsed !== "object" || parsed === null) {
      return { ok: false, error: "Config file did not parse to an object" };
    }

    const validation = enforceConfig(parsed as Record<string, unknown>);
    if (!validation.ok) {
      return validation as Err<string>;
    }

    return { ok: true, value: parsed as unknown as TriggerFishConfig };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: `Failed to load config: ${message}` };
  }
}

/**
 * Validate a parsed config object has all required fields.
 *
 * @param obj - Parsed object to validate.
 * @returns Result indicating validity or the first validation error.
 */
export function enforceConfig(
  obj: Record<string, unknown>,
): Result<void, string> {
  if (
    obj.coding_projects !== undefined &&
    (!modelRecord(obj.coding_projects) ||
      Object.entries(obj.coding_projects).some(
        ([name, project]) =>
          !codingNamePattern.test(name) || !isCodingProject(project),
      ))
  ) return { ok: false, error: "Invalid coding_projects configuration." };

  if (typeof obj.models !== "object" || obj.models === null) {
    return { ok: false, error: "Missing required field: models" };
  }

  const models = obj.models as Record<string, unknown>;
  const primaryResult = validatePrimaryModel(models);
  if (!primaryResult.ok) return primaryResult;

  const connectionError = validateModelConnections(models.providers) ??
    validateGenerationConnections(models);
  if (connectionError) return { ok: false, error: connectionError };

  const systemOne = models.system_one;
  if (systemOne !== undefined && (!modelRecord(systemOne) ||
    (systemOne.enabled !== undefined && typeof systemOne.enabled !== "boolean") ||
    (systemOne.model !== undefined && !validModelId(systemOne.model)) ||
    (systemOne.provider !== undefined && !isModelProfileName(systemOne.provider)))) {
    return {ok: false, error: "Invalid models.system_one provider, model or enabled setting"};
  }

  if (modelRecord(systemOne) && systemOne.allowed_classifications !== undefined) {
    const levels = systemOne.allowed_classifications;
    if (!Array.isArray(levels) || levels.length > 4 || new Set(levels).size !== levels.length ||
      !levels.every(level => ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].includes(level)) ||
      (levels.some(level => level !== "PUBLIC") && !systemOne.provider)) {
      return { ok: false, error: "System One classification grants require an explicit provider and valid, distinct levels." };
    }
  }
  const compaction = models.public_compaction_model;
  if (
    compaction !== undefined && (!modelRecord(compaction) ||
      !isModelProfileName(compaction.provider) ||
      !validModelId(compaction.model))
  ) {
    return {
      ok: false,
      error: "models.public_compaction_model requires a provider and model ID",
    };
  }

  const classResult = validateClassificationModels(models);
  if (!classResult.ok) return classResult;

  const sentinel = obj.sentinel as Record<string, unknown> | undefined;
  const allowModelAccess = sentinel?.allow_model_access;
  if (allowModelAccess !== undefined && typeof allowModelAccess !== "boolean") {
    return {
      ok: false,
      error: "sentinel.allow_model_access must be a boolean",
    };
  }

  const outputLanguage = sentinel?.output_language;
  const notifyIncidentIncreases = sentinel?.notify_incident_increases;
  if (
    notifyIncidentIncreases !== undefined &&
    typeof notifyIncidentIncreases !== "boolean"
  ) {
    return {
      ok: false,
      error: "sentinel.notify_incident_increases must be a boolean",
    };
  }

  if (
    outputLanguage !== undefined &&
    !sentinelOutputLanguages.some((language) => language === outputLanguage)
  ) {
    return {
      ok: false,
      error: "sentinel.output_language must be en, es, ko, zh, or ja",
    };
  }

  const modelWorkerLimit = sentinel?.model_worker_limit;
  if (
    modelWorkerLimit !== undefined &&
    (typeof modelWorkerLimit !== "number" ||
      !Number.isSafeInteger(modelWorkerLimit) || modelWorkerLimit < 1)
  ) {
    return {
      ok: false,
      error: "sentinel.model_worker_limit must be a positive safe integer",
    };
  }
  const assessmentConcurrency = sentinel?.assessment_concurrency;
  if (
    assessmentConcurrency !== undefined &&
    (typeof assessmentConcurrency !== "number" ||
      !Number.isSafeInteger(assessmentConcurrency) ||
      assessmentConcurrency < 1 ||
      assessmentConcurrency > MAX_SENTINEL_ASSESSMENT_CONCURRENCY)
  ) {
    return {
      ok: false,
      error: "sentinel.assessment_concurrency must be an integer from 1 to 12",
    };
  }
  const plannerHeartbeat = sentinel?.planner_heartbeat_seconds;
  if (
    plannerHeartbeat !== undefined &&
    !validPlannerHeartbeatSeconds(plannerHeartbeat)
  ) {
    return {
      ok: false,
      error:
        "sentinel.planner_heartbeat_seconds must be an integer from 600 to 86400",
    };
  }
  const modelAllowlists = sentinel?.model_profile_allowlists;
  if (
    modelAllowlists !== undefined &&
    (!modelAllowlists || typeof modelAllowlists !== "object" ||
      Array.isArray(modelAllowlists) ||
      Object.entries(modelAllowlists).some(([level, providers]) =>
        !["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].includes(level) ||
        !Array.isArray(providers) || providers.length > 10 ||
        !providers.every(isModelProfileName) ||
        new Set(providers).size !== providers.length
      ))
  ) {
    return {
      ok: false,
      error:
        "sentinel.model_profile_allowlists must contain unique provider names by classification",
    };
  }
  const workflowReads = sentinel?.github_workflow_reads;
  if (
    workflowReads !== undefined &&
    !validSentinelGitHubReads(workflowReads, "workflow_id")
  ) {
    return {
      ok: false,
      error:
        "sentinel.github_workflow_reads must contain unique case and asset mappings to exact GitHub repository workflows",
    };
  }
  const visibilityReads = sentinel?.github_repository_visibility_reads;
  if (
    visibilityReads !== undefined &&
    !validSentinelGitHubReads(visibilityReads, "repository_id")
  ) {
    return {
      ok: false,
      error:
        "sentinel.github_repository_visibility_reads must contain unique case and asset mappings to exact GitHub repository IDs",
    };
  }

  const observationReads = sentinel?.scheduled_observation_reads;
  if (
    observationReads !== undefined &&
    (!Array.isArray(observationReads) || observationReads.length > 64 ||
      !observationReads.every((grant) => {
        const source = scheduledObservationGrantSource(grant);
        return source &&
          selectSentinelScheduledObservationRead(observationReads, source);
      }))
  ) {
    return {
      ok: false,
      error:
        "sentinel.scheduled_observation_reads must contain unique cron, trigger, or webhook source grants to exact saved observations",
    };
  }

  const delegatedReads = sentinel?.delegated_observation_reads;
  if (
    delegatedReads !== undefined &&
    (!Array.isArray(delegatedReads) || delegatedReads.length > 64 ||
      !delegatedReads.every((grant) =>
        selectSentinelDelegatedObservationRead(delegatedReads, {
          parentSessionId: grant?.parent_session_id,
          executionId: grant?.execution_id,
        })
      ))
  ) {
    return {
      ok: false,
      error:
        "sentinel.delegated_observation_reads must contain unique parent session and execution UUID grants to exact saved observations",
    };
  }

  const teamReads = sentinel?.team_observation_reads;
  if (
    teamReads !== undefined &&
    (!Array.isArray(teamReads) || teamReads.length > 64 ||
      !teamReads.every((grant) =>
        selectSentinelTeamObservationRead(teamReads, {
          ownerSessionId: grant?.owner_session_id,
          teamId: grant?.team_id,
          memberSessionId: grant?.member_session_id,
          deliveryId: grant?.delivery_id,
        })
      ))
  ) {
    return {
      ok: false,
      error:
        "sentinel.team_observation_reads must contain unique owner, team, member and delivery UUID grants to exact saved observations",
    };
  }

  const web = obj.web as Record<string, unknown> | undefined;
  const domains = web?.domains as Record<string, unknown> | undefined;
  const containment = domains?.sentinel_containment;
  if (containment !== undefined && typeof containment !== "boolean") {
    return {
      ok: false,
      error: "web.domains.sentinel_containment must be a boolean",
    };
  }

  const networkError = validateNetworkConfig(obj.network);
  if (networkError) return { ok: false, error: networkError };

  return { ok: true, value: undefined };
}

/** Validate the optional network.egress (Tor transport) section. */
function validateNetworkConfig(network: unknown): string | undefined {
  if (network === undefined) return undefined;
  if (!modelRecord(network)) return "network must be a mapping";
  const egress = network.egress;
  if (egress === undefined) return undefined;
  if (!modelRecord(egress)) return "network.egress must be a mapping";
  const mode = egress.mode;
  if (
    mode !== undefined && mode !== "direct" && mode !== "tor"
  ) {
    return 'network.egress.mode must be "direct" or "tor"';
  }
  const tor = egress.tor;
  if (tor === undefined) return undefined;
  if (!modelRecord(tor)) return "network.egress.tor must be a mapping";
  for (const key of ["managed", "fail_closed"] as const) {
    const value = tor[key];
    if (value !== undefined && typeof value !== "boolean") {
      return `network.egress.tor.${key} must be a boolean`;
    }
  }
  for (
    const key of ["socks_port", "control_port"] as const
  ) {
    const value = tor[key];
    if (value === undefined) continue;
    if (
      typeof value !== "number" || !Number.isInteger(value) ||
      value < 1 || value > 65535
    ) {
      return `network.egress.tor.${key} must be a port number`;
    }
  }
  const timeout = tor.bootstrap_timeout_ms;
  if (timeout !== undefined) {
    if (
      typeof timeout !== "number" || !Number.isInteger(timeout) ||
      timeout < 1000 || timeout > 600_000
    ) {
      return "network.egress.tor.bootstrap_timeout_ms must be between 1000 and 600000";
    }
  }
  if (tor.binary !== undefined && typeof tor.binary !== "string") {
    return "network.egress.tor.binary must be a string";
  }
  return undefined;
}

function validSentinelGitHubReads(
  value: unknown,
  idField: "workflow_id" | "repository_id",
): boolean {
  if (!Array.isArray(value) || value.length > 64) return false;
  const scopes = new Set<string>();
  for (const record of value) {
    if (!record || typeof record !== "object" || Array.isArray(record)) {
      return false;
    }
    const { case: caseId, asset, owner, repo, [idField]: id } = record;
    if (
      (Object.keys(record).length !== 5 &&
        !(idField === "repository_id" && Object.keys(record).length === 6 &&
          Object.hasOwn(record, "dependency_review"))) ||
      (Object.hasOwn(record, "dependency_review") &&
        (idField !== "repository_id" ||
          !validDependencyPair(record.dependency_review))) ||
      typeof caseId !== "string" ||
      !/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/.test(caseId) ||
      typeof asset !== "string" || !asset.trim() || asset.length > 4096 ||
      asset.includes("\x00") ||
      typeof owner !== "string" ||
      !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(owner) ||
      typeof repo !== "string" || !/^[A-Za-z0-9_.-]{1,100}$/.test(repo) ||
      repo === "." || repo === ".." ||
      !Number.isSafeInteger(id) || id < 1
    ) return false;
    const scope = JSON.stringify([caseId, asset]);
    if (scopes.has(scope)) return false;
    scopes.add(scope);
  }
  return true;
}

function validDependencyPair(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const { base, head } = value as Record<string, unknown>;
  return Object.keys(value).length === 2 && typeof base === "string" &&
    typeof head === "string" && /^[a-f0-9]{40}$/.test(base) &&
    /^[a-f0-9]{40}$/.test(head) && base !== head;
}

function modelRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validateModelConnections(providers: unknown): string | undefined {
  if (providers === undefined) return;
  if (!modelRecord(providers)) return "models.providers must be an object";
  for (const [provider, entry] of Object.entries(providers)) {
    const path = `models.providers.${provider}`;
    if (!isModelProfileName(provider) || !modelRecord(entry)) {
      return `Invalid provider entry: ${path}`;
    }
    if (entry.catalogProvider !== undefined && !isModelProfileName(entry.catalogProvider)) {
      return `${path}.catalogProvider must be a provider ID`;
    }
    if (entry.oauth !== undefined && !isProviderOAuthConfig(entry.oauth)) {
      return `${path}.oauth must describe a registered HTTPS device application`;
    }
    if (entry.account !== undefined && entry.account !== "chatgpt" && entry.account !== "copilot") {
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
    if (entry.models === undefined) continue;
    if (!modelRecord(entry.models)) return `${path}.models must be an object`;
    for (const [id, model] of Object.entries(entry.models)) {
      const modelPath = `${path}.models.${id}`;
      if (
        !validModelId(id) || !modelRecord(model) ||
        (model.modelID !== undefined && !validModelId(model.modelID)) ||
        (model.package !== undefined && !validModelId(model.package)) ||
        (model.settings !== undefined && !modelRecord(model.settings))
      ) {
        return `Invalid model entry: ${modelPath}`;
      }
      if (
        model.variants !== undefined &&
        (!modelRecord(model.variants) ||
          Object.entries(model.variants).some(([name, variant]) =>
            !isModelProfileName(name) || !modelRecord(variant) ||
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
                variant.temperature < 0 || variant.temperature > 2))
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
    }
  }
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
    if (typeof primary.provider !== "string" || primary.provider.length === 0) {
      return {
        ok: false,
        error: "Missing required field: models.primary.provider",
      };
    }
    // The Triggerfish Gateway selects models internally; the agent does not
    // send a model field. All other providers require an explicit model.
    if (primary.variant !== undefined && (typeof primary.variant !== "string" || !primary.variant.trim())) {
      return { ok: false, error: "models.primary.variant must be a non-empty string" };
    }
    if (primary.provider !== "triggerfish") {
      if (typeof primary.model !== "string" || primary.model.length === 0) {
        return {
          ok: false,
          error: "Missing required field: models.primary.model",
        };
      }
    }
  } else {
    return {
      ok: false,
      error:
        "models.primary must be a string or object with provider and model",
    };
  }
  return { ok: true, value: undefined };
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
    if (!validLevels.has(level)) {
      return {
        ok: false,
        error:
          `models.classification_models: invalid classification level "${level}"`,
      };
    }
    if (typeof ref !== "object" || ref === null) {
      return {
        ok: false,
        error:
          `models.classification_models.${level} must be an object with provider and model`,
      };
    }
    const entry = ref as Record<string, unknown>;
    if (typeof entry.provider !== "string" || entry.provider.length === 0) {
      return {
        ok: false,
        error:
          `models.classification_models.${level}: missing required field "provider"`,
      };
    }
    if (typeof entry.model !== "string" || entry.model.length === 0) {
      return {
        ok: false,
        error:
          `models.classification_models.${level}: missing required field "model"`,
      };
    }
  }
  return { ok: true, value: undefined };
}

/** @deprecated Use enforceConfig instead */
export const validateConfig = enforceConfig;

/**
 * Load and parse a triggerfish YAML configuration file, resolving all
 * `secret:<key>` references from the OS keychain.
 *
 * @param path - Absolute path to the YAML file.
 * @param store - Secret store to resolve `secret:` references from.
 * @returns Result with parsed and secret-resolved config, or error string.
 */
export async function loadConfigWithSecrets(
  path: string,
  store: SecretStore,
): Promise<Result<TriggerFishConfig, string>> {
  const snapshot = await loadConfigSnapshotWithSecrets(path, store);
  return snapshot.ok ? { ok: true, value: snapshot.value.config } : snapshot;
}

/** Load the original YAML and its resolved configuration from a single read. */
export async function loadConfigSnapshotWithSecrets(
  path: string,
  store: SecretStore,
): Promise<Result<{ config: TriggerFishConfig; source: string }, string>> {
  const source = readConfigSource(path);
  if (!source.ok) return source;
  const raw = parseConfigSource(source.value);
  if (!raw.ok) {
    return raw;
  }

  const providers = raw.value.models.providers;
  const config = providers && Object.values(providers).some(entry => entry.account === "copilot")
    ? { ...raw.value, models: { ...raw.value.models, providers: Object.fromEntries(
      Object.entries(providers).map(([name, entry]) =>
        [name, entry.account === "copilot" ? retiredCopilotConnection(entry) : entry]),
    ) } }
    : raw.value;
  const resolved = await resolveConfigSecrets(config, store);
  if (!resolved.ok) {
    return { ok: false, error: resolved.error };
  }

  const validation = enforceConfig(resolved.value as Record<string, unknown>);
  if (!validation.ok) {
    return validation as Err<string>;
  }

  return {
    ok: true,
    value: { config: resolved.value as TriggerFishConfig, source: source.value },
  };
}
