import { gatewayPresets } from "../agent/providers/gateway_presets.ts";
import { gatewayPackage } from "../agent/providers/gateway_packages.ts";
import {
  type ModelConnectionConfig,
  validModelId,
} from "../core/model_connection_config.ts";
import { isModelProfileName } from "../core/model_profile_selection.ts";

interface CatalogEndpoint {
  readonly api?: string;
  readonly npm?: string;
  readonly shape?: string;
}

interface CatalogModel {
  readonly name?: string;
  readonly id?: string;
  readonly status?: string;
  readonly type?: string;
  readonly tool_call?: boolean;
  readonly provider?: CatalogEndpoint;
  readonly limit?: { readonly context?: number; readonly output?: number };
}

interface CatalogProvider extends CatalogEndpoint {
  readonly name?: string;
  readonly models?: Record<string, CatalogModel>;
}

function publicEndpoint(value: unknown): string | undefined {
  const url = typeof value === "string" && !value.includes("${")
    ? URL.parse(value)
    : null;
  if (
    url?.protocol === "https:" && !url.username && !url.password && !url.hash
  ) return url.href;
}

function parseCatalogModel(
  provider: string,
  base: CatalogProvider,
  id: string,
  model: CatalogModel,
) {
  if (
    !validModelId(id) || model.status === "deprecated" ||
    (model.type && model.type !== "chat") ||
    (provider === "gitlab" && !id.startsWith("duo-chat-"))
  ) return;
  const preset = gatewayPresets.get(provider);
  const npm = model.provider?.npm ?? base.npm;
  const baseURL = publicEndpoint(model.provider?.api ?? base.api) ??
    preset?.baseURL;
  let packageName = npm && gatewayPackage(npm) ? npm : preset?.package;
  if (!packageName && baseURL) packageName = "openai-compatible";
  if (!packageName || preset?.account) return;
  if (model.provider?.shape === "completions") {
    if (packageName === "@ai-sdk/openai") packageName = "openai/chat";
    if (packageName === "@ai-sdk/azure") packageName = "azure/chat";
  }
  const needsEndpoint = !baseURL && packageName.endsWith("openai-compatible");
  const limit = model.limit;
  const positive = (n: number | undefined) => Number.isSafeInteger(n) && n! > 0;
  const route: ModelConnectionConfig = {
    ...(validModelId(model.id) && model.id !== id && { modelID: model.id }),
    package: packageName,
    settings: {
      ...(baseURL && { baseURL }),
      ...(model.tool_call === false && { tools: false }),
    },
    ...(positive(limit?.context) && { contextWindow: limit?.context }),
    ...(positive(limit?.output) && { maxTokens: limit?.output }),
  };
  return {
    id,
    label: typeof model.name === "string" ? model.name : id,
    route,
    needsEndpoint,
  };
}

/** Read public catalog metadata for interactive setup. */
export async function loadGatewayCatalog() {
  const response = await fetch("https://models.dev/api.json", {
    signal: AbortSignal.timeout(12_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Model catalog unavailable.");
  const data = await response.json() as Record<string, CatalogProvider>;
  return Object.entries(data).flatMap(([id, provider]) => {
    if (!isModelProfileName(id) || !provider?.models) return [];
    const models = Object.entries(provider.models).flatMap(([name, model]) => {
      const supported = model && parseCatalogModel(id, provider, name, model);
      return supported ? [supported] : [];
    });
    return models.length
      ? [{
        id,
        label: typeof provider.name === "string" ? provider.name : id,
        models,
      }]
      : [];
  });
}
