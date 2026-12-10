/**
 * Parses catalog providers, supported transports, and model definitions.
 *
 * @module
 */

import { MAX_INVENTORY_MODELS } from "./inventory_json.ts";
import { gatewayPackage } from "./gateway_packages.ts";
import {
  type ModelConnectionConfig,
  validModelId,
} from "../../core/model_connection_config.ts";
import { isModelProfileName } from "../../core/model_profile_selection.ts";

import {
  catalogCredentialNames,
  catalogEndpoint,
  catalogTransport,
} from "./catalog_endpoints.ts";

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
