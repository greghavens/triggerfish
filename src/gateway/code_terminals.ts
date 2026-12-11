/** Owner-requested PTYs backed by a disposable classified checkout snapshot. @module */

import type { ToolDefinition } from "../core/types/tool.ts";
import { createTerminalSessions } from "../exec/terminal_sessions.ts";
import type { TerminalProjectSnapshot } from "../exec/terminal_transport.ts";

const actions = [
  "terminal_open",
  "terminal_read",
  "terminal_write",
  "terminal_resize",
  "terminal_close",
  "terminal_list",
] as const;
type TerminalAction = typeof actions[number];
export type CodeTerminalRequest = Readonly<Record<string, unknown>> & {
  readonly action: TerminalAction;
};
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/;
const sessionId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export function isCodeTerminalRequest(
  request: Readonly<Record<string, unknown>>,
): request is CodeTerminalRequest {
  return actions.some((action) => action === request.action);
}

/**
 * The PTY scope for an authenticated owner client inside one Code session.
 * `channelPrefix` already binds project, worktree, and classification; the
 * session ID and owner marker keep these terminals separate from other
 * sessions and from model-opened terminals, which retain `channelPrefix`.
 */
export function ownerCodeTerminalScope(
  channelPrefix: string,
  session?: string,
): string {
  if (
    !/^coding:[^:]+:[^:]+:[A-Z]+:$/.test(channelPrefix) ||
    (session !== undefined && !sessionId.test(session))
  ) throw Error("Choose a coding session.");
  return session === undefined
    ? `${channelPrefix}owner`
    : `${channelPrefix}${session.toLowerCase()}:owner`;
}

export const codeTerminalTool: ToolDefinition = {
  name: "code_terminal",
  description:
    "Operate a persistent offline terminal in a disposable copy of the coding checkout. Use file tools or run_command outputs to publish changes.",
  parameters: {
    action: {
      type: "string",
      required: true,
      description: "Terminal operation.",
      enum: ["open", "read", "write", "resize", "close"],
    },
    terminal: { type: "string", description: "Terminal ID returned by open." },
    path: {
      type: "string",
      description: "Starting repository directory for open, such as repo/src.",
    },
    rows: {
      type: "integer",
      description: "Terminal height for open or resize.",
    },
    cols: {
      type: "integer",
      description: "Terminal width for open or resize.",
    },
    cursor: {
      type: "number",
      description: "Byte cursor returned by the preceding read.",
    },
    input: {
      type: "string",
      description:
        "Up to 16384 bytes of terminal input. Include a carriage return to submit a command.",
    },
  },
};

export const codeTerminalModelOutputBytes = 1500;

export function nativeCodeTerminalCall(
  request: CodeTerminalRequest,
  maxOutputBytes = 16_384,
) {
  switch (request.action) {
    case "terminal_open":
      return {
        name: "shell_open",
        args: {
          command: "exec /bin/sh -i",
          mode: "hands-free",
          ...(request.rows !== undefined && { rows: request.rows }),
          ...(request.cols !== undefined && { cols: request.cols }),
        },
      };
    case "terminal_read":
      return {
        name: "shell_read",
        args: {
          session_id: request.terminal,
          since_cursor: request.cursor ?? 0,
          max_bytes: maxOutputBytes,
          max_lines: 240,
        },
      };
    case "terminal_resize":
      return {
        name: "shell_send",
        args: {
          session_id: request.terminal,
          rows: request.rows,
          cols: request.cols,
        },
      };
    case "terminal_write":
      return {
        name: "shell_send",
        args: {
          session_id: request.terminal,
          text: request.input,
          wait: false,
        },
      };
    case "terminal_close":
      return { name: "shell_close", args: { session_id: request.terminal } };
    case "terminal_list":
      return { name: "shell_list", args: {} };
  }
}

export function createCodeTerminals(
  sessions = createTerminalSessions(),
) {
  return {
    async execute(
      request: CodeTerminalRequest,
      options: {
        readonly scope: string;
        readonly current: () => boolean;
        readonly signal?: AbortSignal;
        readonly open?: TerminalProjectSnapshot;
        readonly maxOutputBytes?: number;
        readonly readOnOpen?: boolean;
        /**
         * Owner clients receive `lost: true` instead of an error when an
         * authorized request names a PTY that no longer exists in its scope.
         */
        readonly reportLost?: boolean;
      },
    ): Promise<string> {
      const { scope, current, signal, open, maxOutputBytes } = options;
      if (!current() || signal?.aborted) {
        throw Error("The Code terminal is unavailable.");
      }
      const run = (request: CodeTerminalRequest) => {
        const call = nativeCodeTerminalCall(request, maxOutputBytes);
        return sessions.execute(call.name, call.args, scope, current, signal);
      };
      const decode = (response: string) => {
        if (response.startsWith("Error:")) throw Error(response.slice(7));
        return JSON.parse(response);
      };
      const read = async (terminal: string, cursor: unknown) => {
        const page = decode(
          await run({ action: "terminal_read", terminal, cursor }),
        );
        return JSON.stringify({
          terminal,
          output: page.output,
          cursor: page.cursor,
          running: page.running,
          more: page.more === true,
          ...(page.omitted && { omitted: true }),
          ...(typeof page.exit_code === "number" &&
            { exitCode: page.exit_code }),
        });
      };
      if (request.action === "terminal_open") {
        if (!open) throw Error("An authorized checkout snapshot is required.");
        const call = nativeCodeTerminalCall(request, maxOutputBytes);
        const started = decode(
          await sessions.execute(
            call.name,
            call.args,
            scope,
            current,
            signal,
            undefined,
            undefined,
            undefined,
            { ...open, retained: () => true },
          ),
        );
        const terminal: string = started.session_id;
        if (options.readOnOpen === false) {
          return JSON.stringify({
            terminal,
            output: "",
            cursor: 0,
            running: started.state === "running",
          });
        }
        try {
          return await read(terminal, 0);
        } catch (error) {
          await sessions.discardUnpublished(terminal, scope);
          throw error;
        }
      }
      const inventory = async () => {
        const listed = decode(await run({ action: "terminal_list" }));
        return (listed.sessions as {
          session_id: string;
          state: string;
          idle_ms: number;
          stop_reason?: string;
        }[]).map((entry) => ({
          terminal: entry.session_id,
          running: entry.state === "running" && !entry.stop_reason,
          idleMs: entry.idle_ms,
        }));
      };
      if (request.action === "terminal_list") {
        return JSON.stringify({ terminals: await inventory() });
      }
      if (
        request.action === "terminal_read" && request.terminal === undefined
      ) {
        if (!options.reportLost || request.cursor !== undefined) {
          throw Error("Choose a Code terminal.");
        }
        return JSON.stringify({
          data: sessions.observeControlledCodeTerminal(
            scope,
            request.lines,
            current,
            signal,
          ),
        });
      }
      const terminal = request.terminal;
      if (typeof terminal !== "string" || !uuid.test(terminal)) {
        throw Error("Choose a Code terminal.");
      }
      try {
        if (request.action === "terminal_read") {
          return await read(terminal, request.cursor);
        }
        if (
          request.action === "terminal_write" ||
          request.action === "terminal_resize"
        ) {
          const sent = decode(await run(request));
          return JSON.stringify({ terminal, running: sent.running });
        }
        decode(await run(request));
        return JSON.stringify({ terminal, running: false });
      } catch (error) {
        // A missing PTY in an authorized scope is a lost process, not a reconnect failure.
        if (
          options.reportLost && current() && !signal?.aborted &&
          !(await inventory()).some((entry) => entry.terminal === terminal)
        ) {
          return JSON.stringify({ terminal, running: false, lost: true });
        }
        throw error;
      }
    },
    discardUnpublished: sessions.discardUnpublished,
    closeScope: sessions.closeScope,
    close: sessions.close,
  };
}
