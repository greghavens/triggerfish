/**
 * Shell command path extraction and classification.
 *
 * Parses file/directory paths from opaque shell command strings so that
 * `run_command` can participate in resource classification, taint
 * escalation, and write-down prevention.
 *
 * @module
 */

import { resolve } from "@std/path";
import type { ClassificationLevel } from "../types/classification.ts";
import { maxClassification } from "../types/classification.ts";
import type { PathClassifier } from "./path_classification.ts";
import { expandTilde } from "./path_classification.ts";

// ─── Types ───────────────────────────────────────────────────────────────────

/** Result of classifying paths extracted from a shell command. */
export interface CommandClassificationResult {
  readonly classification: ClassificationLevel;
  readonly resolvedPaths: readonly string[];
}

// ─── Shell operator splitting ────────────────────────────────────────────────

/**
 * Split a command string on shell operators (`|`, `;`, `&&`, `||`),
 * respecting single and double quoted regions.
 */
export function splitOnShellOperators(command: string): readonly string[] {
  return splitShellCommandSegments(command).map((segment) => segment.text);
}

/** A command segment and whether its stdin is fed by a preceding `|`. */
export interface ShellCommandSegment {
  readonly text: string;
  /** True only when the separator before this segment is a single `|`. */
  readonly pipedStdin: boolean;
}

/**
 * Split a command string like {@link splitOnShellOperators}, recording for
 * each segment whether it receives the previous segment's stdout as stdin.
 * Only `|` pipes; `;`, `&&` and `||` start a stage with its own stdin.
 */
export function splitShellCommandSegments(
  command: string,
): readonly ShellCommandSegment[] {
  const segments: ShellCommandSegment[] = [];
  const state = { inSingle: false, inDouble: false, substDepth: 0 };
  let current = "";
  let pipedStdin = false;
  let i = 0;
  while (i < command.length) {
    const consumed = consumeNonOperatorChar(command, i, state);
    const op = consumed === null && !isInQuotedOrSubst(state)
      ? matchSplitOperator(command, i)
      : 0;
    if (op > 0) {
      segments.push({ text: current, pipedStdin });
      pipedStdin = command.slice(i, i + op) === "|";
      current = "";
    } else current += consumed?.text ?? command[i];
    i += op > 0 ? op : consumed?.width ?? 1;
  }
  segments.push({ text: current, pipedStdin });
  return segments;
}

/** Quote/substitution tracking state for the operator splitter. */
interface SplitState {
  inSingle: boolean;
  inDouble: boolean;
  substDepth: number;
}

/** True while inside quotes or a command-substitution span. */
function isInQuotedOrSubst(state: SplitState): boolean {
  return state.inSingle || state.inDouble || state.substDepth > 0;
}

/**
 * Consume a quote, escape, or substitution-boundary character, mutating the
 * tracking state. Returns the literal text to append and its width, or null
 * when the character is an ordinary one the caller must handle.
 */
function consumeNonOperatorChar(
  command: string,
  i: number,
  state: SplitState,
): { text: string; width: number } | null {
  const ch = command[i];
  if (ch === "'" && !state.inDouble) {
    state.inSingle = !state.inSingle;
    return { text: ch, width: 1 };
  }
  if (ch === '"' && !state.inSingle) {
    state.inDouble = !state.inDouble;
    return { text: ch, width: 1 };
  }
  if (ch === "\\" && !state.inSingle && i + 1 < command.length) {
    return { text: ch + command[i + 1], width: 2 };
  }
  return consumeSubstBoundary(command, i, state);
}

/** Track `$( … )` nesting depth so operators inside do not split a segment. */
function consumeSubstBoundary(
  command: string,
  i: number,
  state: SplitState,
): { text: string; width: number } | null {
  if (state.inSingle || state.inDouble) return null;
  if (command[i] === "$" && command[i + 1] === "(") {
    state.substDepth++;
    return { text: "$(", width: 2 };
  }
  if (command[i] === ")" && state.substDepth > 0) {
    state.substDepth--;
    return { text: ")", width: 1 };
  }
  return null;
}

/** Return the width of a split operator at position i, or 0 if none. */
function matchSplitOperator(command: string, i: number): number {
  if (isTwoCharOperator(command, i)) return 2;
  if (isSingleCharOperator(command[i])) return 1;
  return 0;
}

/** Check for `&&` or `||` at position i. */
function isTwoCharOperator(command: string, i: number): boolean {
  const pair = command.slice(i, i + 2);
  return pair === "&&" || pair === "||";
}

/** Check for `|` or `;` (single-char operators). */
function isSingleCharOperator(ch: string): boolean {
  return ch === "|" || ch === ";";
}

// ─── Token-level parsing ─────────────────────────────────────────────────────

/** Redirect operator prefixes that indicate the next token is a file path. */
const REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
  ">",
  ">>",
  "<",
  "<<",
  "2>",
  "2>>",
  "&>",
]);

/**
 * Trailing shell metacharacters that leak into extracted tokens when an
 * operator abuts a path without surrounding whitespace (e.g. `cat /etc/shadow)`
 * inside a `$( … )` span). Stripping them prevents a real path like
 * `/etc/shadow)` from failing path-likeness checks and silently downgrading.
 */
const TRAILING_METACHARS = /[)`;&|]+$/;

/** Remove trailing shell metacharacters from an extracted path token. */
function stripTrailingMetachars(token: string): string {
  return token.replace(TRAILING_METACHARS, "");
}

/**
 * Tokenize a subcommand on whitespace, respecting single/double quotes
 * and backslash escapes. Strips surrounding quotes from tokens.
 */
function tokenizeRespectingQuotes(segment: string): readonly string[] {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let i = 0;

  while (i < segment.length) {
    const ch = segment[i];

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      i++;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      i++;
      continue;
    }
    if (ch === "\\" && !inSingle && i + 1 < segment.length &&
      !/^[A-Za-z]:(?:[/\\]|$)/.test(current)) {
      current += segment[i + 1];
      i += 2;
      continue;
    }

    if (!inSingle && !inDouble && isWhitespace(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      i++;
      continue;
    }

    current += ch;
    i++;
  }

  if (current.length > 0) {
    tokens.push(current);
  }

  return tokens;
}

/** Whitespace test for ASCII space and tab. */
function isWhitespace(ch: string): boolean {
  return ch === " " || ch === "\t";
}

// ─── Path detection ──────────────────────────────────────────────────────────

/** Windows drive letter prefix pattern: `C:\`, `D:/`, etc. */
const WINDOWS_DRIVE_RE = /^[A-Za-z]:[/\\]/;

/**
 * Determine whether a token looks like a filesystem path.
 *
 * YES:
 * - Starts with `/` (absolute Unix)
 * - Starts with `./`, `../`, or `~`
 * - Starts with a Windows drive letter (`C:\`, `D:/`)
 * - Contains `/` or `\`, does not start with `-`, does not contain `://`
 *
 * NO:
 * - Starts with `-` (flags)
 * - Contains `://` (URLs)
 * - Pure word with no path separators
 */
function isPathLikeToken(token: string): boolean {
  if (token.length === 0) return false;
  if (token.startsWith("-")) return false;
  if (token.includes("://")) return false;
  if (token === "." || token === "..") return true;
  if (token.startsWith("/")) return true;
  if (token.startsWith("./") || token.startsWith("../")) return true;
  if (token === "~" || token.startsWith("~/") || token.startsWith("~\\")) {
    return true;
  }
  if (WINDOWS_DRIVE_RE.test(token)) return true;
  if (
    (token.includes("/") || token.includes("\\")) && !token.startsWith("-")
  ) {
    return true;
  }
  return false;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Extract filesystem paths from a shell command string.
 *
 * Splits on shell operators, tokenizes each subcommand respecting quotes,
 * identifies redirect targets and path-like tokens, and returns a
 * deduplicated list.
 */
export function extractCommandPaths(
  command: string,
  includeBareOperands = false,
): readonly string[] {
  return collectCommandPaths(command, {
    includeBareOperands,
    skipInertRedirectDevices: false,
  });
}

/**
 * Extract the filesystem paths a shell command reads or writes as resources,
 * for classification.
 *
 * Same as {@link extractCommandPaths}, except a redirect to or from a data-free
 * pseudo-device (`2>/dev/null`, `>/dev/stderr`, `</dev/urandom`) is not a
 * resource and is omitted. Device paths that expose data (`/dev/sda`,
 * `/dev/mem`, `</dev/stdin`, `</dev/fd/3`) and every non-redirect operand
 * (`cat /dev/null`) are still returned.
 */
export function extractCommandResourcePaths(
  command: string,
): readonly string[] {
  return collectCommandPaths(command, {
    includeBareOperands: false,
    skipInertRedirectDevices: true,
  });
}

/**
 * Tokenize one command segment (quote-aware, quotes stripped) and drop every
 * redirect: the operator and its target, attached or separate. A word glued
 * to an input redirect (`secret` in `cat secret</dev/null`) is kept. What
 * remains is the command word and its arguments. Redirect targets are resources
 * reported by {@link extractCommandResourcePaths}, not arguments.
 */
export function extractSegmentArgumentWords(
  segment: string,
): readonly string[] {
  const words: string[] = [];
  let skipTarget = false;
  for (const token of tokenizeRespectingQuotes(segment)) {
    if (skipTarget) skipTarget = false;
    else if (REDIRECT_OPERATORS.has(token)) skipTarget = true;
    else {
      const word = extractAttachedRedirect(token)?.prefix ?? token;
      if (word.length > 0) words.push(word);
    }
  }
  return words;
}

/** Options controlling which tokens count as extracted paths. */
interface PathExtractionOptions {
  readonly includeBareOperands: boolean;
  readonly skipInertRedirectDevices: boolean;
}

/** Collect paths from every segment and substitution span of a command. */
function collectCommandPaths(
  command: string,
  options: PathExtractionOptions,
): readonly string[] {
  const paths = new Set<string>();
  for (const segment of splitOnShellOperators(command)) {
    const tokens = tokenizeRespectingQuotes(segment);
    collectPathsFromTokens(tokens, {
      ...options,
      paths,
      ddOperands: isDdCommand(tokens),
    });
    for (const inner of extractSubstitutionSpans(segment)) {
      for (const path of collectCommandPaths(inner, options)) paths.add(path);
    }
  }
  return [...paths];
}

/**
 * Extract the inner command text of every `$( … )` and backtick span.
 *
 * Command substitutions execute their contents as a subcommand, so any path
 * they reference (`cat $(echo /etc/shadow)`) is a real resource access that
 * must be classified. Returns the inner text for each span so the caller can
 * recurse. Nested `$( … )` are matched by depth; backticks are paired.
 */
export function extractSubstitutionSpans(segment: string): readonly string[] {
  const spans: string[] = [];
  collectDollarParenSpans(segment, spans);
  collectBacktickSpans(segment, spans);
  return spans;
}

/** Collect inner text of `$( … )` spans, honoring nested parentheses. */
function collectDollarParenSpans(segment: string, spans: string[]): void {
  let i = 0;
  while (i < segment.length) {
    if (segment[i] === "$" && segment[i + 1] === "(") {
      const inner = readBalancedParen(segment, i + 2);
      if (inner === null) return;
      spans.push(inner.text);
      i = inner.end;
      continue;
    }
    i++;
  }
}

/** Read a parenthesized span starting after `$(`; returns inner text + end. */
function readBalancedParen(
  segment: string,
  start: number,
): { text: string; end: number } | null {
  let depth = 1;
  let i = start;
  while (i < segment.length) {
    const ch = segment[i];
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return { text: segment.slice(start, i), end: i + 1 };
    }
    i++;
  }
  return null;
}

/** Collect inner text of paired backtick spans. */
function collectBacktickSpans(segment: string, spans: string[]): void {
  let i = 0;
  while (i < segment.length) {
    if (segment[i] === "`") {
      const close = segment.indexOf("`", i + 1);
      if (close === -1) return;
      spans.push(segment.slice(i + 1, close));
      i = close + 1;
      continue;
    }
    i++;
  }
}

/** Destination set plus extraction options for a token walk. */
interface PathSink extends PathExtractionOptions {
  readonly paths: Set<string>;
  /** True when the segment runs `dd`, whose `if=`/`of=` operands name files. */
  readonly ddOperands: boolean;
}

/** Pattern matching `VAR=value` env assignments before a command word. */
const ENV_ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** `dd` operands whose value is a file path: `if=` (read) or `of=` (write). */
const DD_FILE_OPERAND = /^(if|of)=(.+)$/;

/** True when a segment's command word (after `env`/`command`/`VAR=`) is `dd`. */
function isDdCommand(tokens: readonly string[]): boolean {
  const word = tokens.find((token) =>
    token !== "command" && token !== "env" && !ENV_ASSIGNMENT_TOKEN.test(token)
  );
  return word !== undefined && word.split("/").pop() === "dd";
}

/** Walk tokens, marking redirect targets and filtering path-like tokens. */
function collectPathsFromTokens(
  tokens: readonly string[],
  sink: PathSink,
): void {
  let pendingRedirect: string | null = null;
  for (const [index, token] of tokens.entries()) {
    if (pendingRedirect !== null) {
      addRedirectTarget(pendingRedirect, token, sink);
      pendingRedirect = null;
    } else if (REDIRECT_OPERATORS.has(token)) {
      pendingRedirect = token;
    } else {
      // Attached redirect: `>output.txt`, `2>/dev/null`, `xxd</etc/shadow`.
      const attached = extractAttachedRedirect(token);
      if (attached !== null) {
        addRedirectTarget(attached.operator, attached.target, sink);
        addOperandToken(attached.prefix, index, sink);
      } else addOperandToken(token, index, sink);
    }
  }
}

/** Add a non-redirect token as a path when it is path-like (or bare mode). */
function addOperandToken(token: string, index: number, sink: PathSink): void {
  const ddPaths = resolveDdOperandPaths(token, sink);
  if (ddPaths !== null) {
    for (const path of ddPaths) addPath(path, sink.paths);
    return;
  }
  const path = stripTrailingMetachars(token);
  const bare = sink.includeBareOperands && index > 0 &&
    !token.startsWith("-") && !token.includes("://");
  if (bare) addPath(path, sink.paths);
  else addIfPathLike(path, sink.paths);
}

/**
 * Paths named by a `dd`-style `if=`/`of=` operand, or null when the token is
 * not one. dd has no URL handling, so `if=x://…` is a path, resolved
 * lexically like any other. The value is a path when it contains `/`
 * (whatever the command word, so `sudo dd if=/etc/shadow` and `(dd if=/x)`
 * count), or when the command is `dd` and the operand is `of=` (a write
 * target, like `>`) or the caller wants bare operands. Data-free devices are omitted like redirects.
 */
function resolveDdOperandPaths(
  token: string,
  sink: PathSink,
): readonly string[] | null {
  const match = DD_FILE_OPERAND.exec(stripTrailingMetachars(token));
  if (match === null) return null;
  const [, key, value] = match;
  const named = value.includes("/") ||
    (sink.ddOperands && (key === "of" || sink.includeBareOperands));
  if (!named) return null;
  const inert = sink.skipInertRedirectDevices &&
    isInertRedirectDevice(key === "if" ? "<" : ">", value);
  return inert ? [] : [value];
}

/**
 * True when a `dd` `if=`/`of=` operand names a data-free device under the same
 * lists as redirects (`if=/dev/zero`, `of=/dev/null`).
 */
export function isInertDdDeviceOperand(word: string): boolean {
  const match = DD_FILE_OPERAND.exec(word);
  if (match === null) return false;
  return isInertRedirectDevice(match[1] === "if" ? "<" : ">", match[2]);
}

/**
 * Add a redirect target. Redirect targets are file paths by definition, even
 * bare filenames, unless the sink skips data-free pseudo-devices.
 */
function addRedirectTarget(
  operator: string,
  token: string,
  sink: PathSink,
): void {
  const target = stripTrailingMetachars(token);
  if (
    sink.skipInertRedirectDevices && isInertRedirectDevice(operator, target)
  ) {
    return;
  }
  addPath(target, sink.paths);
}

/** Output redirect operators (the target is written, never read). */
const OUTPUT_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
  ">",
  ">>",
  "2>",
  "2>>",
  "&>",
]);

/**
 * Pseudo-devices that discard writes or echo them to the command's own
 * captured output. No data is stored or disclosed by writing to them.
 */
const INERT_OUTPUT_DEVICES: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/stdout",
  "/dev/stderr",
  "/dev/fd/1",
  "/dev/fd/2",
]);

/**
 * Pseudo-devices whose reads return no stored data (empty, zeros, or random
 * bytes). `/dev/stdin` and `/dev/fd/N` are deliberately absent: they read
 * inherited streams whose content is unknown.
 */
const INERT_INPUT_DEVICES: ReadonlySet<string> = new Set([
  "/dev/null",
  "/dev/zero",
  "/dev/random",
  "/dev/urandom",
]);

/**
 * True when a redirect targets a data-free pseudo-device. Matching is exact:
 * any other spelling (`/dev//null`, `/dev/sda`) stays a classified resource.
 */
function isInertRedirectDevice(operator: string, target: string): boolean {
  if (OUTPUT_REDIRECT_OPERATORS.has(operator)) {
    return INERT_OUTPUT_DEVICES.has(target);
  }
  return operator === "<" && INERT_INPUT_DEVICES.has(target);
}

/** Add a non-empty token to the set unconditionally (redirect targets). */
function addPath(token: string, paths: Set<string>): void {
  if (token.length > 0) paths.add(token);
}

/** Add a token to the set only when it looks like a filesystem path. */
function addIfPathLike(token: string, paths: Set<string>): void {
  if (isPathLikeToken(token)) paths.add(token);
}

/**
 * Redirect operators ordered longest first, so an attached `2>>log` or `>>log`
 * matches its full operator instead of `2>`/`>` (which would leave the target
 * as `>log`).
 */
const REDIRECT_OPERATORS_LONGEST_FIRST: readonly string[] = [
  ...REDIRECT_OPERATORS,
].sort((a, b) => b.length - a.length);

/** A redirect operator attached to its target inside one token. */
interface AttachedRedirect {
  /** Word text before a mid-token operator (`secret` in `cat secret<in`). */
  readonly prefix: string;
  readonly operator: string;
  readonly target: string;
}

/**
 * Extract the operator and target from a token with an attached redirect.
 *
 * Handles both output redirects (`>output.txt`, `2>/dev/null`) and input
 * redirects attached to the reading command (`xxd</etc/shadow`, `cmd<<in`).
 * The operator may appear mid-token (`xxd<` … `path`), so we scan for the
 * first redirect operator and return everything after it.
 */
function extractAttachedRedirect(token: string): AttachedRedirect | null {
  for (const operator of REDIRECT_OPERATORS_LONGEST_FIRST) {
    if (token.startsWith(operator) && token.length > operator.length) {
      return { prefix: "", operator, target: token.slice(operator.length) };
    }
  }
  return extractMidTokenInputRedirect(token);
}

/** Split an input redirect attached to a command word: `xxd</etc/shadow`. */
function extractMidTokenInputRedirect(token: string): AttachedRedirect | null {
  const idx = token.indexOf("<");
  if (idx <= 0 || idx >= token.length - 1) return null;
  const operator = token[idx + 1] === "<" ? "<<" : "<";
  const target = token.slice(idx + operator.length);
  if (target.length === 0) return null;
  return { prefix: token.slice(0, idx), operator, target };
}

/**
 * Classify paths extracted from a shell command.
 *
 * Resolves each path (expanding `~` and resolving relative paths against
 * `workspaceCwd`), classifies via the provided `PathClassifier`, and
 * returns the highest classification found.
 *
 * CRITICAL: Uses classifyRealPath(), NOT classify(). run_command operates
 * on the real filesystem — "/" is the real root, not the sandbox workspace.
 * Using classify() would remap "/" to workspacePaths.basePath → PUBLIC,
 * bypassing taint escalation entirely. This bug has regressed multiple
 * times. DO NOT change classifyRealPath back to classify.
 */
export function classifyCommandPaths(opts: {
  readonly paths: readonly string[];
  readonly classifier: PathClassifier;
  readonly workspaceCwd: string;
}): CommandClassificationResult {
  const { paths, classifier, workspaceCwd } = opts;
  let highest: ClassificationLevel = "PUBLIC";
  const resolvedPaths: string[] = [];

  for (const raw of paths) {
    const expanded = expandTilde(raw);
    const absolute = expanded.startsWith("/")
      ? expanded
      : resolve(workspaceCwd, expanded);
    resolvedPaths.push(absolute);
    // CRITICAL: classifyRealPath — NOT classify(). See JSDoc above.
    const result = classifier.classifyRealPath(absolute);
    highest = maxClassification(highest, result.classification);
  }

  return { classification: highest, resolvedPaths };
}
