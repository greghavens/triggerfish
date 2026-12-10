/**
 * Strict validation of a reloaded channel entry.
 *
 * Startup wiring fails closed on a bad value (PUBLIC classification, no
 * owner) so the daemon can come up. A reload has a running channel to keep
 * instead, so any value startup would have had to fail closed on rejects the
 * whole channels change and the running channels stay as they are.
 *
 * Problems name the config key only, never its value (values may be secrets).
 *
 * @module
 */

import { parseClassification } from "../../../core/types/classification.ts";
import { resolveStringOwnerIdentity } from "./channels_shared.ts";
import { resolveTelegramOwnerIdentity } from "./channels_telegram.ts";

/** Channels the gateway wires and can therefore rewire live. */
export const LIVE_CHANNEL_NAMES = [
  "telegram",
  "discord",
  "whatsapp",
  "signal",
] as const;

/** One channel the gateway wires. */
export type LiveChannelName = typeof LIVE_CHANNEL_NAMES[number];

/** A raw channel entry from triggerfish.yaml. */
export type RawChannelEntry = Readonly<Record<string, unknown>>;

/** True when a value is a plain map (not null, not an array). */
export function isChannelMap(value: unknown): value is RawChannelEntry {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** True when a value is a non-empty string. */
function isFilledString(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

/** True when a value is absent or a parseable classification level. */
function isOptionalLevel(value: unknown): boolean {
  if (value === undefined) return true;
  return typeof value === "string" && parseClassification(value).ok;
}

/** Problems with the per-user classification map. */
function userClassificationProblems(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!isChannelMap(value)) return [`${key} must be a map`];
  return Object.entries(value).flatMap(([user, level]) =>
    isOptionalLevel(level) && level !== undefined
      ? []
      : [`${key}.${user} is not a classification level`]
  );
}

/** Problems shared by every channel. */
function commonProblems(prefix: string, entry: RawChannelEntry): string[] {
  const levels = ["classification", "pairing_classification"].flatMap((
    field,
  ) =>
    isOptionalLevel(entry[field])
      ? []
      : [`${prefix}.${field} is not a classification level`]
  );
  const flags = ["respond_to_unclassified", "pairing"].flatMap((field) =>
    entry[field] === undefined || typeof entry[field] === "boolean"
      ? []
      : [`${prefix}.${field} must be true or false`]
  );
  return [
    ...levels,
    ...flags,
    ...userClassificationProblems(
      `${prefix}.user_classifications`,
      entry.user_classifications,
    ),
  ];
}

/** Problems with required credential fields. */
function requiredFieldProblems(
  prefix: string,
  entry: RawChannelEntry,
  fields: readonly string[],
): string[] {
  return fields.flatMap((field) =>
    isFilledString(entry[field]) ? [] : [`${prefix}.${field} is required`]
  );
}

/** Problems with a string owner identity (Discord, WhatsApp, Signal). */
function stringOwnerProblems(
  channel: string,
  field: string,
  raw: unknown,
): string[] {
  const resolved = resolveStringOwnerIdentity({ channel, field, raw });
  return resolved.ok ? [] : [`${resolved.error.key} must be a quoted string`];
}

/** Problems with Signal group overrides. */
function signalGroupProblems(prefix: string, groups: unknown): string[] {
  if (groups === undefined) return [];
  if (!isChannelMap(groups)) return [`${prefix}.groups must be a map`];
  return Object.entries(groups).flatMap(([id, group]) =>
    isChannelMap(group) && isOptionalLevel(group.classification)
      ? []
      : [`${prefix}.groups.${id} is invalid`]
  );
}

/** Problems specific to one channel type, keyed by channel. */
const CHANNEL_SPECIFIC_PROBLEMS: Readonly<
  Record<
    LiveChannelName,
    (prefix: string, entry: RawChannelEntry) => string[]
  >
> = {
  telegram: (prefix, entry) => [
    ...requiredFieldProblems(prefix, entry, ["botToken"]),
    ...(resolveTelegramOwnerIdentity(entry.ownerId).ok
      ? []
      : [`${prefix}.ownerId is not a Telegram user id`]),
  ],
  discord: (prefix, entry) => [
    ...requiredFieldProblems(prefix, entry, ["botToken"]),
    ...stringOwnerProblems("discord", "ownerId", entry.ownerId),
  ],
  whatsapp: (prefix, entry) => [
    ...requiredFieldProblems(prefix, entry, [
      "accessToken",
      "phoneNumberId",
      "verifyToken",
    ]),
    ...stringOwnerProblems("whatsapp", "ownerPhone", entry.ownerPhone),
  ],
  signal: (prefix, entry) => [
    ...requiredFieldProblems(prefix, entry, ["endpoint", "account"]),
    ...stringOwnerProblems("signal", "ownerPhone", entry.ownerPhone),
    ...signalGroupProblems(prefix, entry.groups),
  ],
};

/**
 * Every reason a reloaded channel entry cannot be wired as written. An
 * absent entry (the channel was removed) has none.
 */
export function findChannelEntryProblems(
  name: LiveChannelName,
  raw: unknown,
): string[] {
  if (raw === undefined) return [];
  const prefix = `channels.${name}`;
  if (!isChannelMap(raw)) return [`${prefix} must be a map`];
  return [
    ...commonProblems(prefix, raw),
    ...CHANNEL_SPECIFIC_PROBLEMS[name](prefix, raw),
  ];
}
