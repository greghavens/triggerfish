/**
 * Decides which saved entry under `models.providers` a new or edited
 * connection belongs to. Shared by the Tidepool guided connect and the dive
 * wizard so both follow one rule:
 *
 * - An entry that already reaches the model at the same destination is the
 *   same connection and may be edited (for example with a new key).
 * - Any other model or URL is a new entry. The requested name is used when
 *   it is free; otherwise the entry is named after the model.
 * - An existing entry for a different model or URL is never touched.
 *
 * @module
 */

import type {
  ProviderConnectionConfig,
  ProviderConnections,
} from "../../core/model_connection_config.ts";
import { isModelProfileName } from "../../core/model_profile_selection.ts";
import {
  catalogCredentialNames,
  catalogDefaultURL,
} from "./catalog_endpoints.ts";
import { catalogDeploymentFields } from "./catalog_deployments.ts";
import { connectionTarget } from "./connection_target.ts";
import { gatewayPackage } from "./gateway_packages.ts";
import { gatewayPresets } from "./gateway_presets.ts";
import { legacyProviders } from "./legacy_providers.ts";

/** Names with behaviour of their own, beyond the legacy adapters and presets. */
const SPECIAL_NAMES: ReadonlySet<string> = new Set(["triggerfish", "custom"]);

/**
 * True when an entry name selects behaviour by name: a dedicated adapter, a
 * preset, a transport package or alias, catalog defaults or credentials, or
 * deployment settings. A model-derived entry name must never be one of these,
 * or the entry would send its key to that provider.
 */
export function isReservedEntryName(name: string): boolean {
  return SPECIAL_NAMES.has(name) || legacyProviders.has(name) ||
    gatewayPresets.has(name) || gatewayPackage(name) !== undefined ||
    catalogDefaultURL(name) !== undefined ||
    catalogCredentialNames(name).length > 0 ||
    catalogDeploymentFields(name).length > 0;
}

/** Names whose connection is always the single saved entry of that name. */
const SINGLE_INSTANCE_NAMES: ReadonlySet<string> = new Set([
  "triggerfish",
  "openrouter",
]);

/**
 * True when a connection name is a single saved entry by design (the license
 * gateway, OpenRouter, or a signed-in account preset): edits always update
 * that entry instead of adding another one.
 */
export function isSingleInstanceConnection(name: string): boolean {
  return SINGLE_INSTANCE_NAMES.has(name) ||
    gatewayPresets.get(name)?.account !== undefined;
}

/** A saved-entry name stem derived from a model ID (profile-name safe). */
function modelEntryStem(model: string): string {
  const stem = model.replace(/[^a-zA-Z\d._-]+/g, "-")
    .replace(/^[^a-zA-Z\d]+/, "")
    .slice(0, 56);
  return stem || "model";
}

/** First model-derived entry name that is neither saved nor reserved. */
export function allocateModelEntryName(
  model: string,
  providers: Readonly<Record<string, unknown>>,
): string {
  const stem = modelEntryStem(model);
  for (let index = 1; index < 1000; index++) {
    const candidate = index === 1 ? stem : `${stem}-${index}`;
    if (
      isModelProfileName(candidate) && !isReservedEntryName(candidate) &&
      !Object.hasOwn(providers, candidate)
    ) return candidate;
  }
  throw new Error(`Model entry name unavailable for ${model}.`);
}

/** True when a saved entry lists the model. */
export function listsModel(
  connection: ProviderConnectionConfig,
  model: string,
): boolean {
  return connection.model === model ||
    Object.hasOwn(connection.models ?? {}, model);
}

/** A connection being added or edited, before it is named. */
export interface ConnectionCandidate {
  /** Name the candidate's provider type resolves under (preset or saved name). */
  readonly name: string;
  readonly model: string;
  readonly connection: ProviderConnectionConfig;
}

/** The saved entry that already reaches this model at the candidate's destination. */
export function findServingEntry(
  providers: ProviderConnections,
  candidate: ConnectionCandidate,
): string | undefined {
  const wanted = connectionTarget(
    candidate.name,
    candidate.connection,
    candidate.model,
  );
  return Object.entries(providers).find(([saved, connection]) =>
    connection.account !== "copilot" &&
    listsModel(connection, candidate.model) &&
    connectionTarget(saved, connection, candidate.model) === wanted
  )?.[0];
}

/** Where a candidate connection is saved. */
export interface ConnectionEntry {
  readonly name: string;
  /** True when the entry already serves the model at the same destination. */
  readonly existing: boolean;
  /** True when the entry is saved under a model-derived name. */
  readonly renamed: boolean;
}

/** Resolve the entry a candidate is saved under; see the module rule. */
export function resolveConnectionEntry(
  providers: ProviderConnections,
  candidate: ConnectionCandidate,
): ConnectionEntry {
  const serving = findServingEntry(providers, candidate);
  if (serving) return { name: serving, existing: true, renamed: false };
  if (!Object.hasOwn(providers, candidate.name)) {
    return { name: candidate.name, existing: false, renamed: false };
  }
  return {
    name: allocateModelEntryName(candidate.model, providers),
    existing: false,
    renamed: true,
  };
}
