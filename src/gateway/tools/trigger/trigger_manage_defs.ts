/**
 * Tool definitions for owner-managed trigger instructions.
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";

export function buildTriggerManageToolDefinitions(): readonly ToolDefinition[] {
  return [{
    name: "trigger_manage",
    description:
      "Manage the periodic trigger entries in TRIGGER.md. Use status for the schedule and last run, view to read the file, create to append one entry, remove to delete one exact entry, or update to replace the whole file.",
    parameters: {
      action: {
        type: "string",
        description: "The trigger operation",
        required: true,
        enum: ["status", "view", "create", "remove", "update"],
      },
      instructions: {
        type: "string",
        description:
          "For create, the exact new instructions. For remove, copy the complete entry from view, including its Markdown. For update, the complete replacement file.",
      },
    },
  }];
}

/** @deprecated Use buildTriggerManageToolDefinitions instead */
export const getTriggerManageToolDefinitions =
  buildTriggerManageToolDefinitions;

export const TRIGGER_MANAGE_SYSTEM_PROMPT =
  'Call trigger_manage directly for periodic triggers. Use "status" for configuration and notifications. Use "create" to add an entry, copying the owner’s exact wording after a request such as "Add a trigger: [instructions]". For "remove", use "view" and copy the full entry exactly. Preserve other entries. Use "update" only for an explicitly requested full rewrite. TRIGGER.md is PUBLIC and is managed through this tool.';
