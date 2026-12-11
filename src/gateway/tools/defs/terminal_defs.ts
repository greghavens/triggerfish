/**
 * Persistent terminal tools attached to an eligible owner chat session.
 * @module
 */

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
  "Silence in milliseconds before returning available output. The process may still be running.",
);
const prompt = optional(
  "string",
  "Regular expression for a prompt to wait for.",
);
const definitions: Record<TerminalName, Omit<ToolDefinition, "name">> = {
  shell_open: {
    description:
      "Run an explicit command in an isolated terminal. Use dispatch for long jobs and read output with shell_read using the returned session_id. Set network for a loopback-only namespace that reaches the network only through the supplied policy proxy.",
    parameters: {
      command: {
        type: "string",
        description:
          "Nonempty command to execute, up to 8192 UTF-8 bytes. Include the program and its arguments. To start a shell for interactive input, explicitly pass /bin/sh.",
        required: true,
        minLength: 1,
      },
      mode: {
        ...optional(
          "string",
          "hands-free returns the session ID immediately for polling. interactive waits for a prompt, silence, exit, or timeout. dispatch returns immediately and sends status notices to this chat. monitor reports matches to the required watch patterns.",
        ),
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
        "Give this terminal a loopback-only network namespace; proxy-aware clients then reach the network only through the proxy.",
      ),
      proxy: optional(
        "string",
        "HTTP(S)/SOCKS proxy URL exported as HTTP_PROXY, HTTPS_PROXY and ALL_PROXY in network mode.",
      ),
    },
  },
  shell_send: {
    description: "Send input to an existing terminal session.",
    parameters: {
      session_id: sessionId,
      rows: optional(
        "integer",
        "Resize with cols as a separate operation from sending input.",
      ),
      cols: optional("integer", "Terminal width when resizing with rows."),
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
      "Read available output or the visible screen of an existing terminal session. Use the same session_id after shell_open. Check running and exit_code to verify completion. A ready notice or an empty read can occur while the process is running.",
    parameters: {
      session_id: sessionId,
      view: {
        ...optional("string", "Read the output stream or the terminal screen."),
        enum: ["stream", "screen"],
        default: "stream",
      },
      since_cursor: optional(
        "integer",
        "Output cursor from a previous stream read. Omit to continue from the last delivered position.",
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
