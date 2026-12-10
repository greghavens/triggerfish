/**
 * Exact model routing for runs with an approved provider binding.
 * @module
 */

import type { ClassificationLevel } from "./types/classification.ts";
import type { LlmProviderRegistry } from "./types/llm.ts";

export interface SelectedModelProfile {
  readonly provider: string;
  readonly model?: string;
}

export type ModelProfileAllowlists = Readonly<
  Partial<Record<ClassificationLevel, readonly string[]>>
>;

/**
 * Reviewed-route allowlists, or a getter that reads them from the live
 * configuration on each use (so a config reload applies at the next turn).
 */
export type ModelProfileAllowlistSource =
  | ModelProfileAllowlists
  | (() => ModelProfileAllowlists | undefined);

/** The allowlists a source holds right now. */
export function currentModelProfileAllowlists(
  source: ModelProfileAllowlistSource | undefined,
): ModelProfileAllowlists | undefined {
  return typeof source === "function" ? source() : source;
}

export function isModelProfileName(value: unknown): value is string {
  return typeof value === "string" &&
    /^[a-zA-Z\d][a-zA-Z\d._-]{0,63}$/.test(value);
}

export function isSelectedModelProfile(
  value: unknown,
): value is SelectedModelProfile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return Object.keys(record).every((key) =>
    key === "provider" || key === "model"
  ) &&
    isModelProfileName(record.provider) &&
    (record.model === undefined ||
      (typeof record.model === "string" && record.model.length > 0 &&
        record.model.length <= 256 && !hasAsciiControl(record.model)));
}

/** True when any UTF-16 code unit is an ASCII C0 control (U+0000–U+001F) or DEL (U+007F). */
function hasAsciiControl(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function listSelectableModelProfiles(
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  allowlists?: ModelProfileAllowlistSource,
): readonly SelectedModelProfile[] {
  const names = currentModelProfileAllowlists(allowlists)?.[classification];
  return (names ?? []).flatMap((name) => {
    const provider = registry.get(name);
    if (!provider || provider.name !== name) return [];
    const profile = {
      provider: provider.name,
      ...(provider.model !== undefined && { model: provider.model }),
    };
    return isSelectedModelProfile(profile) ? [profile] : [];
  });
}

export function selectedModelProvider(
  registry: LlmProviderRegistry,
  profile: SelectedModelProfile,
  classification: ClassificationLevel,
  allowlists?: ModelProfileAllowlistSource,
) {
  if (
    !isSelectedModelProfile(profile) ||
    !currentModelProfileAllowlists(allowlists)?.[classification]?.includes(
      profile.provider,
    )
  ) return undefined;
  const provider = registry.get(profile.provider);
  return provider?.name === profile.provider && provider.model === profile.model
    ? provider
    : undefined;
}

/** Validate the bounded, ordered alternates of one already approved primary route. */
export function parseModelFallbackProfiles(
  value: unknown,
  primary: SelectedModelProfile | undefined,
): readonly SelectedModelProfile[] | undefined {
  if (
    !primary || !Array.isArray(value) || value.length < 1 || value.length > 3
  ) {
    return;
  }
  if (!value.every(isSelectedModelProfile)) return;
  const names = new Set([
    primary.provider,
    ...value.map(({ provider }) => provider),
  ]);
  return names.size === value.length + 1 ? value : undefined;
}
