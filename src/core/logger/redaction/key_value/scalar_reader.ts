/**
 * Spans of key=value values, and the readers for scalar values: quoted
 * values (any quote, escaped quotes up to fifteen backslashes deep, «»
 * fields) and plain unquoted runs. Also holds the span types and scan
 * state shared by the structure and YAML readers.
 *
 * @module
 */

/**
 * Opening token of a quoted key=value value: a quote preceded by up to
 * fifteen backslashes (`"`, `\"`, `\\\"` in escaped JSON), closed by the same
 * token. A `log.ext` field (`token=«value»`) is quoted by its «»
 * delimiters, so its value is masked inside them and both are kept.
 */
const VALUE_QUOTE_PATTERN = /\\{0,15}["'`]|«/y;

/** Longest quoted value masked through its closing quote. */
const MAX_QUOTED_VALUE_CHARS = 1024;

/** Line breaks a quoted value may span before it counts as unterminated. */
const MAX_QUOTED_VALUE_LINES = 8;

/** Characters that end an unquoted key=value value. */
export const UNQUOTED_VALUE_END = /[\s«»]/;

/** Characters that end an unquoted value inside a URL query (`?a=1&b=2`). */
export const QUERY_VALUE_END = /[\s«»&#]/;

/**
 * Characters that end an unquoted value after a quoted name: in JSON
 * (`"tokens":4096,"x":1}`) such values are numbers, booleans, or null.
 */
export const JSON_VALUE_END = /[\s«»,}\]]/;

/**
 * Closing brackets and quotes kept outside an unquoted mask when the value
 * holds no matching opener (`(token=abc)`), keyed by closer.
 */
const VALUE_CLOSERS: Readonly<Record<string, string>> = {
  ")": "(",
  "]": "[",
  "}": "{",
  ">": "<",
  "'": "'",
  '"': '"',
  "`": "`",
};

/** Most unmatched closers peeled off the end of one unquoted value. */
const MAX_TRAILING_CLOSERS = 3;

/** Half-open [start, end) range of text. */
export interface TextSpan {
  readonly start: number;
  readonly end: number;
  /** True when the scan stopped at its limit before the value ended. */
  readonly cut: boolean;
}

/** Where a quoted-value scan stopped, and whether at the closing quote. */
interface QuotedScan {
  readonly end: number;
  readonly closed: boolean;
}

/** Backslashes immediately before index `at`. */
function countBackslashesBefore(text: string, at: number): number {
  let run = 0;
  while (at - run > 0 && text[at - run - 1] === "\\") run++;
  return run;
}

/**
 * True when the closing quote token starts at `i`. A one-character quote
 * relies on the caller skipping backslash escapes. An escaped quote token
 * with n backslashes (`\"` n=1, `\\\"` n=3) closes when the whole backslash
 * run before its quote is n modulo 2(n+1): each escaping level doubles the
 * backslashes, so a deeper-escaped quote (`\\\"` inside `\"…\"`) or an
 * escaped backslash before the close (`\\\\\"`) is read correctly.
 */
export function isClosingQuote(
  text: string,
  close: string,
  i: number,
): boolean {
  if (!text.startsWith(close, i)) return false;
  const level = close.length - 1;
  if (level === 0) return true;
  const run = countBackslashesBefore(text, i + level);
  return run % (2 * (level + 1)) === level;
}

/**
 * Scan a quoted value for its closing token across at most
 * MAX_QUOTED_VALUE_LINES line breaks and MAX_QUOTED_VALUE_CHARS
 * characters. «» delimiters before the closing quote are inside the value:
 * it is masked on both sides of them and they are kept (maskValueSegments).
 */
function scanQuotedValue(
  text: string,
  close: string,
  bounds: TextSpan,
): QuotedScan {
  const limit = Math.min(bounds.end, bounds.start + MAX_QUOTED_VALUE_CHARS);
  let lines = 0;
  for (let i = bounds.start; i < limit; i++) {
    if (isClosingQuote(text, close, i)) return { end: i, closed: true };
    if (text[i] === "\n" && ++lines > MAX_QUOTED_VALUE_LINES) {
      return { end: i, closed: false };
    }
    if (close.length === 1 && text[i] === "\\") i++;
  }
  return { end: limit, closed: false };
}

/** First line break at or after `start`, or `end`. */
export function findLineEnd(text: string, start: number, end: number): number {
  const at = text.indexOf("\n", start);
  return at < 0 || at > end ? end : at;
}

/**
 * Span of a quoted value: through the closing quote when it is in reach
 * (see scanQuotedValue), else — an unterminated quote — to the end of the
 * line, «» delimiters included (masked around, never consumed). `cut`
 * asks for a full read when the peek ran out first.
 */
export function readQuotedSpan(
  text: string,
  close: string,
  bounds: TextSpan,
): TextSpan {
  const scan = scanQuotedValue(text, close, bounds);
  if (scan.closed) return { start: bounds.start, end: scan.end, cut: false };
  if (scan.end === bounds.end && bounds.cut) return { ...bounds };
  const end = findLineEnd(text, bounds.start, bounds.end);
  return { start: bounds.start, end, cut: end === bounds.end && bounds.cut };
}

/** Occurrences of one character in a string. */
function countChar(text: string, char: string): number {
  let count = 0;
  for (const c of text) if (c === char) count++;
  return count;
}

/** True when `body` holds no opener for the closer that follows it. */
function lacksOpener(body: string, close: string): boolean {
  const open = VALUE_CLOSERS[close];
  if (open === close) return countChar(body, open) % 2 === 0;
  return countChar(body, open) <= countChar(body, close);
}

/**
 * Length of an unquoted value once characters that belong to the
 * surrounding text are dropped: one sentence `.` or `,` (`token=abc.`;
 * never a run such as `..`), then closers with no opener in the value
 * (`(token=abc)`). Everything else, `!!` and `?` included, stays inside
 * the mask: a secret may end in punctuation, and the dropped characters
 * are only separators, never value characters with a partner.
 */
export function trimValueRun(run: string): number {
  let end = run.length;
  if (end > 1 && /[.,]/.test(run[end - 1]) && !/[.,;:!?]/.test(run[end - 2])) {
    end--;
  }
  for (let i = 0; i < MAX_TRAILING_CLOSERS && end > 1; i++) {
    const close = run[end - 1];
    if (!Object.hasOwn(VALUE_CLOSERS, close)) break;
    if (!lacksOpener(run.slice(0, end - 1), close)) break;
    end--;
  }
  return end;
}

/** Span of an unquoted value: to its terminator or limit, minus trailers. */
export function readUnquotedSpan(
  text: string,
  valueEnd: RegExp,
  bounds: TextSpan,
): TextSpan {
  let end = bounds.start;
  while (end < bounds.end && !valueEnd.test(text[end])) end++;
  if (end === bounds.end && bounds.cut) return { ...bounds };
  const run = text.slice(bounds.start, end);
  return {
    start: bounds.start,
    end: bounds.start + trimValueRun(run),
    cut: false,
  };
}

/** Backslashes before the quote of a quoted name (`\\\"key\\\":` → 3). */
export function nameEscapeLevel(match: RegExpExecArray): number {
  return /^\\*/.exec(match[2])?.[0].length ?? 0;
}

/** True when the pair's name is quoted (JSON / quoted-key contexts). */
export function hasQuotedName(match: RegExpExecArray): boolean {
  return /^\\*["'`]/.test(match[2]);
}

/** Length of a sticky pattern's match at `at` (0 when it does not match). */
export function stickyMatchLength(
  pattern: RegExp,
  text: string,
  at: number,
): number {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0].length ?? 0;
}

/** Per-call state of one key=value pass (see readProseStructureSpan). */
export interface PairScanState {
  /** Prose openers are not scanned again before this index. */
  proseScanFailedUntil: number;
  /** Start of the line last located (see locateLine). */
  lineStart: number;
  /** Line break ending that line, or the text length. */
  lineBreak: number;
}

/** Opening and closing tokens of a quoted value starting at `at`, if any. */
export function readValueQuote(
  text: string,
  at: number,
): readonly [string, string] | undefined {
  VALUE_QUOTE_PATTERN.lastIndex = at;
  const open = VALUE_QUOTE_PATTERN.exec(text)?.[0];
  if (open === undefined) return undefined;
  return [open, open === "«" ? "»" : open];
}
