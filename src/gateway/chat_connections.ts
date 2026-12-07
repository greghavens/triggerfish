import { gatewayPackage } from "../agent/providers/gateway_packages.ts";
import { gatewayPresets } from "../agent/providers/gateway_presets.ts";
import {
  createGatewayProvider,
  verifyGatewayConnection,
} from "../agent/providers/gateway.ts";
import { withRetry } from "../agent/providers/retry.ts";
import { enforceConfig, type TriggerFishConfig } from "../core/config.ts";
import { readConfigYaml, writeConfigYaml } from "../core/config_io.ts";
import { validModelId } from "../core/model_connection_config.ts";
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
  readonly onVerified?: (usage: LlmUsage, elapsed: number) => void;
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

export async function connectChatProvider(
  path: string,
  registry: LlmProviderRegistry,
  secrets: SecretStore,
  request: ChatConnectionRequest,
  key: string | undefined,
  current: () => boolean,
  signal?: AbortSignal,
): Promise<string> {
  const { name, model } = request;
  if (
    !isModelProfileName(name) ||
    (name !== "triggerfish" && !validModelId(model)) ||
    (name !== "triggerfish" && !gatewayPresets.has(name) &&
      !gatewayPackage(name) && !request.baseURL && !request.catalog)
  ) {
    throw new Error("Select a provider and model.");
  }
  const endpoint = request.baseURL ? URL.parse(request.baseURL) : null;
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
  const snapshot = Deno.readTextFileSync(path);
  const config = read();
  const models = config.models as Record<string, unknown>;
  const providers = models.providers as
    | Record<string, ProviderConnectionConfig>
    | undefined;
  const prior = Object.hasOwn(providers ?? {}, name)
    ? providers?.[name]
    : undefined;
  if (!request.guided && (prior || registry.get(name))) {
    return "That provider is already configured. Use /models or update the connection in triggerfish dive.";
  }
  if (!current()) return "The connection request expired.";
  const loaded = prior ? await loadConfigWithSecrets(path, secrets) : undefined;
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
  const officialOpenRouter = name === "openrouter" && request.guided;
  if (
    officialOpenRouter &&
    Object.values(prior?.models ?? {}).some((entry) =>
      entry.package || entry.settings?.baseURL || entry.settings?.headers ||
      entry.settings?.apiKey || entry.settings?.body
    )
  ) {
    throw new Error(
      "The existing OpenRouter entry has custom model transports.",
    );
  }
  const connectionSettings = (
    previous: ProviderConnectionConfig["settings"],
  ) => {
    if (officialOpenRouter) {
      const { headers: _headers, body: _body, apiKey: _key, ...rest } =
        previous ?? {};
      return { ...rest, baseURL: "https://openrouter.ai/api/v1" };
    }
    return {
      ...previous,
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
    !key && prior?.apiKey && request.catalog &&
    connectionOrigin(prior, name, prior.model) !==
      connectionOrigin(request.catalog, name, model)
  ) {
    throw new Error("Enter the credential for the selected model endpoint.");
  }
  const settings = connectionSettings(prior?.settings);
  const connection: ProviderConnectionConfig = {
    ...prior,
    ...(model && { model }),
    ...(request.catalog?.env && { env: request.catalog.env }),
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
  const verified = {
    ...connection,
    apiKey: key ?? existing?.apiKey,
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
  const web = config.web as TriggerFishConfig["web"];
  const enableCloudSearch = name === "triggerfish" &&
    !web?.search?.provider && !web?.search?.api_key;
  const next = {
    ...config,
    ...(enableCloudSearch && {
      web: { ...web, search: { ...web?.search, provider: "cloud" } },
    }),
    models: {
      ...models,
      primary: { provider: name, ...(model && { model }) },
      providers: {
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
          ...(name !== "triggerfish" && (secretName || prior?.apiKey) &&
            { apiKey: secretName ? `secret:${secretName}` : prior?.apiKey }),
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
  registry.register(
    withRetry(provider, () => readReviewedModelRetryPolicy(dirname(path))),
  );
  registry.setDefault(name, provider.model);
  if (checkedUsage) {
    request.onVerified?.(checkedUsage, performance.now() - started);
  }
  if (name === "triggerfish") return "Connected to Triggerfish Gateway.";
  return connection.account === "chatgpt"
    ? `Added ${name}/${model}. Continue with ChatGPT in Tidepool under Management → Models.`
    : `Connected ${name}/${model}.`;
}

function connectionOrigin(
  connection: ProviderConnectionConfig,
  name: string,
  model?: string,
) {
  const endpoint =
    (model ? connection.models?.[model]?.settings?.baseURL : undefined) ??
      connection.settings?.baseURL ?? connection.endpoint ??
      gatewayPresets.get(name)?.baseURL;
  return typeof endpoint === "string" ? URL.parse(endpoint)?.origin : undefined;
}
