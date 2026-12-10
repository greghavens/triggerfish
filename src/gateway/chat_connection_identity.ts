/**
 * Resolves which saved model connection a guided connect request targets.
 *
 * Applies the shared entry rule in `agent/providers/connection_entries.ts`:
 * a request for a model that a saved entry already reaches at the same
 * destination targets that entry (and leaves it untouched unless a new
 * credential is supplied for it); any other request is saved under the
 * requested name when it is free, or as a new entry named after the model
 * that records its provider type. A new entry shares nothing with any other
 * entry, except that it may reference a saved credential bound to the same
 * credential destination.
 *
 * @module
 */

import {
  isSingleInstanceConnection,
  resolveConnectionEntry,
} from "../agent/providers/connection_entries.ts";
import { modelCredentialDestination } from "../agent/providers/gateway_catalog.ts";
import { gatewayPackage } from "../agent/providers/gateway_packages.ts";
import { gatewayPresets } from "../agent/providers/gateway_presets.ts";
import { createLogger } from "../core/logger/logger.ts";
import type { ProviderConnectionConfig } from "../core/model_connection_config.ts";

const log = createLogger("chat-connection-identity");

/** Saved connections, keyed by entry name. */
type SavedConnections = Readonly<Record<string, ProviderConnectionConfig>>;

/** The provider type fields a new entry records when it is renamed. */
export type ConnectionEntryType = Pick<
  ProviderConnectionConfig,
  "catalogProvider" | "package"
>;

/** The connection a guided request resolves to. */
export interface GuidedConnectionTarget {
  /** Connection name to save under or reuse. */
  readonly name: string;
  /** True when an identical saved connection is reused untouched. */
  readonly reuse: boolean;
  /** Provider type of a new entry saved under a model-derived name. */
  readonly entryType?: ConnectionEntryType;
  /** Saved entry whose credential reference the new entry may reuse. */
  readonly sharedKeyFrom?: string;
}

/** Inputs for {@link resolveGuidedConnectionTarget}. */
export interface GuidedConnectionRequest {
  readonly name: string;
  readonly model?: string;
  readonly baseURL?: string;
  readonly catalog?: ProviderConnectionConfig;
  readonly hasNewKey: boolean;
}

/**
 * The provider type of the request: a preset, the type of the saved entry
 * of that name, or a transport package named directly.
 */
function requestedEntryType(
  request: GuidedConnectionRequest,
  providers: SavedConnections,
): ConnectionEntryType {
  if (request.catalog || gatewayPresets.has(request.name)) return {};
  if (!Object.hasOwn(providers, request.name)) return {};
  const saved = providers[request.name];
  return {
    ...(saved.catalogProvider && { catalogProvider: saved.catalogProvider }),
    ...(saved.package && { package: saved.package }),
  };
}

/** The connection the request describes, before it is named. */
function requestedConnection(
  request: GuidedConnectionRequest,
  providers: SavedConnections,
): ProviderConnectionConfig {
  if (request.catalog) return request.catalog;
  const baseURL = request.baseURL ?? gatewayPresets.get(request.name)?.baseURL;
  return {
    ...requestedEntryType(request, providers),
    ...(baseURL && { settings: { baseURL } }),
  };
}

/** The provider type a renamed entry must record to keep its transport. */
function renamedEntryType(
  request: GuidedConnectionRequest,
  providers: SavedConnections,
): ConnectionEntryType {
  if (request.catalog) return {};
  if (gatewayPresets.has(request.name)) {
    return { catalogProvider: request.name };
  }
  const saved = requestedEntryType(request, providers);
  if (saved.catalogProvider || saved.package) return saved;
  return {
    package: gatewayPackage(request.name) ? request.name : "openai-compatible",
  };
}

/** The credential destination of a connection, or undefined when it is invalid. */
function credentialDestination(
  name: string,
  connection: ProviderConnectionConfig,
  model: string | undefined,
): string | undefined {
  try {
    return modelCredentialDestination(name, connection, model);
  } catch (err: unknown) {
    log.debug("Connection credential destination unavailable", {
      operation: "resolveCredentialDestination",
      provider: name,
      err,
    });
    return undefined;
  }
}

/** True when a saved entry holds a plain key that may be shared by destination. */
function hasShareableKey(connection: ProviderConnectionConfig): boolean {
  return typeof connection.apiKey === "string" && !connection.oauth &&
    connection.account === undefined;
}

/** A saved entry whose API key is bound to the requested credential destination. */
function findSharedCredential(
  providers: SavedConnections,
  request: GuidedConnectionRequest,
  model: string,
): string | undefined {
  const wanted = credentialDestination(
    request.name,
    requestedConnection(request, providers),
    model,
  );
  if (wanted === undefined) return undefined;
  return Object.entries(providers).find(([saved, connection]) =>
    hasShareableKey(connection) &&
    credentialDestination(saved, connection, connection.model) === wanted
  )?.[0];
}

/** Decide whether a guided connect reuses, creates, or keeps its name. */
export function resolveGuidedConnectionTarget(
  providers: SavedConnections,
  request: GuidedConnectionRequest,
): GuidedConnectionTarget {
  const { name, model } = request;
  if (!model || isSingleInstanceConnection(name)) {
    return { name, reuse: false };
  }
  const entry = resolveConnectionEntry(providers, {
    name,
    model,
    connection: requestedConnection(request, providers),
  });
  if (entry.existing) return { name: entry.name, reuse: !request.hasNewKey };
  const sharedKeyFrom = request.hasNewKey
    ? undefined
    : findSharedCredential(providers, request, model);
  return {
    name: entry.name,
    reuse: false,
    ...(entry.renamed &&
      { entryType: renamedEntryType(request, providers) }),
    ...(sharedKeyFrom && { sharedKeyFrom }),
  };
}
