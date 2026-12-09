import { MAX_INVENTORY_MODELS, readInventoryJson } from "./inventory_json.ts";
import { gatewayInventoryPreset } from "./gateway_inventory.ts";
import { gatewayPresets } from "./gateway_presets.ts";
import { gatewayPackage } from "./gateway_packages.ts";
import {
  type ModelConnectionConfig,
  type ProviderConnectionConfig,
  validModelId,
} from "../../core/model_connection_config.ts";
import { isModelProfileName } from "../../core/model_profile_selection.ts";

export interface CatalogModel {
  readonly id: string;
  readonly label: string;
  readonly route: ModelConnectionConfig;
  readonly endpointTemplate?: string;
}

export interface CatalogProvider {
  readonly id: string;
  readonly label: string;
  readonly env: readonly string[];
  readonly models: ReadonlyMap<string, CatalogModel>;
}

interface SourceAPI {
  readonly base_url?: string;
  readonly sdk?: { readonly aisdk?: string; readonly opencodeai?: string };
  readonly compatibility?: {
    readonly reasoning_field?: string;
    readonly max_tokens_field?: string;
    readonly media_input?: string;
  };
}

interface SourceModel {
  readonly id?: string;
  readonly name?: string;
  readonly status?: string;
  readonly type?: string;
  readonly modalities?: { readonly output?: readonly string[] };
  readonly capabilities?: { readonly tools?: { readonly supported?: boolean } };
  readonly api?: Readonly<Record<string, SourceAPI>>;
  readonly recommended_api?: string;
  readonly cost?: {
    readonly text?: {
      readonly input?: { readonly price?: number };
      readonly output?: { readonly price?: number };
    };
  };
  readonly limit?: { readonly context?: number; readonly output?: number };
}

const catalogURL =
  "https://models.opencode.ai/experimental/v2.0/api.json?type=chat";
const ttl = 30 * 60_000;
const credentialOverrides = new Map<string, readonly string[]>([
  ["amazon-bedrock", ["AWS_BEARER_TOKEN_BEDROCK"]],
  ["azure", ["AZURE_API_KEY", "AZURE_COGNITIVE_SERVICES_API_KEY"]],
  ["cloudflare-ai-gateway", ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_API_KEY"]],
  ["cloudflare-workers-ai", [
    "CLOUDFLARE_API_KEY",
    "CLOUDFLARE_WORKERS_AI_TOKEN",
    "CLOUDFLARE_API_TOKEN",
  ]],
  ["databricks", ["DATABRICKS_TOKEN"]],
  ["github-copilot", ["COPILOT_GITHUB_TOKEN"]],
  ["google-vertex", []],
  ["infomaniak", ["INFOMANIAK_API_KEY"]],
  ["neon", ["NEON_AI_GATEWAY_TOKEN"]],
  ["sap-ai-core", []],
  ["snowflake-cortex", ["SNOWFLAKE_CORTEX_TOKEN", "SNOWFLAKE_CORTEX_PAT"]],
  ["watsonx", ["WATSONX_AI_APIKEY"]],
]);

// A feed can describe a protocol. Authority to read a credential or choose its
// recipient comes from installed defaults or an endpoint the operator entered.
const officialCatalogURLs = new Map([
  ["github-copilot", "https://api.githubcopilot.com"],
  ["openrouter", "https://openrouter.ai/api/v1"],
  ["opencode", "https://opencode.ai/zen/v1"],
  ["vercel", "https://ai-gateway.vercel.sh/v1"],
]);

export function catalogDefaultURL(id: string) {
  return officialCatalogURLs.get(id) ?? gatewayPresets.get(id)?.baseURL ??
    gatewayInventoryPreset(id)?.baseURL;
}

export function catalogCredentialNames(id: string) {
  return credentialOverrides.get(id) ?? gatewayPresets.get(id)?.env ??
    gatewayInventoryPreset(id)?.env ?? [];
}

export function requiresGatewayBaseURL(pkg: string) {
  return pkg === "openai-compatible" || pkg === "openai-compatible-responses" ||
    pkg.endsWith("/openai-compatible") ||
    pkg.includes("compatible/responses") ||
    pkg.includes("anthropic-compatible");
}

function nativeCatalogPackage(provider: string, pkg: string): boolean {
  if (provider === "claude-agent" || provider === "chatgpt") return false;
  const short = pkg.replace(/^@opencode\/ai\/providers\/|^@ai-sdk\//, "");
  return !requiresGatewayBaseURL(pkg) && (
    short === provider || short.startsWith(provider + "/") ||
    (provider === "openrouter" && pkg === "@openrouter/ai-sdk-provider") ||
    (provider === "gitlab" && pkg === "gitlab-ai-provider") ||
    (provider === "sap-ai-core" && pkg === "@jerome-benoit/sap-ai-provider") ||
    (provider === "watsonx" && pkg === "watsonx-ai-provider")
  );
}

function catalogTransport(provider: string, pkg: string, protocol: string) {
  if (nativeCatalogPackage(provider, pkg) || requiresGatewayBaseURL(pkg)) {
    return pkg;
  }
  // Gateways often advertise a native SDK for a wire-compatible API. Use
  // its compatible transport so the SDK cannot silently consume native auth.
  if (protocol === "messages" || protocol === "anthropic-messages") {
    return "@opencode/ai/providers/anthropic-compatible";
  }
  if (protocol === "responses") {
    return "@opencode/ai/providers/openai-compatible/responses";
  }
  if (protocol === "chat-completions") {
    return "@opencode/ai/providers/openai-compatible";
  }
}

export function catalogIdentity(
  config: ProviderConnectionConfig,
  name: string,
  model: string,
) {
  if (config.catalogProvider) return config.catalogProvider;
  // Previous catalog connections persisted env and a per-model SDK.
  const route = config.models?.[model];
  if (!config.env || !route?.package || !route.settings) return;
  if (
    config.env.includes("COPILOT_GITHUB_TOKEN") &&
    typeof route.settings.baseURL === "string" &&
    URL.parse(route.settings.baseURL)?.origin ===
      "https://api.githubcopilot.com"
  ) return "github-copilot";
  return name;
}

/** Compare the actual destination and tenant of a saved or proposed model. */
export function modelCredentialDestination(
  name: string,
  connection: ProviderConnectionConfig,
  model?: string,
) {
  const id = connection.catalogProvider ?? name;
  const entry = model ? connection.models?.[model] : undefined;
  const settings = {
    ...catalogDefaultSettings(id),
    ...connection.settings,
    ...entry?.settings,
  };
  const base = settings.baseURL ?? connection.endpoint ?? catalogDefaultURL(id);
  const origin = typeof base === "string" ? URL.parse(base)?.origin : undefined;
  const deployment = catalogDeploymentFields(id).map(({ key }) => {
    const value = settings[key];
    if (value === undefined || value === "") return null;
    if (typeof value !== "string") throw Error("Invalid deployment setting.");
    if (key === "instanceUrl") {
      const endpoint = catalogEndpoint(value);
      if (!endpoint || new URL(endpoint).protocol !== "https:") {
        throw Error("Invalid deployment URL.");
      }
      return new URL(endpoint).origin;
    }
    if (!/^[a-zA-Z0-9_.-]+$/.test(value)) {
      throw Error("Invalid deployment identifier.");
    }
    return value;
  });
  // The SDK's native defaults remain bound to its own provider when it
  // derives the URL from project, region or other local deployment settings.
  return JSON.stringify([origin ?? id, ...deployment]);
}

export function validateCatalogCredentialReuse(
  name: string,
  previous: ProviderConnectionConfig | undefined,
  next: ProviderConnectionConfig,
  model: string,
  suppliedKey: boolean,
) {
  const target = modelCredentialDestination(name, next, model);
  if (
    previous?.apiKey && !suppliedKey &&
    modelCredentialDestination(name, previous, previous.model) !== target
  ) {
    throw Error("Enter the credential for the selected model endpoint.");
  }
  for (const retained of Object.keys(next.models ?? {})) {
    if (modelCredentialDestination(name, next, retained) !== target) {
      throw Error(
        "Use a separate connection for models with different credential destinations.",
      );
    }
  }
}

export function catalogEndpointPolicy(
  provider: string,
  pkg: string,
  value: unknown,
  authorized: unknown,
) {
  const defaultURL = catalogDefaultURL(provider);
  const origin = typeof value === "string"
    ? URL.parse(value)?.origin
    : undefined;
  const official = defaultURL ? URL.parse(defaultURL)?.origin : undefined;
  const local = typeof authorized === "string"
    ? catalogEndpoint(authorized)
    : undefined;
  const native = nativeCatalogPackage(provider, pkg);
  if (!native && !requiresGatewayBaseURL(pkg)) {
    throw new Error("Choose a compatible transport for this catalog provider.");
  }
  if (
    typeof value === "string" && (!catalogEndpoint(value) ||
      !(origin === official || local && origin === new URL(local).origin))
  ) {
    throw new Error(
      "Enter the API base URL to authorize this catalog endpoint.",
    );
  }
  if (!value && !native) {
    throw new Error("Enter the API base URL for this deployment.");
  }
  // Cloud SDKs can use ambient credentials outside the API-key path. Keep
  // these adapters on their installed deployment endpoints.
  if (
    value && catalogDeploymentFields(provider).length && native &&
    origin !== official
  ) {
    throw new Error(
      "Use the provider deployment settings for this connection.",
    );
  }
  return {
    origin,
    ambient: !value && native || !!official && origin === official,
  };
}

function catalogEndpoint(value: string | undefined) {
  if (!value || typeof value !== "string" || value.includes("${")) return;
  const url = URL.parse(value);
  if (
    url && !url.username && !url.password && !url.hash && !url.search &&
    (url.protocol === "https:" || (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  ) {
    return url.href;
  }
}

function sdkPackage(api: SourceAPI, protocol: string) {
  const { opencodeai, aisdk } = api.sdk ?? {};
  if (typeof opencodeai === "string" && gatewayPackage(opencodeai)) {
    return opencodeai;
  }
  if (aisdk === "@ai-sdk/openai-compatible" && protocol === "responses") {
    return "openai-compatible/responses";
  }
  if (aisdk === "@ai-sdk/openai" && protocol === "chat-completions") {
    return "openai/chat";
  }
  if (aisdk === "@ai-sdk/azure" && protocol === "chat-completions") {
    return "azure/chat";
  }
  if (typeof aisdk === "string" && gatewayPackage(aisdk)) return aisdk;
}

function usesDeploymentSettings(provider: string, pkg: string) {
  return (provider === "azure" &&
    pkg.startsWith("@opencode/ai/providers/azure/")) ||
    (provider === "google-vertex" &&
      pkg.startsWith("@opencode/ai/providers/google-vertex/")) ||
    (provider === "amazon-bedrock" &&
      pkg.startsWith("@opencode/ai/providers/amazon-bedrock")) ||
    (provider === "cloudflare-ai-gateway" &&
      pkg === "@opencode/ai/providers/cloudflare-ai-gateway") ||
    (provider === "cloudflare-workers-ai" &&
      pkg === "@opencode/ai/providers/cloudflare-workers-ai") ||
    provider === "watsonx" || provider === "sap-ai-core" ||
    provider === "gitlab";
}

function parseModel(
  provider: string,
  id: string,
  model: SourceModel,
): CatalogModel | undefined {
  if (
    !validModelId(id) || !model || model.type !== "chat" ||
    model.status === "deprecated" ||
    !model.modalities?.output?.includes("text") ||
    (provider === "gitlab" && !id.startsWith("duo-chat-")) ||
    (provider === "github-copilot" && id === "gpt-5-chat-latest")
  ) return;
  const apis = Object.entries(model.api ?? {});
  if (provider !== "google-vertex") {
    const preferred = apis.findIndex(([protocol]) =>
      protocol === model.recommended_api
    );
    if (preferred > 0) apis.unshift(apis.splice(preferred, 1)[0]);
  }
  for (const [protocol, api] of apis) {
    if (!api || typeof api !== "object") continue;
    const advertised = sdkPackage(api, protocol);
    const pkg = advertised && catalogTransport(provider, advertised, protocol);
    if (!pkg) continue;
    const endpoint = usesDeploymentSettings(provider, pkg)
      ? undefined
      : api.base_url;
    const baseURL = catalogEndpoint(endpoint);
    const { reasoning_field, max_tokens_field, media_input } =
      api.compatibility ?? {};
    const compatibility = {
      ...(typeof reasoning_field === "string" &&
        { reasoningField: reasoning_field }),
      ...(max_tokens_field === "max_tokens" ||
          max_tokens_field === "max_completion_tokens"
        ? { maxTokensField: max_tokens_field }
        : {}),
      ...(media_input === "root" || media_input === "content"
        ? { mediaInput: media_input }
        : {}),
    };
    const positive = (n: number | undefined) =>
      Number.isSafeInteger(n) && n! > 0;
    const free = provider === "opencode" &&
      baseURL?.startsWith("https://opencode.ai/") &&
      model.cost?.text?.input?.price === 0 &&
      model.cost?.text?.output?.price === 0;
    return {
      id,
      label: validModelId(model.name) ? model.name : id,
      route: {
        ...(validModelId(model.id) && model.id !== id && { modelID: model.id }),
        package: pkg,
        settings: {
          ...(baseURL && { baseURL }),
          ...(free && { defaultApiKey: "public" }),
          ...(Object.keys(compatibility).length && { compatibility }),
          ...(model.capabilities?.tools?.supported === false &&
            { tools: false }),
        },
        ...(positive(model.limit?.context) &&
          { contextWindow: model.limit?.context }),
        ...(positive(model.limit?.output) &&
          { maxTokens: model.limit?.output }),
      },
      ...(typeof endpoint === "string" && endpoint.includes("${") &&
        { endpointTemplate: endpoint }),
    };
  }
}

/** Parse the same model-specific API choices advertised to OpenCode. */
export function parseGatewayCatalog(
  data: unknown,
): ReadonlyMap<string, CatalogProvider> {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("Invalid model catalog.");
  }
  const providers = new Map<string, CatalogProvider>();
  for (const [id, raw] of Object.entries(data)) {
    if (
      !isModelProfileName(id) || id === "triggerfish" || !raw ||
      typeof raw !== "object"
    ) continue;
    const provider = raw as {
      name?: string;
      env?: string[];
      models?: Record<string, SourceModel>;
    };
    const models = new Map<string, CatalogModel>();
    for (const [modelID, value] of Object.entries(provider.models ?? {})) {
      const model = parseModel(id, modelID, value);
      if (model) models.set(modelID, model);
      if (models.size >= MAX_INVENTORY_MODELS) break;
    }
    if (!models.size) continue;
    providers.set(id, {
      id,
      label: validModelId(provider.name) ? provider.name : id,
      env: catalogCredentialNames(id),
      models,
    });
    if (providers.size >= 512) break;
  }
  return providers;
}

let cached:
  | { expires: number; value: ReadonlyMap<string, CatalogProvider> }
  | undefined;
let refreshing: Promise<ReadonlyMap<string, CatalogProvider>> | undefined;

export function loadGatewayCatalog(): Promise<
  ReadonlyMap<string, CatalogProvider>
> {
  if (cached && cached.expires > Date.now()) {
    return Promise.resolve(cached.value);
  }
  return refreshing ??= (async () => {
    const response = await fetch(catalogURL, {
      signal: AbortSignal.timeout(8_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Model catalog unavailable.");
    }
    const value = parseGatewayCatalog(await readInventoryJson(response, 32 * 1024 * 1024));
    if (!value.size) throw new Error("Model catalog is empty.");
    cached = { value, expires: Date.now() + ttl };
    return value;
  })().catch((error) => {
    if (cached) return cached.value;
    throw error;
  }).finally(() => refreshing = undefined);
}

// Only expand known deployment locations, never arbitrary environment variables from the feed.
const deploymentVariables = new Map<string, ReadonlySet<string>>([
  ["azure", new Set(["AZURE_RESOURCE_NAME"])],
  ["cloudflare-workers-ai", new Set(["CLOUDFLARE_ACCOUNT_ID"])],
  ["databricks", new Set(["DATABRICKS_HOST"])],
  ["infomaniak", new Set(["INFOMANIAK_PRODUCT_ID"])],
  ["neon", new Set(["NEON_AI_GATEWAY_BASE_URL"])],
  ["snowflake-cortex", new Set(["SNOWFLAKE_ACCOUNT"])],
]);

export function resolveCatalogEndpoint(
  provider: string,
  template?: string,
  settings?: Readonly<Record<string, unknown>>,
) {
  if (!template) return;
  const allowed = deploymentVariables.get(provider);
  return catalogEndpoint(
    template.replace(/\$\{([A-Z_0-9]+)\}/g, (token, name: string) => {
      if (!allowed?.has(name)) return token;
      const value = name === "AZURE_RESOURCE_NAME" &&
          typeof settings?.resourceName === "string"
        ? settings.resourceName
        : Deno.env.get(name);
      if (name === "NEON_AI_GATEWAY_BASE_URL") {
        return catalogEndpoint(value)?.replace(/\/$/, "") ?? token;
      }
      if (name === "DATABRICKS_HOST") {
        return catalogEndpoint(
          "https://" + (value ?? "").replace(/^https?:\/\//, ""),
        )?.replace(/^https:\/\//, "").replace(/\/$/, "") ?? token;
      }
      return value && /^[a-zA-Z0-9_-]+$/.test(value) ? value : token;
    }),
  );
}

export function catalogConnection(
  provider: CatalogProvider,
  model: CatalogModel,
  endpoint?: string,
  settings?: Readonly<Record<string, unknown>>,
): ProviderConnectionConfig {
  const route = model.route;
  const pkg = route.package!;
  const official = catalogDefaultURL(provider.id);
  const suggested = route.settings?.baseURL ??
    resolveCatalogEndpoint(provider.id, model.endpointTemplate, settings);
  const known = typeof suggested === "string" && official &&
    URL.parse(suggested)?.origin === URL.parse(official)?.origin;
  // A native adapter can use its locally supplied default independently of the
  // feed. For other endpoints the wizard must have obtained an operator choice.
  const baseURL = endpoint ?? (known ? suggested : undefined) ??
    (requiresGatewayBaseURL(pkg) ? official : undefined);
  catalogEndpointPolicy(provider.id, pkg, baseURL, endpoint);
  const { baseURL: _suggested, defaultApiKey, ...modelSettings } =
    route.settings ?? {};
  return {
    catalogProvider: provider.id,
    env: catalogCredentialNames(provider.id),
    settings: { ...settings, ...(endpoint && { baseURL: endpoint }) },
    models: {
      [model.id]: {
        ...route,
        settings: {
          ...modelSettings,
          ...(baseURL && { baseURL }),
          ...(!endpoint && defaultApiKey === "public" && { defaultApiKey }),
        },
      },
    },
  };
}

export function catalogDefaultSettings(
  provider: string,
): Record<string, unknown> {
  switch (provider) {
    case "azure":
      return {
        resourceName: Deno.env.get("AZURE_RESOURCE_NAME") ??
          Deno.env.get("AZURE_COGNITIVE_SERVICES_RESOURCE_NAME"),
      };
    case "cloudflare-ai-gateway":
    case "cloudflare-workers-ai":
      return {
        accountId: Deno.env.get("CLOUDFLARE_ACCOUNT_ID"),
        gatewayId: Deno.env.get("CLOUDFLARE_GATEWAY_ID"),
      };
    default:
      return {};
  }
}

export function catalogDeploymentFields(provider: string) {
  switch (provider) {
    case "amazon-bedrock":
      return [{ key: "region", label: "AWS region" }];
    case "azure":
      return [{ key: "resourceName", label: "Azure resource name" }];
    case "cloudflare-ai-gateway":
      return [
        { key: "accountId", label: "Cloudflare account ID" },
        { key: "gatewayId", label: "Cloudflare gateway ID" },
      ];
    case "cloudflare-workers-ai":
      return [{ key: "accountId", label: "Cloudflare account ID" }];
    case "google-vertex":
      return [
        { key: "project", label: "Google Cloud project" },
        { key: "location", label: "Google Cloud location" },
      ];
    case "gitlab":
      return [{ key: "instanceUrl", label: "GitLab instance URL" }];
    case "sap-ai-core":
      return [
        { key: "resourceGroup", label: "SAP AI Core resource group" },
        { key: "deploymentId", label: "SAP deployment ID" },
      ];
    case "watsonx":
      return [{ key: "projectId", label: "IBM watsonx project ID" }];
    default:
      return [];
  }
}
