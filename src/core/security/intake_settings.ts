/** @module core/security/intake_settings */

import { isAbsolute } from "@std/path";
import { parseClassification, type ClassificationLevel } from "../types/classification.ts";
import type { TriggerFishConfig } from "../config_types.ts";

import type {SourceSettings} from "../types/source_settings.ts";
function level(value: unknown, fallback?: ClassificationLevel): ClassificationLevel {
  if (value === undefined && fallback) return fallback;
  const parsed = parseClassification(String(value));
  if (!parsed.ok) throw new Error("Choose a valid classification.");
  return parsed.value;
}

export function sourceSettings(config: Partial<TriggerFishConfig>): SourceSettings {
  const fs = config.filesystem;
  const directories = Object.fromEntries(Object.entries(fs?.paths ?? {}).map(([k,v]) => [k,level(v)]));
  const addresses = (config.web?.domains?.classifications ?? []).map(({pattern,classification}) => ({pattern,classification:level(classification)}));
  return {directories, addresses, clipboard:level(fs?.clipboard, "INTERNAL"), uploads:level(fs?.uploads,level(fs?.default,"CONFIDENTIAL"))};
}

export function validateSources(input: unknown): SourceSettings {
  if (!input || typeof input !== "object") throw new Error("Missing classification settings.");
  const {clipboard, uploads, directories, addresses} = input as SourceSettings;
  if (!directories || typeof directories !== "object" || Array.isArray(directories) ||
      !Array.isArray(addresses) || Object.keys(directories).length + addresses.length > 512) throw new Error("Invalid classification rules.");
  for (const [path, value] of Object.entries(directories)) {
    if ((!path.startsWith("~/") && !isAbsolute(path)) || /[\p{Cc}]/u.test(path) || path.length>2048) throw new Error("Use an absolute directory or a path beginning with ~/.");
    level(value);
  }
  for (const address of addresses) {
    if (!address || typeof address.pattern !== "string" || !/^(?:\*\.)?[a-z0-9][a-z0-9.-]*$|^\[[a-f0-9:]+\]$/i.test(address.pattern) || address.pattern.length>255) throw new Error("Enter a hostname, *.domain, or IP address.");
    level(address.classification);
  }
  return {clipboard:level(clipboard),uploads:level(uploads),directories,addresses};
}
