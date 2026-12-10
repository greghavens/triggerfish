/**
 * Prompts for a connection from the public model catalog.
 *
 * @module dive/gateway_connection/catalog
 */

import { Input, Secret, Select } from "@cliffy/prompt";
import {
  catalogConnection,
  catalogDefaultSettings,
  catalogDefaultURL,
  catalogDeploymentFields,
  type CatalogModel,
  type CatalogProvider,
  loadGatewayCatalog,
  requiresGatewayBaseURL,
  resolveCatalogEndpoint,
  validateCatalogCredentialReuse,
} from "../../agent/providers/gateway_catalog.ts";
import type {
  ProviderConnectionConfig,
  ProviderConnections,
} from "../../core/model_connection_config.ts";
import {
  deploymentSettingPrompts,
  findPreviousConnection,
  type GatewayConnectionAnswer,
  keepAnswerIfConfirmed,
  placeDiveConnection,
  promptConnectionName,
  promptDeploymentSettings,
  validateEndpointURL,
} from "./shared.ts";

/** The catalog provider and model picked by the user. */
interface CatalogSelection {
  readonly id: string;
  readonly available: CatalogProvider;
  readonly model: string;
  readonly catalogModel: CatalogModel;
  readonly route: CatalogModel["route"];
  readonly endpointTemplate: string | undefined;
}

/** Whether to ask for a deployment endpoint, and what to suggest. */
interface CatalogEndpointPlan {
  readonly ask: boolean;
  readonly defaultURL: string | undefined;
}

/** The inputs merged into a catalog connection. */
interface CatalogConnectionParts {
  readonly model: string;
  readonly selected: ProviderConnectionConfig;
  readonly apiKey: string;
}

export async function promptCatalogConnection(
  existing: ProviderConnections,
): Promise<GatewayConnectionAnswer | undefined> {
  const { catalog } = await loadCatalogOrReport();
  if (!catalog?.size) return;
  const id = await promptCatalogProvider(catalog);
  const available = catalog.get(id)!;
  const model = await promptCatalogModel(available);
  const catalogModel = available.models.get(model)!;
  const { route, endpointTemplate } = catalogModel;
  const selection = {
    id,
    available,
    model,
    catalogModel,
    route,
    endpointTemplate,
  };
  return await promptCatalogAnswer(existing, selection);
}

/**
 * Load the public model catalog, reporting when it is unavailable. Resolves
 * with a fresh wrapper so the catalog is never probed as a thenable.
 */
async function loadCatalogOrReport(): Promise<{
  readonly catalog: Awaited<ReturnType<typeof loadGatewayCatalog>> | undefined;
}> {
  try {
    return { catalog: await loadGatewayCatalog() };
  } catch {
    console.log(
      "  The public model catalog is unavailable. Select a preset or enter an endpoint.",
    );
    return { catalog: undefined };
  }
}

function promptCatalogProvider(
  catalog: ReadonlyMap<string, CatalogProvider>,
): Promise<string> {
  return Select.prompt({
    message: "Catalog provider",
    search: true,
    options: [...catalog.values()].sort((a, b) =>
      a.label.localeCompare(b.label)
    ).map((
      { id, label },
    ) => ({
      name: `${label} (${id})`,
      value: id,
    })),
  });
}

function promptCatalogModel(available: CatalogProvider): Promise<string> {
  return Select.prompt({
    message: "Catalog model",
    search: true,
    options: [...available.models.values()].sort((a, b) =>
      a.label.localeCompare(b.label)
    )
      .map(({ id, label }) => ({
        name: `${label} (${id})`,
        value: id,
      })),
  });
}

async function promptCatalogAnswer(
  existing: ProviderConnections,
  selection: CatalogSelection,
): Promise<GatewayConnectionAnswer | undefined> {
  const { id, model } = selection;
  const provider = await promptConnectionName(id);
  const previous = findPreviousConnection(existing, provider);
  const settings: Record<string, unknown> = {
    ...catalogDefaultSettings(id),
    ...previous?.settings,
  };
  await promptCatalogSettings(id, settings);
  const plan = planCatalogEndpoint(selection, settings);
  const endpoint = plan.ask
    ? await promptCatalogEndpoint(plan.defaultURL)
    : undefined;
  const selected = resolveCatalogConnection(selection, endpoint, settings);
  const apiKey = await promptCatalogApiKey();
  const parts = { model, selected, apiKey };
  return await keepAnswerIfConfirmed(
    assembleCatalogAnswer(provider, existing, parts),
  );
}

/** Ask for the deployment settings or fields a catalog provider needs. */
function promptCatalogSettings(
  id: string,
  settings: Record<string, unknown>,
): Promise<void> {
  if (deploymentSettingPrompts.has(id)) {
    return promptDeploymentSettings(id, settings);
  }
  return promptCatalogFields(catalogDeploymentFields(id), settings);
}

async function promptCatalogFields(
  fields: ReturnType<typeof catalogDeploymentFields>,
  settings: Record<string, unknown>,
) {
  for (const { key, label } of fields) {
    const value = await Input.prompt({
      message: label + " (Enter for deployment defaults)",
      default: typeof settings[key] === "string"
        ? settings[key] as string
        : undefined,
    });
    if (value) settings[key] = value;
  }
}

function planCatalogEndpoint(
  selection: CatalogSelection,
  settings: Readonly<Record<string, unknown>>,
): CatalogEndpointPlan {
  const { id, route, endpointTemplate } = selection;
  const defaultURL = typeof route.settings?.baseURL === "string"
    ? route.settings.baseURL
    : resolveCatalogEndpoint(id, endpointTemplate, settings);
  const official = catalogDefaultURL(id);
  const needsEndpoint = endpointTemplate ||
    requiresGatewayBaseURL(route.package!);
  const ask = Boolean(
    needsEndpoint &&
      (!official ||
        defaultURL && new URL(defaultURL).origin !== new URL(official).origin),
  );
  return { ask, defaultURL };
}

function promptCatalogEndpoint(
  defaultURL: string | undefined,
): Promise<string> {
  return Input.prompt({
    message: "API base URL for your deployment",
    default: defaultURL,
    validate: validateEndpointURL,
  });
}

function resolveCatalogConnection(
  selection: CatalogSelection,
  endpoint: string | undefined,
  settings: Readonly<Record<string, unknown>>,
): ProviderConnectionConfig {
  const { available, catalogModel, model } = selection;
  const selected = catalogConnection(
    available,
    catalogModel,
    endpoint,
    settings,
  );
  reportCatalogDestination(selected, model, endpoint);
  return selected;
}

function reportCatalogDestination(
  selected: ProviderConnectionConfig,
  model: string,
  endpoint: string | undefined,
): void {
  const destination = selected.models?.[model]?.settings?.baseURL;
  if (destination && !endpoint) console.log(`  API base URL: ${destination}`);
}

function promptCatalogApiKey(): Promise<string> {
  return Secret.prompt({
    message: "API key (Enter for existing, cloud, or anonymous credentials)",
  });
}

/**
 * Build the catalog answer, placed by the shared entry rule, and reject
 * credentials that would follow a new endpoint.
 */
function assembleCatalogAnswer(
  provider: string,
  existing: ProviderConnections,
  parts: CatalogConnectionParts,
): GatewayConnectionAnswer {
  const { model, apiKey } = parts;
  const placed = placeDiveConnection(existing, {
    name: provider,
    model,
    connection: catalogDraftConnection(parts),
    entryType: {},
    entered: apiKey ? { apiKey } : {},
  });
  validateCatalogCredentialReuse(
    placed.provider,
    placed.previous,
    placed.connection,
    model,
    !!apiKey,
  );
  return { provider: placed.provider, model, connection: placed.connection };
}

/** The catalog answers as a connection, before it is placed. */
function catalogDraftConnection(
  parts: CatalogConnectionParts,
): ProviderConnectionConfig {
  const { model, selected, apiKey } = parts;
  return {
    model,
    catalogProvider: selected.catalogProvider,
    env: selected.env,
    settings: selected.settings,
    ...(selected.models && { models: selected.models }),
    ...(apiKey && { apiKey }),
  };
}
