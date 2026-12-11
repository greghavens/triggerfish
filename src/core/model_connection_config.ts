/** @module core/model_connection_config */

/** Typed decision model used by browser control, compaction and plugins. */
export interface SystemOneConfig {
  readonly enabled?: boolean;
  readonly provider?: string;
  readonly model?: string;
}

export interface ModelVariantConfig {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly providerOptions?: Readonly<Record<string, unknown>>;
}

/** Published USD-per-million-token text rates for one verified catalog route. */
export interface CatalogTokenRate {
  readonly minContext?: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export interface CatalogPriceSnapshot {
  readonly provider: "anthropic" | "openai";
  readonly model: string;
  readonly package: string;
  readonly endpoint: string;
  readonly observedAt: string;
  readonly rates: readonly CatalogTokenRate[];
  /** This exact route has no write surcharge and the catalog declares no write rate. */
  readonly cacheWritesIncludedInInput?: true;
}

/** The official native inference endpoint and protocol, never just an origin match. */
export function isCatalogPriceRoute(provider: unknown, pkg: unknown, endpoint: unknown): boolean {
  if (provider === "anthropic") {
    return endpoint === "https://api.anthropic.com/v1" &&
      (pkg === "anthropic" || pkg === "@opencode/ai/providers/anthropic");
  }
  return provider === "openai" && endpoint === "https://api.openai.com/v1" &&
    (pkg === "openai/chat" || pkg === "openai/responses" ||
      pkg === "@opencode/ai/providers/openai/chat" ||
      pkg === "@opencode/ai/providers/openai/responses");
}

/** Explicit older routes covered by OpenAI's no-additional-write-charge policy. */
export function openAiWritesIncludedInInput(model: unknown, pkg: unknown): boolean {
  return typeof pkg === "string" && (
    model === "gpt-5.2-pro" && pkg.endsWith("/responses") ||
    model === "gpt-5-search-api" && pkg.endsWith("/chat")
  );
}

export function isCatalogPriceSnapshot(value: unknown): value is CatalogPriceSnapshot {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<CatalogPriceSnapshot>;
  const rate = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return isCatalogPriceRoute(item.provider, item.package, item.endpoint) &&
    validModelId(item.model) && typeof item.observedAt === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(item.observedAt) &&
    Number.isFinite(Date.parse(item.observedAt)) &&
    Array.isArray(item.rates) && item.rates.length > 0 && item.rates.length <= 16 &&
    item.rates.every((price, index, all) =>
      !!price && typeof price === "object" &&
      (index === 0 ? price.minContext === undefined :
        Number.isSafeInteger(price.minContext) &&
        price.minContext > (all[index - 1].minContext ?? 0)) &&
      rate(price.input) && rate(price.output) &&
      (price.cacheRead === undefined || rate(price.cacheRead)) &&
      (price.cacheWrite === undefined || rate(price.cacheWrite))
    ) && (item.cacheWritesIncludedInInput === undefined ||
      item.cacheWritesIncludedInInput === true && item.provider === "openai" &&
      openAiWritesIncludedInInput(item.model, item.package) &&
      item.rates.every((price) => price.cacheWrite === undefined));
}

/** One operator-configured model exposed under a provider's local ID. */
export interface ModelConnectionConfig {
  readonly modelID?: string;
  readonly package?: string;
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly contextWindow?: number;
  readonly variants?: Readonly<Record<string, ModelVariantConfig>>;
  readonly maxTokens?: number;
  /** Dated rate evidence saved by the official catalog connection flow. */
  readonly catalogPrice?: CatalogPriceSnapshot;
}

/** Connection shared by the provider's configured models. */
export interface ProviderConnectionConfig {
  /** Original catalog provider, independent of the local connection name. */
  readonly catalogProvider?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly endpoint?: string;
  readonly gatewayUrl?: string;
  readonly oauth?: ProviderOAuthConfig;
  readonly account?: "chatgpt" | "copilot";
  readonly modelsURL?: string;
  readonly licenseKey?: string;
  readonly package?: string;
  readonly env?: readonly string[];
  readonly settings?: Readonly<Record<string, unknown>>;
  readonly models?: Readonly<Record<string, ModelConnectionConfig>>;
}

/** Preserve retired model selections without loading their former credentials or transports. */
export function retiredCopilotConnection(connection: ProviderConnectionConfig): ProviderConnectionConfig {
  return {
    account: "copilot",
    ...(connection.model && { model: connection.model }),
    ...(connection.models && { models: Object.fromEntries(Object.keys(connection.models).map(id => [id, {}])) }),
  };
}

export type ProviderConnections = Readonly<
  Record<string, ProviderConnectionConfig>
>;

export function validModelId(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value &&
    value.length > 0 && value.length <= 256 &&
    // deno-lint-ignore no-control-regex
    !/[\x00-\x1f\x7f]/.test(value);
}

/** Metadata for a registered OAuth device application. Tokens live in the keychain. */
export interface ProviderOAuthConfig {
  readonly audience: string;
  readonly resource?: string;
  readonly deviceUrl: string;
  readonly tokenUrl: string;
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly scope?: string;
}

export function isProviderOAuthConfig(
  value: unknown,
): value is ProviderOAuthConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Partial<ProviderOAuthConfig>;
  return [item.deviceUrl, item.tokenUrl].every((endpoint) => {
    const url = typeof endpoint === "string" ? URL.parse(endpoint) : null;
    return !!url && url.protocol === "https:" && !url.username &&
      !url.password && !url.hash;
  }) && typeof item.audience === "string" &&
    hasOAuthAudience(item.audience, item.audience) &&
    typeof item.clientId === "string" && item.clientId.length > 0 &&
    item.clientId.length <= 255 &&
    (item.resource === undefined || (typeof item.resource === "string" &&
      hasOAuthAudience(item.resource, item.audience))) &&
    [item.scope, item.clientSecret].every((detail) =>
      detail === undefined ||
      (typeof detail === "string" && detail.length <= 4096)
    );
}

export function hasOAuthAudience(endpoint: string, audience: string): boolean {
  const url = URL.parse(endpoint);
  const origin = URL.parse(audience);
  return !!url && !!origin && origin.protocol === "https:" &&
    !origin.username && !origin.password && !origin.search && !origin.hash &&
    origin.pathname === "/" && !url.username && !url.password &&
    url.origin === origin.origin;
}

/** Only HTTPS and explicitly local HTTP model inventory endpoints are supported. */
export function modelInventoryURL(value: unknown): URL | undefined {
  const url = typeof value === "string" && value.length <= 2048
    ? URL.parse(value)
    : null;
  if (
    url && !url.username && !url.password && !url.hash &&
    (url.protocol === "https:" || (url.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  ) return url;
}
