/**
 * Validate a local terminal request before changing terminal state.
 * @module
 */

import { RE2JS } from "re2js";

/** These fixed diagnostics are safe to return across the tool boundary. */
export class TerminalRequestError extends Error {}

export const inputLimit = 16 * 1024;
export const scrollbackLimit = 256 * 1024;
const encoder = new TextEncoder();
type Args = Record<string, unknown>;

export function fields(args: Args, allowed: readonly string[]) {
  if (Object.keys(args).some((key) => !allowed.includes(key))) {
    throw new TerminalRequestError("Unsupported terminal parameter.");
  }
}

function string(value: unknown, name: string, limit: number): string {
  if (
    typeof value !== "string" || value.length > limit ||
    !value.isWellFormed() ||
    encoder.encode(value).length > limit
  ) {
    throw new TerminalRequestError("Invalid " + name + ".");
  }
  return value;
}

function choice<T extends string>(
  value: unknown,
  allowed: readonly T[],
  defaultValue: T,
): T {
  if (value === undefined) return defaultValue;
  if (!allowed.some((item) => item === value)) {
    throw new TerminalRequestError("Unsupported terminal option.");
  }
  return value as T;
}

function number(
  value: unknown,
  name: string,
  min: number,
  max: number,
  defaultValue: number,
) {
  if (value === undefined) return defaultValue;
  if (
    typeof value !== "number" || !Number.isSafeInteger(value) || value < min ||
    value > max
  ) {
    throw new TerminalRequestError("Invalid " + name + ".");
  }
  return value;
}

function flag(value: unknown, name: string, defaultValue: boolean): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== "boolean") {
    throw new TerminalRequestError("Invalid " + name + ".");
  }
  return value;
}

function array(value: unknown, name: string, limit: number): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) {
    throw new TerminalRequestError("Invalid " + name + ".");
  }
  return value;
}

function expression(value: unknown): RE2JS {
  const pattern = string(value, "terminal expression", 256);
  if (!pattern) throw new TerminalRequestError("Empty terminal expression.");
  try {
    const compiled = RE2JS.compile(pattern);
    if (compiled.programSize() <= 1024) return compiled;
  } catch { /* Error messages may include the original expression. */ }
  throw new TerminalRequestError("Invalid or oversized terminal expression.");
}

export function terminalDimensions(args: Args) {
  return {
    rows: number(args.rows, "rows", 2, 100, 24),
    cols: number(args.cols, "cols", 2, 240, 80),
  };
}

export function openParameters(args: Args) {
  fields(args, [
    "command",
    "mode",
    "rows",
    "cols",
    "quiet_ms",
    "startup_grace_ms",
    "prompt_regex",
    "watch",
    "network",
    "proxy",
  ]);
  const command = string(args.command ?? "", "command", 8192);
  if (!command.trim()) {
    throw new TerminalRequestError(
      "Pass a nonempty command that starts the program you intend to run. Use /bin/sh to open a shell for interactive input.",
    );
  }
  if (command.includes("\0")) {
    throw new TerminalRequestError(
      "A terminal command cannot contain NUL bytes.",
    );
  }
  const mode = choice(
    args.mode,
    ["interactive", "hands-free", "dispatch", "monitor"] as const,
    "hands-free",
  );
  const watch = array(args.watch, "watch", 8).map(expression);
  if (
    (mode === "monitor") !== (watch.length > 0) ||
    (args.watch !== undefined && mode !== "monitor")
  ) {
    throw new TerminalRequestError(
      "Only monitor mode accepts a required nonempty watch list.",
    );
  }
  const network = flag(args.network, "network", false);
  const proxy = args.proxy === undefined ? undefined : (() => {
    const value = string(args.proxy, "proxy", 2048);
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:"
        ? value
        : undefined;
    } catch {
      return undefined;
    }
  })();
  if (args.proxy !== undefined && (!network || !proxy)) {
    throw new TerminalRequestError(
      "A terminal proxy requires network mode and one HTTP(S) URL.",
    );
  }
  return {
    command,
    mode,
    watch,
    network,
    ...(proxy && { proxy }),
    ...terminalDimensions(args),
    quiet: number(args.quiet_ms, "quiet_ms", 1, 120000, 8000),
    grace: number(args.startup_grace_ms, "startup_grace_ms", 0, 120000, 15000),
    prompt: args.prompt_regex === undefined
      ? undefined
      : expression(args.prompt_regex),
  };
}

const keys = new Map(Object.entries({
  enter: "\r",
  return: "\r",
  tab: "\t",
  esc: "\x1b",
  escape: "\x1b",
  backspace: "\x7f",
  space: " ",
  up: "\x1b[A",
  down: "\x1b[B",
  right: "\x1b[C",
  left: "\x1b[D",
  home: "\x1b[H",
  end: "\x1b[F",
  pageup: "\x1b[5~",
  pagedown: "\x1b[6~",
  delete: "\x1b[3~",
  insert: "\x1b[2~",
}));

function namedKey(value: unknown) {
  const key = string(value, "key", 16).trim().toLowerCase();
  const named = keys.get(key);
  if (named !== undefined) return named;
  if (/^ctrl\+[a-z[\\]$/.test(key)) {
    return String.fromCharCode(key.charCodeAt(5) & 31);
  }
  throw new TerminalRequestError("Unknown terminal key.");
}

export function sendParameters(args: Args) {
  fields(args, [
    "session_id",
    "text",
    "submit",
    "keys",
    "hex",
    "paste",
    "wait",
    "prompt_regex",
    "quiet_ms",
    "timeout_ms",
  ]);
  const text = args.text === undefined
    ? ""
    : string(args.text, "text", inputLimit);
  const paste = args.paste === undefined
    ? ""
    : string(args.paste, "paste", inputLimit);
  const submit = flag(args.submit, "submit", false);
  const prefix = encoder.encode(
    text + (submit ? "\r" : "") +
      array(args.keys, "keys", 256).map(namedKey).join(""),
  );
  const raw = array(args.hex, "hex", inputLimit).map((item) => {
    const hex = string(item, "hex", 4);
    if (!/^(?:0x)?[a-f0-9]{1,2}$/i.test(hex)) {
      throw new TerminalRequestError("Invalid terminal hex byte.");
    }
    return Number.parseInt(hex.replace(/^0x/i, ""), 16);
  });
  const suffix = encoder.encode(paste ? "\x1b[200~" + paste + "\x1b[201~" : "");
  const size = prefix.length + raw.length + suffix.length;
  if (!size || size > inputLimit) {
    throw new TerminalRequestError(
      "Terminal input must contain 1 to 16384 bytes.",
    );
  }
  const bytes = new Uint8Array(size);
  bytes.set(prefix);
  bytes.set(raw, prefix.length);
  bytes.set(suffix, prefix.length + raw.length);
  return {
    bytes,
    wait: flag(args.wait, "wait", true),
    quiet: number(args.quiet_ms, "quiet_ms", 1, 120000, 8000),
    timeout: number(args.timeout_ms, "timeout_ms", 1, 120000, 120000),
    prompt: args.prompt_regex === undefined
      ? undefined
      : expression(args.prompt_regex),
  };
}

export function readParameters(args: Args) {
  fields(args, [
    "session_id",
    "view",
    "since_cursor",
    "max_lines",
    "max_bytes",
    "drain",
  ]);
  const view = choice(args.view, ["stream", "screen"] as const, "stream");
  if (
    view === "screen" &&
    Object.keys(args).some((key) => key !== "session_id" && key !== "view")
  ) {
    throw new TerminalRequestError(
      "Stream pagination applies only to the stream view.",
    );
  }
  return {
    view,
    since: args.since_cursor === undefined ? undefined : number(
      args.since_cursor,
      "since_cursor",
      0,
      Number.MAX_SAFE_INTEGER,
      0,
    ),
    maxLines: number(args.max_lines, "max_lines", 1, scrollbackLimit, 200),
    maxBytes: number(args.max_bytes, "max_bytes", 1, scrollbackLimit, 8192),
    drain: flag(args.drain, "drain", false),
  };
}
