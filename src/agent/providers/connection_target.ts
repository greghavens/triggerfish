/**
 * Where a saved model connection sends its requests.
 *
 * Every saved entry under `models.providers` is an independent value that
 * says how to reach one model at one URL. These helpers compare entries by
 * their destination (transport package, API base URL and deployment) so that
 * adding or editing one entry never moves a model that another entry, or
 * another model of the same entry, still reaches at its own URL.
 *
 * @module
 */

import type { ProviderConnectionConfig } from "../../core/model_connection_config.ts";
import {
  catalogDefaultURL,
  modelCredentialDestination,
} from "./catalog_endpoints.ts";
import { gatewayPackage } from "./gateway_packages.ts";
import { gatewayPresets } from "./gateway_presets.ts";
import { createLogger } from "../../core/logger/logger.ts";

const log = createLogger("connection-target");

/** A saved model entry, if the connection lists the model. */
function modelEntry(
  connection: ProviderConnectionConfig,
  model: string | undefined,
) {
  return model !== undefined && Object.hasOwn(connection.models ?? {}, model)
    ? connection.models?.[model]
    : undefined;
}

/** A base URL normalized for comparison, keeping unparsable text as is. */
function comparableURL(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return (URL.parse(value)?.href ?? value).replace(/\/+$/, "");
}

/** The deployment destination, or a marker when its settings are invalid. */
function deploymentDestination(
  name: string,
  connection: ProviderConnectionConfig,
  model: string | undefined,
): string {
  try {
    return modelCredentialDestination(name, connection, model);
  } catch (err: unknown) {
    log.debug("Connection deployment destination invalid", {
      operation: "resolveDeploymentDestination",
      provider: name,
      err,
    });
    return "invalid-deployment";
  }
}

/**
 * Identify where a connection sends requests for one model, or for the
 * connection's own settings when `model` is omitted. Two values are equal
 * exactly when both use the same transport, base URL and deployment.
 */
export function connectionTarget(
  name: string,
  connection: ProviderConnectionConfig,
  model?: string,
): string {
  const id = connection.catalogProvider ?? name;
  const entry = modelEntry(connection, model);
  const base = entry?.settings?.baseURL ?? connection.settings?.baseURL ??
    connection.endpoint ?? catalogDefaultURL(id);
  // Same transport resolution as createGatewayProvider.
  const transport = entry?.package ?? connection.package ??
    gatewayPresets.get(id)?.package ??
    (gatewayPackage(name) ? name : "openai-compatible");
  return JSON.stringify([
    connection.account ?? null,
    transport,
    comparableURL(base),
    deploymentDestination(name, connection, model),
  ]);
}

/** Model entries that pin their own base URL and so never follow the connection's. */
function pinnedModels(
  models: ProviderConnectionConfig["models"],
): NonNullable<ProviderConnectionConfig["models"]> {
  return Object.fromEntries(
    Object.entries(models ?? {}).filter(([, entry]) =>
      typeof entry.settings?.baseURL === "string"
    ),
  );
}

/** The model list kept when an edit leaves the connection's destination unchanged. */
function sameTargetModels(
  previous: ProviderConnectionConfig,
  next: ProviderConnectionConfig,
): NonNullable<ProviderConnectionConfig["models"]> {
  return {
    ...(previous.model && previous.model !== next.model &&
      { [previous.model]: {} }),
    ...previous.models,
    ...next.models,
  };
}

/** Settings that can carry a credential to wherever the connection points. */
const CREDENTIAL_SETTINGS = ["apiKey", "headers", "body"] as const;

/**
 * The previous connection's fields that may follow an edit to a changed
 * destination: everything except its credentials (key, OAuth application,
 * and credential-bearing settings), which stay bound to the old destination.
 */
function withoutPreviousCredentials(
  previous: ProviderConnectionConfig,
): ProviderConnectionConfig {
  const { apiKey: _key, oauth: _oauth, ...kept } = previous;
  return kept;
}

/** Remove credential-bearing settings copied into an edit for a new destination. */
export function withoutCredentialSettings(
  connection: ProviderConnectionConfig,
): ProviderConnectionConfig {
  if (!connection.settings) return connection;
  const settings = { ...connection.settings };
  for (const field of CREDENTIAL_SETTINGS) delete settings[field];
  return { ...connection, settings };
}

/**
 * Apply an edit to one saved connection. Fields the edit does not set are
 * kept. When the edit changes the destination, the previous key, OAuth
 * application and credential-bearing settings are not carried to the new
 * destination, and models that inherited the old URL are dropped from this
 * entry instead of being moved to the new one.
 */
export function mergeEditedConnection(
  name: string,
  previous: ProviderConnectionConfig | undefined,
  next: ProviderConnectionConfig,
): ProviderConnectionConfig {
  if (!previous) return next;
  const { models: _models, ...candidate } = { ...previous, ...next };
  if (connectionTarget(name, previous) === connectionTarget(name, candidate)) {
    const models = sameTargetModels(previous, next);
    return Object.keys(models).length ? { ...candidate, models } : candidate;
  }
  const { models: _dropped, ...moved } = withoutCredentialSettings({
    ...withoutPreviousCredentials(previous),
    ...next,
  });
  const models = { ...pinnedModels(previous.models), ...next.models };
  return Object.keys(models).length ? { ...moved, models } : moved;
}
