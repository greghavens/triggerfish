/**
 * Daemon management tool definition.
 *
 * Provides a `daemon_manage` tool for restarting and checking status
 * of the Triggerfish daemon. Restart requires out-of-band user approval
 * unless auto-approve is configured.
 *
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";

/** Build the daemon_manage tool definition. */
function buildDaemonManageDef(): ToolDefinition {
  return {
    name: "daemon_manage",
    description: "Daemon lifecycle management. Actions: restart, status.\n" +
      "- restart: restart the Triggerfish daemon (config changes apply live and never need it). " +
      "Prompts user for approval unless auto-approve is configured.\n" +
      "- status: show daemon running state, PID, uptime, and manager type.",
    parameters: {
      action: {
        type: "string",
        description: "The operation: restart, status",
        required: true,
      },
      reason: {
        type: "string",
        description:
          "Why the restart is needed (restart only). Shown to the user in the approval prompt.",
        required: false,
      },
    },
  };
}

/** Get the daemon management tool definitions. */
export function getDaemonManageToolDefinitions(): readonly ToolDefinition[] {
  return [buildDaemonManageDef()];
}

/** System prompt section explaining daemon_manage to the LLM. */
export const DAEMON_MANAGE_SYSTEM_PROMPT = `## Daemon Management

Use \`daemon_manage\` to check or restart the Triggerfish daemon. Configuration changes never need a restart: every triggerfish.yaml setting, including MCP servers, applies live at the next tool call or turn.

- \`action: "status"\` — check if daemon is running, PID, uptime
- \`action: "restart", reason: "Daemon is unresponsive"\` — restart the daemon process

**When to restart:** Only when the owner asks for it or the daemon itself is unhealthy. Always provide a reason.

The user will be prompted to approve the restart through a secure out-of-band prompt (not in chat). If they have configured \`daemon.auto_approve_restart: true\` in triggerfish.yaml, the restart proceeds automatically.`;
