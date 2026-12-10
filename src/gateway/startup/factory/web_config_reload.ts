/**
 * Keeps the `web` section's consumers in step with the live configuration.
 *
 * Web tools read the live config on each call (domain lists, domain
 * classifications, Sentinel containment, the search provider), so a reload
 * needs no rebuild here. This module rejects a `web` section that those
 * readers could not apply safely: a domain classification that is not a
 * classification level would otherwise reach policy checks unparsed.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type { TriggerFishConfig } from "../../../core/config.ts";
import type { SearchProvider } from "../../../tools/web/mod.ts";
import {
  type ClassificationLevel,
  parseClassification,
} from "../../../core/types/classification.ts";
import { configSliceChanged, subscribeConfig } from "../services/config_bus.ts";

type WebSection = TriggerFishConfig["web"];

/** Throw unless a value is absent or a list of strings. */
function requireStringList(name: string, value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${name} must be a list of domain patterns`);
  }
}

/** Throw unless a value is absent or a positive finite number. */
function requirePositive(name: string, value: unknown): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number`);
  }
}

/** Throw unless every domain classification names a pattern and a level. */
function requireDomainClassifications(value: unknown): void {
  if (value === undefined) return;
  if (!Array.isArray(value)) {
    throw new Error("web.domains.classifications must be a list");
  }
  for (const entry of value) {
    const { pattern, classification } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (typeof pattern !== "string" || !pattern) {
      throw new Error("web.domains.classifications entries need a pattern");
    }
    if (!parseClassification(String(classification)).ok) {
      throw new Error(
        `web.domains.classifications has an invalid classification for ${pattern}`,
      );
    }
  }
}

/** Throw when a `web` section could not be applied safely. */
export function validateWebSection(web: WebSection): void {
  if (web === undefined) return;
  if (!web || typeof web !== "object" || Array.isArray(web)) {
    throw new Error("web must be a mapping");
  }
  requireStringList("web.domains.allowlist", web.domains?.allowlist);
  requireStringList("web.domains.denylist", web.domains?.denylist);
  requireDomainClassifications(web.domains?.classifications);
  const search = web.search;
  for (const key of ["provider", "api_key", "safe_search"] as const) {
    const value = search?.[key];
    if (value !== undefined && typeof value !== "string") {
      throw new Error(`web.search.${key} must be a string`);
    }
  }
  requirePositive("web.search.rate_limit", search?.rate_limit);
  requirePositive("web.search.max_results", search?.max_results);
}

/** The live domain classification map, parsed level by level. */
export function liveDomainClassifications(
  config: Pick<TriggerFishConfig, "web">,
): { pattern: string; classification: ClassificationLevel }[] {
  return (config.web?.domains?.classifications ?? []).map((c) => {
    const parsed = parseClassification(String(c.classification));
    // Reloads reject invalid levels; a startup value that does not parse is
    // treated as the highest level so it can never loosen a check.
    return {
      pattern: c.pattern,
      classification: parsed.ok ? parsed.value : "RESTRICTED",
    };
  });
}

const validated = new WeakSet<object>();

/** Reject an unsafe `web` section on reload (once per live configuration). */
export function subscribeWebValidation(config: TriggerFishConfig): void {
  if (validated.has(config)) return;
  validated.add(config);
  subscribeConfig(config, {
    name: "web",
    stage(previous, next) {
      if (configSliceChanged(previous, next, (c) => c.web)) {
        validateWebSection(next.web);
      }
      return undefined;
    },
  });
}

/**
 * A search provider rebuilt from the live `web.search` setting whenever it
 * changes. A search already running keeps the provider it started with.
 */
export function createLiveSearchProvider(
  config: TriggerFishConfig,
  build: () => SearchProvider | undefined,
): () => SearchProvider | undefined {
  let built:
    | { readonly key: unknown; readonly provider?: SearchProvider }
    | undefined;
  return () => {
    const key = structuredClone(config.web?.search);
    if (!built || !isDeepStrictEqual(built.key, key)) {
      built = { key, provider: build() };
    }
    return built.provider;
  };
}
