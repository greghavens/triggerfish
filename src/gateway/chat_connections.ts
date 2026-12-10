/**
 * Parses chat provider connection requests and opens the selected connection.
 *
 * @module
 */

import { retireCopilotAccounts } from "./startup/retired_copilot.ts";
import {
  type ConnectionEntryType,
  type GuidedConnectionTarget,
  resolveGuidedConnectionTarget,
} from "./chat_connection_identity.ts";
import { modelCredentialDestination, validateCatalogCredentialReuse } from "../agent/providers/gateway_catalog.ts";
import { gatewayPackage } from "../agent/providers/gateway_packages.ts";
import { gatewayPresets } from "../agent/providers/gateway_presets.ts";
import {
  createGatewayProvider,
  verifyGatewayConnection,
} from "../agent/providers/gateway.ts";
import { withRetry } from "../agent/providers/retry.ts";
import { enforceConfig, type TriggerFishConfig } from "../core/config.ts";
import { readConfigYaml, writeConfigYaml } from "../core/config_io.ts";
import { modelInventoryURL, validModelId } from "../core/model_connection_config.ts";
import { readReviewedModelRetryPolicy } from "../core/model_monitor.ts";
import { isModelProfileName } from "../core/model_profile_selection.ts";
import type { SecretStore } from "../core/secrets/keychain/keychain.ts";
import type { LlmProviderRegistry, LlmUsage } from "../core/types/llm.ts";
import { dirname } from "@std/path";
import {
  checkTriggerfishGatewayLicense,
  createTriggerfishProvider,
} from "../agent/providers/triggerfish.ts";
import { resolveGatewayUrl } from "../dive/cloud_server.ts";
import type { ProviderConnectionConfig } from "../core/model_connection_config.ts";
import { loadConfigWithSecrets } from "../core/config.ts";

export interface ChatConnectionRequest {
  readonly name: string;
  readonly model?: string;
  readonly baseURL?: string;
  readonly catalog?: ProviderConnectionConfig;
  readonly guided?: boolean;
  /** Provider type for a new model entry saved under a model-derived name. */
  readonly entryType?: ConnectionEntryType;
  /** Reuse a matching saved entry without rewriting it. */
  readonly keepSaved?: boolean;
  /** Saved entry whose credential reference a new entry reuses. */
  readonly sharedKeyFrom?: string;
  readonly onVerified?: (usage: LlmUsage, elapsed: number) => void;
  /** Receives the saved entry name once the connection is written. */
  readonly onConnected?: (entry: string) => void;
}

export function parseChatConnection(content: string) {
  const [, name, model, flag, ...extra] = content.trim().split(/\s+/);
  if (
    !isModelProfileName(name) || !validModelId(model) ||
    name === "triggerfish" ||
    extra.length || (flag !== undefined && flag !== "--key") ||
    (!gatewayPresets.has(name) && !gatewayPackage(name))
  ) return;
  return { name, model, promptForKey: flag === "--key" };
}

/** Resolve a guided request to its own model entry before connecting. */
function resolveGuidedRequest(
  path: string,
  request: ChatConnectionRequest,
  key: string | undefined,
): ChatConnectionRequest {
  if (!request.guided) return request;
  const target = resolveGuidedConnectionTarget(savedConnections(path), {
    name: request.name,
    model: request.model,
    baseURL: request.baseURL,
    catalog: request.catalog,
    hasNewKey: key !== undefined,
  });
  return applyGuidedTarget(request, target);
}

/** The saved connections in the configuration file. */
function savedConnections(
  path: string,
): Record<string, ProviderConnectionConfig> {
  const parsed = readConfigYaml(path);
  if (!parsed.ok) throw new Error("Configuration unavailable.");
  const models = parsed.value.models as TriggerFishConfig["models"] | undefined;
  return (models?.providers ?? {}) as Record<string, ProviderConnectionConfig>;
}

/** The request rewritten to save under (or reuse) the resolved entry. */
function applyGuidedTarget(
  request: ChatConnectionRequest,
  target: GuidedConnectionTarget,
): ChatConnectionRequest {
  return {
    ...request,
    name: target.name,
    keepSaved: target.reuse,
    ...(target.sharedKeyFrom && { sharedKeyFrom: target.sharedKeyFrom }),
    ...(target.name !== request.name && !request.catalog && {
      baseURL: request.baseURL ?? gatewayPresets.get(request.name)?.baseURL,
    }),
    ...(target.entryType && { entryType: target.entryType }),
  };
}

/** The credential reference a new entry reuses from a saved entry, if any. */
function sharedCredentialRef(
  prior: ProviderConnectionConfig | undefined,
  providers: Readonly<Record<string, ProviderConnectionConfig>> | undefined,
  source: string | undefined,
): string | undefined {
  if (prior || !source || !Object.hasOwn(providers ?? {}, source)) return;
  const ref = providers?.[source]?.apiKey;
  return typeof ref === "string" && ref.startsWith("secret:") ? ref : undefined;
}

/**
 * Connect a model. A guided connect saves each model at its URL as its own
 * entry and never rewrites an existing entry's connection configuration.
 */
export function connectChatProvider(
  path: string,
  registry: LlmProviderRegistry,
  secrets: SecretStore,
  request: ChatConnectionRequest,
  key: string | undefined,
  current: () => boolean,
  signal?: AbortSignal,
): Promise<string> {
  return connectResolvedProvider(
    path,
    registry,
    secrets,
    { request: resolveGuidedRequest(path, request, key), key, current, signal },
  );
}

/** Inputs for {@link connectResolvedProvider} beyond the shared services. */
interface ResolvedConnectInputs {
  readonly request: ChatConnectionRequest;
  readonly key: string | undefined;
  readonly current: () => boolean;
  readonly signal?: AbortSignal;
}

async function connectResolvedProvider(
  path: string,
  registry: LlmProviderRegistry,
  secrets: SecretStore,
  { request, key, current, signal }: ResolvedConnectInputs,
): Promise<string> {
  const { name, model } = request;
  if (
    !isModelProfileName(name) ||
    (name !== "triggerfish" && !validModelId(model)) ||
    (name !== "triggerfish" && !gatewayPresets.has(name) &&
      !gatewayPackage(name) && !request.baseURL && !request.catalog &&
      !request.entryType)
  ) {
    throw new Error("Select a provider and model.");
  }
  const endpoint = modelInventoryURL(request.baseURL);
  if (
    request.baseURL &&
    (!endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
      endpoint.username || endpoint.password || endpoint.search ||
      endpoint.hash)
  ) {
    throw new Error("Enter a valid model API base URL.");
  }
  if (key && (key.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(key))) {
    throw new Error("Enter a valid credential.");
  }
  const read = () => {
    const parsed = readConfigYaml(path);
    if (!parsed.ok || !enforceConfig(parsed.value).ok) {
      throw new Error("Configuration unavailable.");
    }
    return parsed.value;
  };
  let snapshot = Deno.readTextFileSync(path);
  let config = read();
  const rawModels = config.models as TriggerFishConfig["models"];
  if (request.guided && rawModels.providers?.[name]?.account === "copilot") {
    await retireCopilotAccounts(path, secrets, current);
    snapshot = Deno.readTextFileSync(path);
    config = read();
  }
  const models = config.models as Record<string, unknown>;
  const providers = models.providers as
    | Record<string, ProviderConnectionConfig>
    | undefined;
  const savedConnection = Object.hasOwn(providers ?? {}, name)
    ? providers?.[name]
    : undefined;
  const prior = savedConnection?.account === "copilot" ? undefined : savedConnection;
  if (!request.guided && (prior || registry.get(name))) {
    return "That provider is already configured. Use /models or update the connection in triggerfish dive.";
  }
  if (!current()) return "The connection request expired.";
  const sharedRef = sharedCredentialRef(prior, providers, request.sharedKeyFrom);
  const loaded = prior || sharedRef
    ? await loadConfigWithSecrets(path, secrets)
    : undefined;
  if (loaded && !loaded.ok) {
    throw new Error("The saved model configuration could not be read.");
  }
  let storedLicense: string | undefined;
  if (name === "triggerfish" && !key) {
    const saved = await secrets.getSecret("cloud:licenseKey");
    if (saved.ok) storedLicense = saved.value || undefined;
    if (!storedLicense && !prior?.licenseKey) {
      throw new Error("Enter a Triggerfish Gateway license.");
    }
  }
  const existing = loaded?.value.models.providers[name];
  const sharedKey = sharedRef && request.sharedKeyFrom
    ? loaded?.value.models.providers[request.sharedKeyFrom]?.apiKey
    : undefined;
  const officialOpenRouter = name === "openrouter" && request.guided;
  const connectionSettings = (
    previous: ProviderConnectionConfig["settings"],
  ) => {
    if (officialOpenRouter) {
      const { headers: _headers, body: _body, apiKey: _key, ...rest } =
        previous ?? {};
      return { ...rest, baseURL: "https://openrouter.ai/api/v1" };
    }
    const { apiKey: previousSettingsKey, ...rest } = previous ?? {};
    return {
      ...rest,
      ...(!key && previousSettingsKey !== undefined && { apiKey: previousSettingsKey }),
      ...request.catalog?.settings,
      ...(endpoint && !request.catalog && { baseURL: endpoint.href }),
    };
  };
  const connectionModels = request.catalog?.models
    ? {
      ...(prior?.model && { [prior.model]: {} }),
      ...prior?.models,
      ...request.catalog.models,
    }
    : prior?.model && prior.model !== model
    ? { [prior.model]: {}, ...prior.models }
    : prior?.models;
  if (
    officialOpenRouter &&
    Object.values(connectionModels ?? {}).some((entry) =>
      entry.package || entry.settings?.baseURL || entry.settings?.headers ||
      entry.settings?.apiKey || entry.settings?.body
    )
  ) {
    throw Error(
      "The selected OpenRouter entries contain custom model transports.",
    );
  }
  const settings = connectionSettings(prior?.settings);
  const connection: ProviderConnectionConfig = {
    ...prior,
    ...(model && { model }),
    ...(request.catalog?.catalogProvider &&
      { catalogProvider: request.catalog.catalogProvider }),
    ...(request.catalog?.env && { env: request.catalog.env }),
    ...request.entryType,
    ...(connectionModels && { models: connectionModels }),
    // Explicit settings select the shared transport even for a legacy provider name.
    settings,
    ...(gatewayPresets.get(name)?.account &&
      { account: gatewayPresets.get(name)?.account }),
    ...(name !== "triggerfish" && key && { apiKey: key }),
    ...(name === "triggerfish" && {
      licenseKey: key ?? storedLicense ?? existing?.licenseKey,
      gatewayUrl: key || storedLicense
        ? resolveGatewayUrl((key ?? storedLicense)!)
        : existing?.gatewayUrl ?? resolveGatewayUrl(existing?.licenseKey ?? ""),
    }),
    ...(name === "openrouter" && {
      package: "openrouter",
      modelsURL: "https://openrouter.ai/api/v1/models/user",
    }),
  };
  if (name === "triggerfish" && !modelInventoryURL(connection.gatewayUrl)) {
    throw Error("Enter an HTTPS or loopback Triggerfish Gateway URL.");
  }
  if (name !== "triggerfish") {
    validateCatalogCredentialReuse(name, prior, connection, model!, !!key);
    const target = modelCredentialDestination(name, connection, model);
    const changedDestination = target !== modelCredentialDestination(
      name,
      prior ?? { ...request.entryType },
      prior?.model,
    );
    for (const entry of [undefined, ...Object.values(connection.models ?? {})]) {
      const base = entry?.settings?.baseURL ?? settings?.baseURL ?? connection.endpoint;
      if (base && !modelInventoryURL(base)) throw Error("Enter an HTTPS or loopback model API URL.");
      if (changedDestination && (prior?.oauth || entry?.settings?.apiKey || entry?.settings?.headers ||
        entry?.settings?.body || prior?.settings?.headers || prior?.settings?.body)) {
        throw Error("Use a separate connection for a new origin with custom authentication or headers.");
      }
      if (key && entry?.settings?.apiKey) throw Error("Remove model-specific credential overrides before rotating the connection key.");
    }
    if (changedDestination && !key && !sharedKey && (prior?.settings?.apiKey || prior?.env?.length ||
      (!request.catalog && gatewayPresets.get(request.entryType?.catalogProvider ?? name)?.env
        ?.length))) {
      throw Error("Enter a credential for the selected model endpoint.");
    }
  }
  const verified = {
    ...connection,
    apiKey: key ?? existing?.apiKey ?? sharedKey,
    settings: connectionSettings(existing?.settings),
  };
  const provider = name === "triggerfish"
    ? createTriggerfishProvider(connection)
    : createGatewayProvider(name, model!, verified);
  let checkedUsage: LlmUsage | undefined;
  const started = performance.now();
  if (name === "triggerfish") {
    const timeout = AbortSignal.timeout(12_000);
    const health = await checkTriggerfishGatewayLicense(
      connection,
      signal ? AbortSignal.any([signal, timeout]) : timeout,
    );
    if (health !== "authenticated") {
      throw new Error(
        health === "unauthorized"
          ? "Triggerfish Gateway did not accept the license."
          : "Triggerfish Gateway could not be reached.",
      );
    }
  } else if (connection.account !== "chatgpt") {
    checkedUsage = await verifyGatewayConnection(
      name,
      model!,
      verified,
      signal,
    );
  }
  if (!current()) return "The connection request expired.";

  const secretName = key
    ? `provider:${name}:${
      name === "triggerfish" ? "licenseKey" : "apiKey"
    }:${crypto.randomUUID()}`
    : undefined;
  if (key && secretName) {
    const result = await secrets.setSecret(secretName, key);
    if (!result.ok) throw new Error("Credential storage unavailable.");
  }

  const { licenseKey: _license, apiKey: _apiKey, ...configuration } =
    connection;
  const next = {
    ...config,
    models: {
      ...models,
      primary: { provider: name, ...(model && { model }) },
      providers: request.keepSaved ? providers : {
        ...providers,
        [name]: {
          ...configuration,
          ...(name === "triggerfish" && {
            licenseKey: secretName
              ? `secret:${secretName}`
              : storedLicense
              ? "secret:cloud:licenseKey"
              : prior?.licenseKey,
          }),
          ...(name !== "triggerfish" &&
            (secretName || prior?.apiKey || sharedRef) && {
            apiKey: secretName ? `secret:${secretName}` : prior?.apiKey ??
              sharedRef,
          }),
        },
      },
    },
  };
  const written = await writeConfigYaml(
    path,
    next,
    () => current() && Deno.readTextFileSync(path) === snapshot,
  );
  if (!written.ok) {
    if (secretName) await secrets.deleteSecret(secretName);
    if (request.guided) throw new Error("The connection could not be saved.");
    return "The connection could not be saved. Try again after checking the configuration.";
  }
  request.onConnected?.(name);
  registry.register(
    withRetry(provider, () => readReviewedModelRetryPolicy(dirname(path))),
  );
  registry.setDefault(name, provider.model);
  const oldRef = name === "triggerfish" ? prior?.licenseKey : prior?.apiKey;
  const ownerPrefix = `secret:provider:${name}:${name === "triggerfish" ? "licenseKey" : "apiKey"}`;
  if (secretName && typeof oldRef === "string" &&
    (oldRef === ownerPrefix || oldRef.startsWith(ownerPrefix + ":")) &&
    !JSON.stringify(read()).includes(JSON.stringify(oldRef))) {
    const retired = await secrets.deleteSecret(oldRef.slice(7));
    if (!retired.ok) throw Error("Connected with the new credential, but the previous credential could not be removed.");
  }
  if (checkedUsage) {
    request.onVerified?.(checkedUsage, performance.now() - started);
  }
  if (name === "triggerfish") return "Connected to Triggerfish Gateway.";
  return connection.account === "chatgpt"
    ? `Added ${name}/${model}. Continue with ChatGPT in Tidepool under Management → Models.`
    : `Connected ${name}/${model}.`;
}
