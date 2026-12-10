/**
 * Log input sanitization — truncation, escaping, and provenance tagging.
 *
 * Pure functions for sanitizing external (untrusted) data before it enters
 * log files. Provenance delimiters «» (U+00AB/U+00BB) mark attacker-controlled
 * content throughout the log lifecycle so log_reader.ts can scope injection
 * scanning to those regions without touching trusted log content.
 *
 * @module
 */

/** Maximum bytes allowed for a sanitized external field value. */
export const MAX_EXTERNAL_BYTES = 256;

/** Byte length of a string once UTF-8 encoded. */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** Byte-truncate a string at a UTF-8-safe boundary. */
function truncateUtf8(value: string, maxBytes: number): string {
  // fatal: false replaces any incomplete multibyte sequence at the cut with U+FFFD.
  // Always round-trips (even under the cap) so lone surrogates become U+FFFD.
  const encoded = new TextEncoder().encode(value);
  return new TextDecoder("utf-8", { fatal: false }).decode(
    encoded.slice(0, maxBytes),
  );
}

/**
 * Flatten line endings, strip control characters (tab kept), and escape
 * provenance delimiters in an already-truncated string.
 */
function neutralizeExternal(value: string): string {
  // Normalize line endings to a single space.
  let result = value.replace(/\r\n|\r|\n/g, " ");
  // Strip null byte and control characters U+0000–U+0008, U+000B–U+001F, U+007F.
  //    Preserves tab (U+0009). \n and \r were already replaced above.
  // deno-lint-ignore no-control-regex
  result = result.replace(/[\x00-\x08\x0B-\x1F\x7F]/g, "");
  // Escape provenance delimiters to prevent injection via nested delimiters.
  result = result.replace(/\u00AB/g, "\u2039"); // « → ‹
  result = result.replace(/\u00BB/g, "\u203A"); // » → ›
  return result;
}

/**
 * Sanitize a string from an external (untrusted) origin for safe log writing.
 *
 * Operations applied in order:
 * 1. Byte-truncate to MAX_EXTERNAL_BYTES (UTF-8 boundary-safe via TextDecoder)
 * 2. Replace \r\n, \r, \n with a single space
 * 3. Strip null byte and ASCII control characters U+0001–U+001F
 *    (tab U+0009 is preserved) and U+007F
 * 4. Escape provenance delimiters: « (U+00AB) → ‹ (U+2039),  » (U+00BB) → › (U+203A)
 */
export function sanitizeExternal(value: string): string {
  return neutralizeExternal(truncateUtf8(value, MAX_EXTERNAL_BYTES));
}

/**
 * Sanitize external text that will be embedded in a JSON-encoded log
 * argument (e.g. Error messages and stacks), with an explicit byte cap.
 *
 * Same steps as `sanitizeExternal` but truncating to `maxBytes`, and every
 * control or format character (\p{Cc}, \p{Cf}: tab, newlines, U+0085,
 * zero-width and bidi controls) becomes a space. JSON would escape a tab
 * or newline to a literal `\t`/`\n`, and invisible characters can split
 * words, so either would let text slip past the `log_read` scanner's
 * `\s+` patterns; a space keeps the words apart where the scanner sees it.
 */
export function sanitizeExternalText(value: string, maxBytes: number): string {
  const spaced = truncateUtf8(value, maxBytes)
    .replace(/\r\n/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, " ");
  return neutralizeExternal(spaced);
}

/**
 * Wrap an external value in provenance delimiters «» after sanitizing.
 *
 * The delimiters (U+00AB / U+00BB) mark attacker-controlled content in log
 * lines so log_reader.ts can scope injection scanning to those regions only.
 */
export function tagExternal(value: string): string {
  return `\u00AB${sanitizeExternal(value)}\u00BB`;
}

/**
 * Escape provenance delimiters in trusted text placed around tagged
 * fields (« → ‹, » → ›), so the only delimiters in a tagged line are the
 * ones tagExternal adds.
 */
function escapeDelimiters(text: string): string {
  return text.replace(/\u00AB/g, "\u2039").replace(/\u00BB/g, "\u203A");
}

/**
 * Text of an external field value, for untyped callers: a string as is,
 * `undefined` as "" (as before), anything else through String(), which
 * also renders a symbol instead of throwing.
 */
export function externalFieldText(value: unknown): string {
  if (typeof value === "string") return value;
  return value === undefined ? "" : String(value);
}

/**
 * Format a log message with provenance-tagged external fields.
 *
 * Each value in `externalFields` is sanitized and wrapped in «» delimiters
 * so that log_reader.ts can identify and scan only attacker-controlled
 * content. Field names are sanitized the same way (unwrapped), and any «
 * or » in the trusted `message` is escaped, so the line holds exactly one
 * « and one » per field: the logger masks each field on its own by
 * splitting there. A missing fields map counts as empty.
 *
 * @example
 * formatTaggedEntry("WS upgrade", { origin: "http://evil.com", ua: "curl" })
 * // → "WS upgrade origin=«http://evil.com» ua=«curl»"
 */
export function formatTaggedEntry(
  message: string,
  externalFields: Record<string, string>,
): string {
  const head = escapeDelimiters(String(message));
  const fieldPairs = Object.entries(externalFields ?? {});
  if (fieldPairs.length === 0) return head;
  const tagged = fieldPairs
    .map(([k, v]) =>
      `${sanitizeExternal(k)}=${tagExternal(externalFieldText(v))}`
    )
    .join(" ");
  return `${head} ${tagged}`;
}
