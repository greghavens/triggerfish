/**
 * Reads and updates classification configuration values.
 *
 * @module
 */

import { isAbsolute } from "@std/path";
import type { ClassificationRule } from "../types/classification_settings.ts";
import {
  type ClassificationLevel,
  parseClassification,
} from "../types/classification.ts";

export type ClassificationConfig = Record<string, unknown>;

/** Accept object sections that can contain named configuration keys. */
export const isConfigSection = (
  value: unknown,
): value is ClassificationConfig =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** Follow own properties along a configuration path. */
export function readConfigValue(
  config: ClassificationConfig,
  path: string[],
): unknown {
  let value: unknown = config;
  for (const key of path) {
    value = isConfigSection(value) && Object.hasOwn(value, key)
      ? value[key]
      : undefined;
  }
  return value;
}

/** Set or remove a value, creating any missing parent sections. */
export function writeConfigValue(
  config: ClassificationConfig,
  path: string[],
  value: unknown,
) {
  let parent = config;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(parent, key)) parent[key] = {};
    const next = parent[key];
    if (!isConfigSection(next)) throw Error("Invalid configuration section.");
    parent = next;
  }
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
}

/** Parse a classification label or raise the settings validation error. */
export function requireClassificationLevel(
  value: unknown,
): ClassificationLevel {
  const parsed = parseClassification(String(value));
  if (!parsed.ok) throw Error("Choose a valid classification.");
  return parsed.value;
}

/** Recognize directory rules ending in a single or recursive wildcard. */
export const isDirectoryPattern = (key: string) => /\/\*{1,2}$/.test(key);

/** Accept absolute paths and home-relative paths in filesystem rules. */
export const isAbsolutePattern = (key: string) =>
  isAbsolute(key) || key.startsWith("~/");

/** Group rules by kind, scope, and target. */
export const classificationRuleKey = (rule: ClassificationRule) =>
  JSON.stringify([rule.kind, rule.scope, rule.target]);
