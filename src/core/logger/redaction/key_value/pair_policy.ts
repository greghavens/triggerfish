/**
 * Masking of secret-named key=value pairs in text (`password=…`,
 * `"token":"…"`, `api key: …`, `token: { … }`), and the full text
 * redactors `redactErrorText` / `redactLogText` that apply the secret
 * rules followed by the pair pass. Values are read by quoting style,
 * bracket structure, or context (prose, URL query, JSON); status words,
 * small counts, count-only usage structures, and secret references are
 * kept; every scan is bounded or skipped past, so the pass stays linear.
 *
 * @module
 */

import {
  ERROR_TEXT_SECRET_RULES,
  MASK,
  NON_SECRET_VALUE_PATTERN,
  redactCredentialText,
} from "../secret_patterns.ts";
import {
  hasQuotedName,
  JSON_VALUE_END,
  type PairScanState,
  QUERY_VALUE_END,
  readQuotedSpan,
  readUnquotedSpan,
  readValueQuote,
  type TextSpan,
  UNQUOTED_VALUE_END,
} from "./scalar_reader.ts";
import {
  readInlineStructureSpan,
  readJsonStructureSpan,
} from "./structure_reader.ts";
import { readYamlBlockSpan } from "./yaml_reader.ts";

/**
 * Two-word key names ("API key: x", "secret key = x", "client secret: x").
 */
const SPACED_KEY_NAME = String
  .raw`(?:api|secret|access|private|account|license|client|signing|encryption)[ _-]key|(?:client|app|application|shared|webhook|signing|consumer|api)[ _-]secret`;

/**
 * Key names: a run of name characters with optional `.segment` and
 * `[index]` parts (`token.value`, `token[0]`, `db.password`).
 */
const DOTTED_KEY_NAME = String
  .raw`[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+|\[[A-Za-z0-9_-]{0,40}\])*`;

/**
 * Name and separator of a key=value, key: value, "key":"value",
 * 'key': 'value' or backslash-escaped \"key\":\"value\" pair (at any
 * escape depth up to fifteen backslashes: `\\\"key\\\":`, four levels
 * of JSON.stringify, or any run below that). The
 * lookbehind anchors the name at the start of its run, keeping the scan
 * linear; the value is read in code (see readKeyValueSpan), so a
 * non-secret pair never hides a later pair inside its value.
 */
const KEY_VALUE_PATTERN = new RegExp(
  String
    .raw`(?<![A-Za-z0-9_.\]-])(${SPACED_KEY_NAME}|${DOTTED_KEY_NAME})(\\{0,15}["'\x60]?[^\S\r\n]{0,20}[=:]\s{0,20})`,
  "gi",
);

/**
 * Name of a secret in a Triggerfish secret reference: an identifier
 * (`github_pat`, `provider:anthropic:apiKey`), never starting with a digit.
 */
const SECRET_REFERENCE_NAME = String.raw`[A-Za-z_][A-Za-z0-9_.:/-]{0,127}`;

/**
 * Triggerfish secret references name a secret without containing it:
 * `secret:github_pat` and `{{secret:github_pat}}`, as a value or as the
 * pair `secret` + `:` + name. They stay readable so config problems can be
 * diagnosed. Decision: only an unquoted identifier-shaped name after a
 * bare `secret:` counts as a reference; `secret: x` (a space),
 * `secret:"x"` (quoted), `secret:123456`, and two-word names
 * (`client secret:x`, see SPACED_KEY_NAME) are masked.
 */
const SECRET_REFERENCE_PATTERN = new RegExp(
  String.raw`^(?:\{\{)?secret:${SECRET_REFERENCE_NAME}(?:\}\})?$`,
  "i",
);

/**
 * An identifier-shaped secret name (the value of a `secret:` pair), with
 * the closing braces of `{{secret:name}}` that the value read keeps.
 */
const SECRET_REFERENCE_NAME_PATTERN = new RegExp(
  `^${SECRET_REFERENCE_NAME}\\}{0,2}$`,
);

/** Characters that put a key=value pair inside a URL query. */
const QUERY_PAIR_LEAD = /[?&;]/;

/** Names that are file names (`token_store.ts:41:17` in a stack). */
const FILE_NAME_PATTERN =
  /\.(?:[cm]?[jt]sx?|json|ya?ml|toml|md|py|rs|go|log|txt|sh)$/i;

/**
 * Names that contain a secret-shaped word but describe a token rather than
 * carry one (`tokenizer`, `token_type`, `token_endpoint`, `tokenUsage`).
 */
const NON_SECRET_NAME_PATTERN =
  /tokenizer$|token[_-]?(?:type|endpoint|url|uri|usage)$/i;

/** Secret-shaped words that make a key=value name secret. */
const SECRET_NAME_PATTERN =
  /secret|passw(?:or)?d|pwd|token|api[ _-]?key|apikey|access[ _-]?key|account[ _-]?key|private[ _-]?key|credential/i;

/**
 * Count-like names (`max_tokens`, `tokenCount`, `token_limit`) whose small
 * numeric values are diagnostics rather than secrets.
 */
const COUNT_NAME_PATTERN =
  /tokens$|tokens[_-]?details$|token[_-]?(?:count|limit|budget|usage)$/i;

/**
 * One token of a count-only structure under a count-like name: a bracket,
 * comma, whitespace, a YAML list dash, a lowercase-initial identifier key
 * (`"cached_tokens":`, `input:`, never a credential-like `S3CR…:`), or a
 * count of at most 9 digits. Provider usage blocks
 * (`"prompt_tokens_details":{"cached_tokens":0}`, `"tokens":[1,2,3]`,
 * `tokens:\n  input: 5`) consist only of these; any string value makes the
 * structure maskable.
 */
const COUNT_STRUCTURE_TOKEN =
  /\s+|[[\]{},]|-(?=[^\S\n])|(\\?["']?)[a-z][A-Za-z0-9_]{0,39}\1\s*:|\d{1,9}(?:\.\d{1,9})?(?![\d.])/y;

/**
 * Start of a count structure: an array or object, or a YAML block whose
 * first line is a list item or a `key: ` entry (`input: 5`). A lone
 * `key:` is not a structure.
 */
const COUNT_STRUCTURE_START =
  /^(?:[[{]|-[^\S\n]|[a-z][A-Za-z0-9_]{0,39}:[^\S\n])/;

/** A count of at most 9 digits: `4096`, `1,234`, `12.5`. */
const COUNT_NUMBER = String
  .raw`(?:\d{1,9}|\d{1,3}(?:,\d{3}){1,2})(?:\.\d{1,9})?`;

/**
 * Count values under count-like names: a count, optionally approximate
 * (`~4000`) or a ratio (`4096/200000`). Never more than 9 digits a part,
 * so a numeric credential is still masked.
 */
const COUNT_VALUE_PATTERN = new RegExp(
  `^~?${COUNT_NUMBER}(?:/${COUNT_NUMBER})?$`,
);

/**
 * Mask secrets in text taken from an Error: the general credential
 * shapes plus PEM keys, cookies, Authorization/x-api-key headers, URL
 * userinfo, bot/webhook paths, secret-named query parameters and
 * key=value pairs, and short Bearer/Bot tokens. Status words
 * (`expired`, `undefined`) are kept, and so are small numbers under
 * count-like names (`max_tokens: 100000`); every other number is masked.
 */
export function redactErrorText(text: string): string {
  const ruled = ERROR_TEXT_SECRET_RULES.reduce(
    (current, [pattern, replacement]) => current.replace(pattern, replacement),
    redactCredentialText(text),
  );
  return redactKeyValuePairs(ruled);
}

/**
 * True when a key=value name is secret-shaped and not a file name or a
 * name that only describes a token (`token_type`, `tokenizer`).
 */
function isSecretKeyName(name: string): boolean {
  return SECRET_NAME_PATTERN.test(name) && !FILE_NAME_PATTERN.test(name) &&
    !NON_SECRET_NAME_PATTERN.test(name);
}

/** A key=value value as read, and whether it was quoted (`"…"`, `«…»`). */
interface PairValue {
  readonly text: string;
  readonly quoted: boolean;
}

/**
 * True when the pair is a secret reference, not a secret: a reference
 * value (`secret:name`, `{{secret:name}}`, quoted or not, as in a JSON
 * config), or the bare pair `secret:name`. In the pair form the name must
 * be unquoted: `secret:"hunter2"` quotes a value, not a reference.
 */
function isSecretReference(match: RegExpExecArray, value: PairValue): boolean {
  if (SECRET_REFERENCE_PATTERN.test(value.text)) return true;
  return !value.quoted && /^secret$/i.test(match[1]) && match[2] === ":" &&
    SECRET_REFERENCE_NAME_PATTERN.test(value.text);
}

/**
 * True when a secret-named pair's value is a secret, not a diagnostic. A
 * lone punctuation character (`Unexpected token: }` from a JSON parser)
 * carries no secret.
 */
function isSecretKeyValue(match: RegExpExecArray, value: PairValue): boolean {
  const name = match[1];
  const text = value.text;
  if (text === "" || isSecretReference(match, value)) return false;
  if (/^[^A-Za-z0-9]$/.test(text)) return false;
  if (NON_SECRET_VALUE_PATTERN.test(text)) return false;
  if (!COUNT_NAME_PATTERN.test(name)) return true;
  return !COUNT_VALUE_PATTERN.test(text) && !isCountStructure(text);
}

/** True when a whole value is a structure holding only counts. */
function isCountStructure(value: string): boolean {
  if (!COUNT_STRUCTURE_START.test(value)) return false;
  COUNT_STRUCTURE_TOKEN.lastIndex = 0;
  while (COUNT_STRUCTURE_TOKEN.lastIndex < value.length) {
    if (!COUNT_STRUCTURE_TOKEN.test(value)) return false;
  }
  return true;
}

/**
 * Longest key=value value that can be exempt from masking. Status words,
 * small counts, and secret references are all shorter, so a pair is
 * judged from at most this many characters and only a value that will be
 * masked (and skipped past) is read in full: the scan stays linear even
 * when unmasked pairs repeat (`token:secret:token:secret:…`).
 */
const MAX_EXEMPT_VALUE_CHARS = 128;

/** Unquoted-value terminators for the pair's context (JSON, URL, prose). */
function selectValueEnd(text: string, match: RegExpExecArray): RegExp {
  if (hasQuotedName(match)) return JSON_VALUE_END;
  const inQuery = QUERY_PAIR_LEAD.test(text[match.index - 1] ?? "");
  return inQuery ? QUERY_VALUE_END : UNQUOTED_VALUE_END;
}

/**
 * Span of an unquoted value by context: a JSON array/object under a quoted
 * name, a YAML block or inline structure under an unquoted name, else a
 * plain run (URL query values are always plain runs).
 */
function readUnquotedValueSpan(
  text: string,
  match: RegExpExecArray,
  bounds: TextSpan,
  state: PairScanState,
): TextSpan {
  const valueEnd = selectValueEnd(text, match);
  if (valueEnd === QUERY_VALUE_END) {
    return readUnquotedSpan(text, valueEnd, bounds);
  }
  if (hasQuotedName(match)) {
    return /[[{]/.test(text[bounds.start] ?? "")
      ? readJsonStructureSpan(text, match, bounds)
      : readUnquotedSpan(text, valueEnd, bounds);
  }
  return readYamlBlockSpan(text, match, bounds, state) ??
    readInlineStructureSpan(text, bounds, valueEnd, state) ??
    readUnquotedSpan(text, valueEnd, bounds);
}

/**
 * Span of the value of the key=value pair `match`, scanning at most
 * `maxChars` characters (`cut` set when the value runs past them). A value
 * that is exactly a mask is exempt (NON_SECRET_WORDS); one that merely
 * starts with a mask (`[REDACTED]+tail`) is read and masked whole.
 */
function readKeyValueSpan(
  text: string,
  match: RegExpExecArray,
  maxChars: number,
  state: PairScanState,
): TextSpan {
  const at = match.index + match[0].length;
  const quote = readValueQuote(text, at);
  const start = at + (quote?.[0].length ?? 0);
  const end = Math.min(text.length, start + maxChars);
  const bounds = { start, end, cut: end < text.length };
  if (quote) return readQuotedSpan(text, quote[1], bounds);
  return readUnquotedValueSpan(text, match, bounds, state);
}

/**
 * Span to mask for a secret-named pair, or undefined when its value is
 * exempt (a status word, small count, reference, or an exact mask). The
 * value is judged from a bounded peek and read in full only when the peek
 * was cut (see MAX_EXEMPT_VALUE_CHARS); a full read that ends short (a
 * prose opener that never closed, `Unexpected token: { …`) is judged the
 * same way, so a long line does not change the verdict.
 */
function findSecretValueSpan(
  text: string,
  match: RegExpExecArray,
  state: PairScanState,
): TextSpan | undefined {
  const peekChars = MAX_EXEMPT_VALUE_CHARS + 1;
  const peek = readKeyValueSpan(text, match, peekChars, state);
  const span = peek.cut
    ? readKeyValueSpan(text, match, text.length, state)
    : peek;
  if (span.end - span.start > MAX_EXEMPT_VALUE_CHARS) return span;
  const value: PairValue = {
    text: text.slice(span.start, span.end),
    quoted: span.start > match.index + match[0].length,
  };
  return isSecretKeyValue(match, value) ? span : undefined;
}

/**
 * Mask a value, keeping every «» delimiter inside it: each run of text
 * between delimiters becomes one mask (`a«b` → `[REDACTED]«[REDACTED]`),
 * so masking never consumes, moves, or adds a provenance delimiter.
 */
function maskValueSegments(value: string): string {
  if (!/[«»]/.test(value)) return MASK;
  return value.split(/([«»])/).map((part) =>
    part === "" || part === "«" || part === "»" ? part : MASK
  ).join("");
}

/** The previous mask of a key=value pass, and its pair's separator. */
interface MaskedRange {
  readonly start: number;
  readonly end: number;
  /** True when the masked pair was `name: value` (no `=`). */
  readonly colonSeparated: boolean;
}

/**
 * True when the pair's value is read: its name is secret-shaped, or its
 * name was swallowed by the previous mask (fail closed: the reader can no
 * longer see which name the value belongs to). A name after the mask's
 * first character (`token=abc;key: x`) is always swallowed. A name at the
 * very start is the masked value itself: after `=` it is judged by its own
 * shape (`token=abc: connection refused`), so masking never chains through
 * `key=value: detail` prose; after `:` it is a nested key
 * (`token: value: x`, YAML flattened onto one line), and a name whose value
 * is on the next line (`token=sid=\n  x`) is a YAML key: both stay
 * swallowed.
 */
function isMaskablePair(match: RegExpExecArray, masked: MaskedRange): boolean {
  if (match.index >= masked.end) return isSecretKeyName(match[1]);
  if (match.index > masked.start || masked.colonSeparated) return true;
  return match[2].includes("\n") || isSecretKeyName(match[1]);
}

/**
 * Mask values of secret-named key=value pairs. A value is read only for
 * secret-shaped names, an exempt value is judged from a bounded peek, and
 * a masked value is skipped as a whole, so the work stays linear. A pair
 * whose name lies inside an earlier masked value but whose value starts at
 * or after its end (`token=abc,password: x`) is still masked.
 */
function redactKeyValuePairs(text: string): string {
  const parts: string[] = [];
  const state: PairScanState = {
    proseScanFailedUntil: 0,
    lineStart: 0,
    lineBreak: -1,
  };
  let masked: MaskedRange = { start: 0, end: 0, colonSeparated: false };
  for (const match of text.matchAll(KEY_VALUE_PATTERN)) {
    if (match.index + match[0].length < masked.end) continue;
    if (!isMaskablePair(match, masked)) continue;
    const span = findSecretValueSpan(text, match, state);
    if (!span) continue;
    const value = text.slice(span.start, span.end);
    parts.push(text.slice(masked.end, span.start), maskValueSegments(value));
    masked = { ...span, colonSeparated: !match[2].includes("=") };
  }
  parts.push(text.slice(masked.end));
  return parts.join("");
}

/**
 * Mask secrets in one plain (non-Error) log string with the full secret
 * rule set used for Error text — the general credential shapes plus PEM
 * keys, cookies, headers, URL userinfo and query keys, webhook paths,
 * and key=value pairs — but without «» tagging (plain log text is
 * trusted) and without truncation: every rule runs in linear time, so
 * the whole string is masked and no unredacted tail can be emitted.
 * Text with no secret shape is returned unchanged.
 */
export function redactLogText(text: string): string {
  return redactErrorText(text);
}
