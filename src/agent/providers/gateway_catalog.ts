/**
 * Reads provider catalog entries and checks their endpoint and credential settings.
 *
 * @module
 */

import { readInventoryJson } from "./inventory_json.ts";
import { type ProviderConnectionConfig } from "../../core/model_connection_config.ts";

import {
  type CatalogModel,
  type CatalogProvider,
  parseGatewayCatalog,
} from "./catalog_models.ts";
import {
  catalogCredentialNames,
  catalogDefaultURL,
  catalogEndpointPolicy,
  requiresGatewayBaseURL,
  resolveCatalogEndpoint,
} from "./catalog_endpoints.ts";

export {
  type CatalogModel,
  type CatalogProvider,
  parseGatewayCatalog,
} from "./catalog_models.ts";
export {
  catalogCredentialNames,
  catalogDefaultURL,
  catalogEndpointPolicy,
  catalogIdentity,
  modelCredentialDestination,
  requiresGatewayBaseURL,
  resolveCatalogEndpoint,
  validateCatalogCredentialReuse,
} from "./catalog_endpoints.ts";

export {
  catalogDefaultSettings,
  catalogDeploymentFields,
} from "./catalog_deployments.ts";

const catalogURL =
  "https://models.opencode.ai/experimental/v2.0/api.json?type=chat";

const ttl = 30 * 60_000;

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
    const value = parseGatewayCatalog(
      await readInventoryJson(response, 32 * 1024 * 1024),
    );
    if (!value.size) throw new Error("Model catalog is empty.");
    cached = { value, expires: Date.now() + ttl };
    return value;
  })().catch((error) => {
    if (cached) return cached.value;
    throw error;
  }).finally(() => refreshing = undefined);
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
        ...(model.catalogPrice?.endpoint === baseURL && model.catalogPrice &&
          { catalogPrice: model.catalogPrice }),
        settings: {
          ...modelSettings,
          ...(baseURL && { baseURL }),
          ...(!endpoint && defaultApiKey === "public" && { defaultApiKey }),
        },
      },
    },
  };
}
