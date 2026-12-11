/**
 * Parses catalog providers, supported transports, and model definitions.
 *
 * @module
 */

import { MAX_INVENTORY_MODELS } from "./inventory_json.ts";
import { gatewayPackage } from "./gateway_packages.ts";
import {
  type CatalogPriceSnapshot,
  type CatalogTokenRate,
  isCatalogPriceRoute,
  isCatalogPriceSnapshot,
  type ModelConnectionConfig,
  openAiWritesIncludedInInput,
  validModelId,
} from "../../core/model_connection_config.ts";
import { isModelProfileName } from "../../core/model_profile_selection.ts";
import { providerTokenCount, providerUsageRecord } from "./openai_compat.ts";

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
  readonly catalogPrice?: CatalogPriceSnapshot;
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

/** Keep only rate conditions that can be evaluated for an interactive text request. */
function catalogRates(value: unknown): {
  readonly rates: readonly CatalogTokenRate[];
  readonly declaresCacheWrite: boolean;
} | undefined {
  const cost = providerUsageRecord(value);
  const multipliers = cost?.multipliers;
  if (multipliers !== undefined &&
    (!Array.isArray(multipliers) || multipliers.length > 16 || multipliers.some((item) => {
      const when = providerUsageRecord(item?.when);
      const batch = providerUsageRecord(when?.batch);
      // The gateway uses synchronous inference endpoints, never batch jobs.
      return !when || Object.keys(when).length !== 1 || !batch ||
        Object.keys(batch).length !== 1 || batch.equals !== true;
    }))) return;

  const text = providerUsageRecord(cost?.text);
  const input = providerUsageRecord(text?.input);
  const output = providerUsageRecord(text?.output);
  const inputRate = providerTokenCount(input?.price);
  const outputRate = providerTokenCount(output?.price);
  const usd = (amount: unknown) => amount === undefined || amount === "USD";
  if (!input || !output || inputRate === undefined || outputRate === undefined ||
    ![cost?.currency, input.currency, output.currency,
      providerUsageRecord(input.cache)?.currency].every(usd) ||
    [input.unit, output.unit].some((unit) => unit !== undefined && unit !== "token") ||
    (input.cache !== undefined && !providerUsageRecord(input.cache))) return;

  const writeRate = (value: unknown) => {
    if (typeof value === "number") return providerTokenCount(value);
    const prices = Object.values(providerUsageRecord(value) ?? {});
    const same = providerTokenCount(prices[0]);
    return same !== undefined && prices.every((price) => price === same) ? same : undefined;
  };
  let declaresCacheWrite = false;
  const cacheRates = (value: unknown): Pick<CatalogTokenRate, "cacheRead" | "cacheWrite"> => {
    const cache = providerUsageRecord(value);
    const explicit = providerUsageRecord(cache?.explicit)?.write;
    if (cache && (Object.hasOwn(cache, "write") || Object.hasOwn(cache, "explicit"))) {
      declaresCacheWrite = true;
    }
    const write = writeRate(cache?.write ?? explicit);
    return {
      ...(cache && Object.hasOwn(cache, "read") && { cacheRead: providerTokenCount(cache.read) }),
      ...(cache && (Object.hasOwn(cache, "write") || explicit !== undefined) && {
        cacheWrite: cache.write !== undefined && explicit !== undefined && write !== writeRate(explicit)
          ? undefined
          : write,
      }),
    };
  };
  const base = { input: inputRate, output: outputRate, ...cacheRates(input.cache) };
  const tiers = new Map<number, Partial<CatalogTokenRate>>();
  for (const [side, price] of [["input", input], ["output", output]] as const) {
    if (price.overrides === undefined) continue;
    if (!Array.isArray(price.overrides) || price.overrides.length > 15) return;
    const thresholds = new Set<number>();
    for (const raw of price.overrides) {
      const override = providerUsageRecord(raw);
      const when = providerUsageRecord(override?.when);
      const context = providerUsageRecord(when?.context);
      if (!override || !when || Object.keys(when).length !== 1 || !context ||
        Object.keys(context).length !== 1 ||
        !Object.hasOwn(context, "gt") && !Object.hasOwn(context, "gte")) return;
      const bound = providerTokenCount(context.gt ?? context.gte);
      const minContext = bound === undefined ? NaN : bound + (Object.hasOwn(context, "gt") ? 1 : 0);
      const nextRate = providerTokenCount(override.price);
      if (!Number.isSafeInteger(minContext) || minContext < 1 || thresholds.has(minContext) ||
        (override.price !== undefined && nextRate === undefined) ||
        !usd(override.currency) || !usd(providerUsageRecord(override.cache)?.currency) ||
        (override.cache !== undefined && !providerUsageRecord(override.cache))) return;
      thresholds.add(minContext);
      tiers.set(minContext, {
        ...tiers.get(minContext),
        ...(nextRate !== undefined && { [side]: nextRate }),
        ...(side === "input" && cacheRates(override.cache)),
      });
    }
  }
  const rates: CatalogTokenRate[] = [base];
  for (const [minContext, changes] of [...tiers].sort(([a], [b]) => a - b)) {
    // An output-only tier must keep the earlier applicable input/cache prices.
    rates.push({ ...rates.at(-1)!, ...changes, minContext });
  }
  return { rates, declaresCacheWrite };
}

function parseModel(
  provider: string,
  id: string,
  model: SourceModel,
  observedAt: string,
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
    const priceEvidence = model.id === id && isCatalogPriceRoute(provider, pkg, baseURL)
      ? catalogRates(model.cost)
      : undefined;
    const price = {
      provider, model: id, package: pkg, endpoint: baseURL, observedAt,
      rates: priceEvidence?.rates,
      ...(provider === "openai" && priceEvidence && !priceEvidence.declaresCacheWrite &&
        openAiWritesIncludedInInput(id, pkg) && { cacheWritesIncludedInInput: true }),
    };
    return {
      id,
      ...(isCatalogPriceSnapshot(price) && { catalogPrice: price }),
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
  observedAt = new Date().toISOString(),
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
      const model = parseModel(id, modelID, value, observedAt);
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
