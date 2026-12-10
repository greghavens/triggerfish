/**
 * Structured logger with dual output (stderr + file).
 *
 * Call `initLogger()` once at startup to configure the global log level
 * and optional file writer. Then use `createLogger(component)` anywhere
 * to get a component-scoped Logger instance.
 *
 * Without `initLogger()`, loggers degrade gracefully to stderr-only at
 * INFO level — safe for tests and one-off scripts.
 *
 * Format: `[2026-02-17T14:30:45.123Z] [INFO] [gateway] message`
 * Console output goes to **stderr** to keep stdout clean for structured
 * CLI output.
 *
 * Secret masking: the message template and every structured argument
 * (plain strings at any depth, and Error objects) pass through the
 * redactor before any sink sees the line; see `redactor.ts` for scope.
 *
 * @module
 */

import type { LogLevel } from "./levels.ts";
import { shouldLog } from "./levels.ts";
import type { FileWriter } from "./writer.ts";
import { formatTaggedEntry } from "./sanitizer.ts";
import { redactLogArgument, redactLogText } from "./redactor.ts";

/** Logger interface — one method per severity level. */
export interface Logger {
  error(msg: string, ...args: unknown[]): void;
  warn(msg: string, ...args: unknown[]): void;
  info(msg: string, ...args: unknown[]): void;
  debug(msg: string, ...args: unknown[]): void;
  trace(msg: string, ...args: unknown[]): void;
  /**
   * Log a message with provenance-tagged external fields.
   *
   * Each value in `externalFields` is sanitized and wrapped in «» delimiters
   * before writing to the log. Existing callers using the five standard
   * methods above are unaffected.
   *
   * @example
   * log.ext("DEBUG", "WS upgrade", { origin: req.headers.get("origin") ?? "" })
   */
  ext(
    level: LogLevel,
    msg: string,
    externalFields: Record<string, string>,
  ): void;
}

/** Configuration for the global logger. */
export interface LoggerConfig {
  /** Minimum severity to emit. */
  readonly level: LogLevel;
  /** Optional file writer for persistent logging. */
  readonly fileWriter?: FileWriter;
  /** Write to stderr. Default: true. */
  readonly console?: boolean;
}

/** Global logger state. */
let globalLevel: LogLevel = "INFO";
let globalFileWriter: FileWriter | undefined;
let globalConsole = true;
let initialized = false;

/**
 * Initialize the global logger. Call once at startup.
 *
 * Subsequent calls override the previous configuration.
 */
export function initLogger(config: LoggerConfig): void {
  globalLevel = config.level;
  globalFileWriter = config.fileWriter;
  globalConsole = config.console ?? true;
  initialized = true;
}

/**
 * Shut down the global logger — flush and close the file writer.
 *
 * Safe to call even if `initLogger()` was never called.
 */
export async function shutdownLogger(): Promise<void> {
  if (globalFileWriter) {
    await globalFileWriter.close();
    globalFileWriter = undefined;
  }
  initialized = false;
}

/** Placeholder written when one structured arg cannot be serialized. */
const UNSERIALIZABLE_ARG = "[unserializable log argument]";

/**
 * Render one structured arg with the secret-redaction backstop applied.
 *
 * Never throws: a value that cannot be walked or JSON-encoded (BigInt,
 * throwing getter/toJSON, revoked proxy) is written as a fixed
 * placeholder so a log call can never fail the operation it describes.
 */
function formatRedactedArg(arg: unknown): string {
  try {
    const redacted = redactLogArgument(arg);
    return typeof redacted === "string" ? redacted : JSON.stringify(redacted);
  } catch {
    // The placeholder in the emitted line is the record of this failure;
    // logging it through the logger would recurse.
    return UNSERIALIZABLE_ARG;
  }
}

/**
 * Mask secret shapes in the message template. A non-string message
 * (possible only from untyped callers) is interpolated as before.
 */
function formatMessage(msg: string): string {
  return typeof msg === "string" ? redactLogText(msg) : `${msg}`;
}

/**
 * Mask secret shapes in a `log.ext` line one field at a time. The line is
 * split after each closing », so every piece holds one field's name, its
 * «, and its value (the first piece also holds the message). The sanitizer
 * turns any « or » inside a value into ‹ or ›, so only the tags' own
 * closers split the line: an unclosed quote or structure in one external
 * field cannot mask the fields after it. Plain messages and Error text are
 * not split, since there an attacker can supply ».
 */
function redactTaggedEntry(line: string): string {
  return line.split("\u00BB").map(redactLogText).join("\u00BB");
}

/**
 * Tag and mask a `log.ext` message. A non-string message with no fields
 * (possible only from untyped callers) is interpolated as before.
 */
function formatExtMessage(
  msg: string,
  externalFields: Record<string, string>,
): string {
  const tagged = formatTaggedEntry(msg, externalFields);
  return typeof tagged === "string" ? redactTaggedEntry(tagged) : `${tagged}`;
}

/**
 * Format a log line with timestamp, level, and component. `message` is
 * already secret-masked; every argument is masked here. The timestamp,
 * level, and component are fixed structure and are not.
 */
function formatLine(
  level: LogLevel,
  component: string,
  message: string,
  args: unknown[],
): string {
  const ts = new Date().toISOString();
  const extra = args.length > 0
    ? " " + args.map(formatRedactedArg).join(" ")
    : "";
  return `[${ts}] [${level}] [${component}] ${message}${extra}\n`;
}

/** Emit a single log line to stderr. */
function emitToConsole(line: string): void {
  Deno.stderr.writeSync(new TextEncoder().encode(line));
}

/** Fire-and-forget write to the file writer, logging failures to stderr. */
function emitToFileWriter(writer: FileWriter, line: string): void {
  writer.write(line).catch((err: unknown) => {
    emitToConsole(
      `[logger] File write failed: ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
  });
}

/** Write a formatted line to the configured outputs (stderr and/or file). */
function emitLogLine(line: string): void {
  if (globalConsole) emitToConsole(line);
  if (globalFileWriter) emitToFileWriter(globalFileWriter, line);
}

/** Dispatch a log line to configured outputs (stderr and/or file). */
function dispatchLogLine(
  level: LogLevel,
  component: string,
  msg: string,
  args: unknown[],
): void {
  if (!shouldLog(level, globalLevel)) return;
  emitLogLine(formatLine(level, component, formatMessage(msg), args));
}

/** Dispatch a `log.ext` line, masked field by field (redactTaggedEntry). */
function dispatchExtLine(
  level: LogLevel,
  component: string,
  msg: string,
  externalFields: Record<string, string>,
): void {
  if (!shouldLog(level, globalLevel)) return;
  const message = formatExtMessage(msg, externalFields);
  emitLogLine(formatLine(level, component, message, []));
}

/** Build a Logger object that delegates each severity to dispatchLogLine. */
function buildLoggerMethods(component: string): Logger {
  return {
    error(msg: string, ...args: unknown[]) {
      dispatchLogLine("ERROR", component, msg, args);
    },
    warn(msg: string, ...args: unknown[]) {
      dispatchLogLine("WARN", component, msg, args);
    },
    info(msg: string, ...args: unknown[]) {
      dispatchLogLine("INFO", component, msg, args);
    },
    debug(msg: string, ...args: unknown[]) {
      dispatchLogLine("DEBUG", component, msg, args);
    },
    trace(msg: string, ...args: unknown[]) {
      dispatchLogLine("TRACE", component, msg, args);
    },
    ext(level: LogLevel, msg: string, externalFields: Record<string, string>) {
      dispatchExtLine(level, component, msg, externalFields);
    },
  };
}

/**
 * Create a component-scoped logger.
 *
 * The returned Logger reads the global configuration set by `initLogger()`.
 * If `initLogger()` was never called, defaults to stderr-only at INFO.
 */
export function createLogger(component: string): Logger {
  return buildLoggerMethods(component);
}

/** Check whether the global logger has been initialized. */
export function isLoggerInitialized(): boolean {
  return initialized;
}
