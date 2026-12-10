/**
 * Resolves catalog endpoints, deployment variables, and credential destinations.
 *
 * @module
 */

import { gatewayInventoryPreset } from "./gateway_inventory.ts";
import { gatewayPresets } from "./gateway_presets.ts";
import { type ProviderConnectionConfig } from "../../core/model_connection_config.ts";

import {
  catalogDefaultSettings,
  catalogDeploymentFields,
} from "./catalog_deployments.ts";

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

export function catalogTransport(
  provider: string,
  pkg: string,
  protocol: string,
) {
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

export function catalogEndpoint(value: string | undefined) {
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
