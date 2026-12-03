/** Persistent terminal tools attached to an eligible owner chat session. */
import type { ToolDefinition } from "../../../core/types/tool.ts";
import { TERMINAL_TOOL_NAMES } from "../../../core/terminal_tool.ts";

type Parameter = ToolDefinition["parameters"][string];
type TerminalName = typeof TERMINAL_TOOL_NAMES[number];

function optional(type: string, description: string): Parameter {
  return { type, description, required: false };
}

function strings(description: string): Parameter {
  return { ...optional("array", description), items: { type: "string" } };
}

const sessionId = {
  type: "string",
  description: "Session ID returned by shell_open in this owner chat.",
  required: true,
};
const quiet = optional(
  "integer",
  "Quiet interval in milliseconds used to detect completion.",
);
const prompt = optional("string", "Prompt pattern used to detect completion.");
const definitions: Record<TerminalName, Omit<ToolDefinition, "name">> = {
  shell_open: {
    description:
      "Start an interactive process in an isolated terminal. Set network to share the host network namespace with the supplied policy proxy. Use its session ID for subsequent terminal operations.",
    parameters: {
      command: {
        type: "string",
        description: "Command to start.",
        required: true,
      },
      mode: {
        ...optional("string", "How the terminal waits for or reports output."),
        enum: ["hands-free", "interactive", "dispatch", "monitor"],
        default: "hands-free",
      },
      watch: strings("Output patterns to watch in monitor mode."),
      prompt_regex: prompt,
      rows: optional("integer", "Terminal height in rows."),
      cols: optional("integer", "Terminal width in columns."),
      quiet_ms: quiet,
      startup_grace_ms: optional(
        "integer",
        "Startup grace period in milliseconds.",
      ),
      network: optional(
        "boolean",
        "Share the host network namespace for this terminal.",
      ),
      proxy: optional(
        "string",
        "HTTP(S) proxy URL exported as HTTP_PROXY and HTTPS_PROXY in network mode.",
      ),
    },
  },
  shell_send: {
    description: "Send input to an existing terminal session.",
    parameters: {
      session_id: sessionId,
      text: optional("string", "Text to type into the terminal."),
      submit: optional("boolean", "Send a return key after the text."),
      keys: strings("Named keys to send, such as enter, tab or up."),
      hex: strings("Hexadecimal bytes to send."),
      paste: optional("string", "Text to send as a bracketed paste."),
      wait: optional("boolean", "Wait for output after sending input."),
      prompt_regex: prompt,
      quiet_ms: quiet,
      timeout_ms: optional("integer", "Maximum wait in milliseconds."),
    },
  },
  shell_read: {
    description:
      "Read bounded output or the visible screen of an existing terminal session.",
    parameters: {
      session_id: sessionId,
      view: {
        ...optional("string", "Read the output stream or the terminal screen."),
        enum: ["stream", "screen"],
        default: "stream",
      },
      since_cursor: optional(
        "integer",
        "Output cursor from a previous stream read.",
      ),
      max_lines: optional("integer", "Maximum lines in this stream page."),
      max_bytes: optional("integer", "Maximum bytes in this stream page."),
      drain: optional(
        "boolean",
        "Read pending retained output within the session's response limit.",
      ),
    },
  },
  shell_close: {
    description: "Close an existing terminal session and release its process.",
    parameters: { session_id: sessionId },
  },
  shell_list: {
    description: "List terminal sessions belonging to this owner chat.",
    parameters: {},
  },
};

export const terminalToolDefinitions: readonly ToolDefinition[] =
  TERMINAL_TOOL_NAMES.map((name) => ({
    name,
    ...definitions[name],
  }));
