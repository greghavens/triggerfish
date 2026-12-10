/**
 * The message a channel's open conversations receive when its settings are
 * reloaded: what changed, and how it affects new versus current
 * conversations. Names settings only; never echoes a credential value.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import { parseClassification } from "../../../core/types/classification.ts";
import type { RawChannelEntry } from "./channel_reload_validation.ts";

/** Fields that carry the channel's owner identity. */
const OWNER_FIELDS: readonly string[] = ["ownerId", "ownerPhone"];

/** Fields described on their own rather than as "other settings". */
const DESCRIBED_FIELDS: readonly string[] = [
  "classification",
  "user_classifications",
  ...OWNER_FIELDS,
];

/** Keys whose values differ between two channel entries. */
function changedFields(
  before: RawChannelEntry,
  after: RawChannelEntry,
): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .sort();
}

/** The channel classification a raw entry resolves to (PUBLIC by default). */
function describeClassification(raw: unknown): string {
  if (typeof raw !== "string") return "PUBLIC";
  const parsed = parseClassification(raw);
  return parsed.ok ? parsed.value : "PUBLIC";
}

/** One clause per changed aspect of the channel. */
function describeChangedFields(
  fields: readonly string[],
  after: RawChannelEntry,
): string[] {
  const other = fields.filter((field) => !DESCRIBED_FIELDS.includes(field));
  return [
    ...(fields.includes("classification")
      ? [
        `classification is now ${describeClassification(after.classification)}`,
      ]
      : []),
    ...(fields.some((field) => OWNER_FIELDS.includes(field))
      ? ["the channel owner changed"]
      : []),
    ...(fields.includes("user_classifications")
      ? ["per-user classifications changed"]
      : []),
    ...(other.length ? [`other settings changed (${other.join(", ")})`] : []),
  ];
}

/**
 * Notice for the open conversations of a reconfigured channel, e.g.
 * "Channel settings changed: classification is now INTERNAL. New
 * conversations use the new settings; this conversation keeps its current
 * sensitivity level."
 */
export function buildChannelChangeNotice(
  before: RawChannelEntry,
  after: RawChannelEntry,
): string {
  const clauses = describeChangedFields(changedFields(before, after), after);
  return `Channel settings changed: ${clauses.join("; ")}. ` +
    "New conversations use the new settings; this conversation keeps its " +
    "current sensitivity level.";
}

/** Notice for the open conversations of a channel removed from the config. */
export const CHANNEL_REMOVED_NOTICE =
  "This channel was removed from the gateway configuration and is now " +
  "disconnected. Messages sent here will not be answered.";
