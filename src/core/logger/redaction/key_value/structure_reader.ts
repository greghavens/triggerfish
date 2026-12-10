/**
 * Readers for array and object values: JSON structures under quoted
 * names, and inline structures under unquoted names (Deno.inspect output
 * with its class tags, data-like brackets, prose brackets that close).
 *
 * @module
 */

import { NON_SECRET_VALUE_PATTERN } from "../secret_patterns.ts";
import {
  isClosingQuote,
  JSON_VALUE_END,
  nameEscapeLevel,
  type PairScanState,
  stickyMatchLength,
  type TextSpan,
  trimValueRun,
} from "./scalar_reader.ts";

/** A JavaScript identifier as Deno.inspect prints a class name. */
const INSPECT_NAME = String.raw`[A-Za-z_$][\w$]{0,63}`;

/**
 * Class tag Deno.inspect prints before an object or array, and the
 * spaces after it: part of the value. Covers `Token { … }`,
 * `myClass { … }`, `Foo.Bar { … }`, `Map(1) { … }`, `Token(2) [Map] { … }`,
 * `Buffer(4) [Uint8Array] [ … ]`, `[Object: null prototype] { … }`,
 * `[Token: null prototype] { … }`, `[class X] { … }`, `[Function: f] { … }`,
 * and `<ref *1> { … }`, and the source-like forms `Token<string> { … }`
 * (one level of nested generics), `new Token { … }`, and
 * `class Token extends Base { … }` (the prefix only before a capitalized,
 * `_`, or `$` name: `new value {x: 1}` is prose). Group 1 is a `new`/`class` prefix,
 * group 2 a class name, and group 3 its generics, size, subtag, and base
 * class; a bare name with neither is checked against the status words
 * (see inspectTagLength).
 */
const INSPECT_TAG_PATTERN = new RegExp(
  String
    .raw`(?:<ref \*\d{1,6}> )?(?:(?:\[${INSPECT_NAME}: null prototype\]|\[(?:class|(?:Async)?(?:Generator)?Function)(?:[: ][^\[\]\n]{0,64})?\]|((?:(?:new|class) (?=[A-Z_$]))?)(${INSPECT_NAME}(?:\.${INSPECT_NAME}){0,7})((?:<[^<>\n]{0,64}(?:<[^<>\n]{0,64}>[^<>\n]{0,64})?>)?(?:\(\d{1,9}\))?(?: \[${INSPECT_NAME}(?:\(\d{1,9}\))?\])?(?: extends ${INSPECT_NAME}(?:\.${INSPECT_NAME}){0,7})?))[^\S\n]{1,8})?`,
  "y",
);

/**
 * An array or object after an unquoted name that reads as data, not prose:
 * the opener is followed by a closer, (escaped) quote, nested opener,
 * number, or a
 * key and `:` / `=` / `=>` / `,` (`{ value: …`, `[S3CR, x]`, `[\n  'a'`), never
 * by a sentence (`Unexpected token: { in JSON`). The PEM rule's own
 * `[REDACTED PRIVATE KEY]` marker counts as a closed value, so text glued
 * to it is masked with it.
 */
const INLINE_STRUCTURE_START =
  /\[REDACTED PRIVATE KEY\]|[{[][^\S\n]*(?:\n\s*)?(?:[\]}"'`[{<\d\\-]|[\w$.-]{1,64}[^\S\n]*(?::|=>?|,|\]|\}))/y;

/** Where a bracket-structure scan stopped, and whether at its closer. */
interface StructureScan {
  /** Just past the matching closer, or the bound when unclosed. */
  readonly end: number;
  readonly closed: boolean;
}

/**
 * How closers are matched in a structure scan: `strict` requires the
 * closer of the innermost opener (a mismatch leaves the structure unclosed);
 * `lenient` lets any closer close it (prose, see readProseStructureSpan).
 */
type BracketMatching = "strict" | "lenient";

/** Open brackets of one structure scan, and whether a closer mismatched. */
interface StructureCursor {
  readonly closers: string[];
  readonly matching: BracketMatching;
  failed: boolean;
}

/**
 * Index just past the quoted string opened at `at` (`"…"`, `'…'`, or
 * `` `…` ``, with backslash escapes), or `end` when it is unterminated.
 */
function skipPlainString(text: string, at: number, end: number): number {
  const quote = text[at];
  for (let i = at + 1; i < end; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === quote) return i + 1;
  }
  return end;
}

/**
 * Index just past an escaped JSON string opened by `quote` (`\"`, `\\\"`)
 * at `at`, or `end` when it is unterminated (see isClosingQuote).
 */
function skipEscapedString(
  text: string,
  at: number,
  end: number,
  quote: string,
): number {
  for (let i = at + quote.length; i < end; i++) {
    if (isClosingQuote(text, quote, i)) return i + quote.length;
  }
  return end;
}

/** Record one bracket: push an opener, pop a (matching) closer. */
function trackBracket(char: string, cursor: StructureCursor): void {
  if (char === "[" || char === "{") {
    cursor.closers.push(char === "[" ? "]" : "}");
  } else if (char === "]" || char === "}") {
    const expected = cursor.closers.pop();
    if (expected !== char && cursor.matching === "strict") cursor.failed = true;
  }
}

/**
 * Advance a structure scan past the token at `i` (a string, a bracket, or
 * one other character) and return the next index. `quote` is the escaped
 * string token for escaped JSON, or "" for plain text.
 */
function stepStructure(
  text: string,
  i: number,
  end: number,
  cursor: StructureCursor,
  quote: string,
): number {
  if (quote !== "" && text.startsWith(quote, i)) {
    return skipEscapedString(text, i, end, quote);
  }
  if (quote === "" && /["'`]/.test(text[i])) {
    return skipPlainString(text, i, end);
  }
  trackBracket(text[i], cursor);
  return i + 1;
}

/**
 * Scan an array or object starting at `bounds.start` for its matching
 * closer, skipping brackets inside strings: `"`, `'` and `` ` `` strings
 * in plain text (JSON, Python, Deno.inspect), escaped strings in escaped
 * JSON (`escapeLevel` backslashes before each quote). «» delimiters do not
 * end the structure. A mismatched closer under `strict` matching, an
 * unterminated string, or no closer before the bound leaves it unclosed.
 */
function findStructureEnd(
  text: string,
  bounds: TextSpan,
  escapeLevel: number,
  matching: BracketMatching = "strict",
): StructureScan {
  const quote = escapeLevel > 0 ? "\\".repeat(escapeLevel) + '"' : "";
  const cursor: StructureCursor = { closers: [], matching, failed: false };
  let i = bounds.start;
  while (i < bounds.end && !cursor.failed) {
    i = stepStructure(text, i, bounds.end, cursor, quote);
    if (cursor.closers.length === 0 && !cursor.failed) {
      return { end: i, closed: true };
    }
  }
  return { end: bounds.end, closed: false };
}

/** Index of the first `valueEnd` character at or after `start`, or `end`. */
function extendValueRun(
  text: string,
  start: number,
  end: number,
  valueEnd: RegExp,
): number {
  let at = start;
  while (at < end && !valueEnd.test(text[at])) at++;
  return at;
}

/**
 * Span of an array/object value under a quoted (JSON) name: through its
 * matching closer and any text glued to it (`["a"]tail`) up to the next
 * JSON terminator. An unclosed or unparseable structure fails closed: it
 * is masked to the end of the text («» delimiters kept).
 */
export function readJsonStructureSpan(
  text: string,
  match: RegExpExecArray,
  bounds: TextSpan,
): TextSpan {
  const scan = findStructureEnd(text, bounds, nameEscapeLevel(match));
  if (!scan.closed && bounds.cut) return { ...bounds };
  const end = scan.closed
    ? extendValueRun(text, scan.end, bounds.end, JSON_VALUE_END)
    : bounds.end;
  if (end === bounds.end && bounds.cut) return { ...bounds };
  return { start: bounds.start, end, cut: false };
}

/**
 * Longest structure scanned after an opener that reads as prose
 * (`Unexpected token: { in JSON …`): a closed one is masked whole.
 */
const MAX_PROSE_STRUCTURE_CHARS = 4096;

/**
 * Span through the closer of a closed structure after an unquoted name,
 * plus any text glued to it, trimmed of trailing punctuation in the glued
 * part only (the closer may follow a "]" inside a string).
 */
function closedInlineSpan(
  text: string,
  bounds: TextSpan,
  closeEnd: number,
  valueEnd: RegExp,
): TextSpan {
  const end = extendValueRun(text, closeEnd, bounds.end, valueEnd);
  if (end === bounds.end && bounds.cut) return { ...bounds };
  const trimmed = bounds.start + trimValueRun(text.slice(bounds.start, end));
  return { start: bounds.start, end: Math.max(closeEnd, trimmed), cut: false };
}

/**
 * Span of a data-like structure after an unquoted name (see
 * INLINE_STRUCTURE_START), its inspect class tag included. One that does
 * not close (over-long, an apostrophe in a bare word, a mismatched closer)
 * fails closed: it is masked to the end of the text, so the work is
 * always skipped past.
 */
function readDataStructureSpan(
  text: string,
  bounds: TextSpan,
  opener: number,
  valueEnd: RegExp,
): TextSpan {
  const scan = findStructureEnd(text, { ...bounds, start: opener }, 0);
  if (scan.closed) return closedInlineSpan(text, bounds, scan.end, valueEnd);
  return bounds.cut ? { ...bounds } : { ...bounds, cut: false };
}

/**
 * Span of a structure after an unquoted name whose opener reads as prose:
 * masked whole when it closes (any closer closes the innermost opener, as
 * prose brackets need not pair) within MAX_PROSE_STRUCTURE_CHARS, else
 * undefined (read as plain text). After a failed scan no prose opener is
 * scanned again inside the scanned range, so the work stays linear;
 * data-like openers there are still scanned.
 */
function readProseStructureSpan(
  text: string,
  bounds: TextSpan,
  valueEnd: RegExp,
  state: PairScanState,
): TextSpan | undefined {
  if (bounds.start < state.proseScanFailedUntil) return undefined;
  const limit = Math.min(bounds.end, bounds.start + MAX_PROSE_STRUCTURE_CHARS);
  const scan = findStructureEnd(text, { ...bounds, end: limit }, 0, "lenient");
  if (scan.closed) return closedInlineSpan(text, bounds, scan.end, valueEnd);
  if (limit === bounds.end && bounds.cut) return { ...bounds };
  state.proseScanFailedUntil = limit;
  return undefined;
}

/**
 * Length of the inspect class tag at `at` (see INSPECT_TAG_PATTERN), or 0.
 * A bare status word is not a class name (`Token: Expired {code: 401}`,
 * `api key: Missing { header: x }`): that value is the word, judged alone.
 * A prefixed or sized tag is always a class (`Set(1) { … }`).
 */
function inspectTagLength(text: string, at: number): number {
  INSPECT_TAG_PATTERN.lastIndex = at;
  const tag = INSPECT_TAG_PATTERN.exec(text);
  if (!tag) return 0;
  const isBareStatusWord = tag[1] === "" && tag[3] === "" &&
    NON_SECRET_VALUE_PATTERN.test(tag[2]);
  return isBareStatusWord ? 0 : tag[0].length;
}

/**
 * Span of an array/object value after an unquoted name, or undefined when
 * the value does not start with an opener or is prose that does not close.
 */
export function readInlineStructureSpan(
  text: string,
  bounds: TextSpan,
  valueEnd: RegExp,
  state: PairScanState,
): TextSpan | undefined {
  const opener = bounds.start + inspectTagLength(text, bounds.start);
  if (stickyMatchLength(INLINE_STRUCTURE_START, text, opener) > 0) {
    return readDataStructureSpan(text, bounds, opener, valueEnd);
  }
  if (!/[[{]/.test(text[bounds.start] ?? "")) return undefined;
  return readProseStructureSpan(text, bounds, valueEnd, state);
}
