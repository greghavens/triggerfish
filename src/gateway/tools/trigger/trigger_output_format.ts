/**
 * Trigger output formatting — renders a stored trigger result as the text
 * block injected into conversation context.
 *
 * Shared by the `trigger_add_to_context` tool executor and the chat
 * session's trigger prompt acceptance flow.
 *
 * @module
 */

import type { TriggerResult } from "../../../scheduler/triggers/store.ts";

/** Format a trigger result for injection into conversation context. */
export function formatTriggerOutput(result: TriggerResult): string {
  const firedAt = result.firedAt
    ? new Date(result.firedAt).toLocaleString()
    : "unknown time";

  return (
    `[Trigger output loaded into context]\n` +
    `Source: ${result.source}\n` +
    `Classification: ${result.classification}\n` +
    `Fired at: ${firedAt}\n\n` +
    result.message
  );
}
