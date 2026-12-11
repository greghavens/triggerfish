/**
 * Secret shapes recognised in text: the secret-shaped object key pattern,
 * credential-shaped substrings (`redactCredentialText`), the rules applied
 * to Error and log text (PEM keys, cookies, Authorization headers, URL
 * userinfo, bot and webhook paths, provider key prefixes, short Bearer/Bot
 * tokens, secret-named query parameters), the status words that are never
 * secrets, and the shared mask marker.
 *
 * @module
 */

/** Keys whose values are masked wholesale (case-insensitive). */
const SECRET_KEY_PATTERN =
  /secret|token|password|api[_-]?key|authorization|cookie|credential|client_token|secret_id|license[_-]?key|private[_-]?key/i;

/**
 * Credential-shaped substrings masked inside any string value:
 * Bearer/Basic auth headers, common API-key prefixes (sk-, xox*-, gh*_,
 * AKIA), and JWT triplets. Deliberately conservative so ordinary log
 * text is never mangled.
 */
const CREDENTIAL_TEXT_PATTERN =
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9+/._=-]{8,}|\bsk-[A-Za-z0-9_-]{16,}|\bxox[baprs]-[A-Za-z0-9-]{10,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/;

/** Global twin of CREDENTIAL_TEXT_PATTERN for replacement passes. */
const CREDENTIAL_TEXT_PATTERN_GLOBAL = new RegExp(
  CREDENTIAL_TEXT_PATTERN.source,
  "g",
);

/**
 * Characters that end a credential value in error text. Includes the «»
 * provenance delimiters: masking must never consume a `log.ext` field
 * boundary or the tag around Error text.
 */
const VALUE_END = String.raw`\s"',;&#}<>)«»`;

/**
 * Status words that follow secret-shaped names in error text but are not
 * secrets (`token: expired`, `apiKey: undefined`); matched only as the
 * whole value. Numbers are never exempt here: numeric passwords, OTPs and
 * OAuth codes are real secrets (see COUNT_NAME_PATTERN for the one
 * numeric exemption).
 */
const NON_SECRET_WORDS =
  "undefined|null|none|nil|empty|expired|invalid|missing|denied|not|no|incorrect|required|unset|revoked|absent|unknown|true|false|forbidden|unauthorized|malformed|permission|failed|rejected|configured|provided|present|ok|valid|set|loaded|cached|stored|saved|refreshed|refreshing|rotated|rotating|resolved|generated|updated|cleared|removed|deleted|verified|validated|available|enabled|disabled|pending|\\[REDACTED\\]";

/** NON_SECRET_WORDS as a whole-value lookahead body for the rules. */
const NON_SECRET_VALUE = String
  .raw`(?:${NON_SECRET_WORDS})(?![^${VALUE_END}])`;

/** NON_SECRET_WORDS matched against an extracted key=value value. */
const NON_SECRET_VALUE_PATTERN = new RegExp(`^(?:${NON_SECRET_WORDS})$`, "i");

/** Words after "Bearer" that describe the scheme rather than carry it. */
const BEARER_PROSE = String
  .raw`(?:token|tokens|header|scheme|auth[a-z]*|is|was|must|should|${NON_SECRET_VALUE})(?![A-Za-z0-9+/._~=-])`;

/** Build one global, case-insensitive Error-text rule. */
function errorRule(
  source: string,
  replacement: string,
): readonly [RegExp, string] {
  return [new RegExp(source, "gi"), replacement];
}

/**
 * Additional secret shapes masked only in Error-derived text, applied in
 * order after CREDENTIAL_TEXT_PATTERN. Every repetition before a fixed
 * anchor is bounded so matching stays linear on hostile input.
 */
const ERROR_TEXT_SECRET_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // PEM private-key blocks (to the END line, the end of the text, or a
  // «» provenance delimiter, which masking must never swallow).
  errorRule(
    String
      .raw`-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[^«»]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$|(?=[«»]))`,
    "[REDACTED PRIVATE KEY]",
  ),
  // Cookie / Set-Cookie header values (whole header value): to the closing
  // quote when the value is quoted (`"cookie":"a=b"`), else to the end of
  // the line, never past a «» delimiter.
  errorRule(
    String
      .raw`\b((?:set-)?cookie"?\s{0,10}[:=]\s{0,10}["«]?)(?!${NON_SECRET_VALUE})(?:(?<=")[^"«»\r\n]+|(?<!")[^\s"«»][^\r\n«»]*)`,
    "$1[REDACTED]",
  ),
  // Authorization / Proxy-Authorization header values with any scheme.
  errorRule(
    String
      .raw`\b((?:proxy-)?authorization"?\s{0,10}[:=]\s{0,10}["«]?)(?!${NON_SECRET_VALUE})(?:(?:bearer|basic|token|bot|digest|apikey)\s{1,10})?[^${VALUE_END}]+`,
    "$1[REDACTED]",
  ),
  // URL userinfo password: scheme://user:password@host
  errorRule(
    String
      .raw`(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/?#@:«»]{0,128}:)[^\s/?#@«»]{1,512}@`,
    "$1[REDACTED]@",
  ),
  // Telegram bot token in API paths: /bot<id>:<token>
  errorRule(String.raw`\/bot\d{1,20}:[A-Za-z0-9_-]+`, "/bot[REDACTED]"),
  // Slack incoming-webhook and Discord webhook secret paths.
  errorRule(
    String
      .raw`\/services\/T[A-Za-z0-9]{1,40}\/B[A-Za-z0-9]{1,40}\/[A-Za-z0-9]+`,
    "/services/[REDACTED]",
  ),
  errorRule(
    String.raw`\/api\/webhooks\/\d{1,30}\/[A-Za-z0-9_-]+`,
    "/api/webhooks/[REDACTED]",
  ),
  // Slack app-level / rotating tokens and Google API keys.
  errorRule(
    String
      .raw`\bxapp-[A-Za-z0-9-]{10,}|\bxoxe[.a-z]{0,10}-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{30,}`,
    "[REDACTED]",
  ),
  // Discord bot tokens: "Bot <token>".
  errorRule(String.raw`\b(Bot)\s{1,10}[A-Za-z0-9._-]{20,}`, "$1 [REDACTED]"),
  // Short Bearer credentials below the general rule's 8 chars.
  errorRule(
    String.raw`\b(bearer)\s{1,10}(?!${BEARER_PROSE})[A-Za-z0-9+/._~=-]+`,
    "$1 [REDACTED]",
  ),
  // URL query/fragment parameters with secret-shaped names.
  errorRule(
    String
      .raw`([?&;#](?:[A-Za-z0-9_.-]{0,40}(?:key|token|secret|passw(?:or)?d|pwd|signature|credential|session[_-]?id)|code|sig|auth|authorization|sid)=)(?!${NON_SECRET_VALUE})[^&\s"'#<>)«»]+`,
    "$1[REDACTED]",
  ),
];

/** Replacement marker for masked values. */
const MASK = "[REDACTED]";

/** Mask credential-shaped substrings in a string (no-op when clean). */
export function redactCredentialText(text: string): string {
  // test() first keeps the hot path allocation-free for ordinary strings.
  if (!CREDENTIAL_TEXT_PATTERN.test(text)) return text;
  return text.replace(CREDENTIAL_TEXT_PATTERN_GLOBAL, MASK);
}

/** Mask credential matches before numbered source lines are selected or rendered. */
export function redactCredentialLines(text: string): string {
  if (!CREDENTIAL_TEXT_PATTERN.test(text)) return text;
  return text.replace(CREDENTIAL_TEXT_PATTERN_GLOBAL, (match) =>
    match.replace(/[^\r\n]+/g, MASK)
  );
}

/** Shared with the other redaction modules; not part of the public API. */
export {
  ERROR_TEXT_SECRET_RULES,
  MASK,
  NON_SECRET_VALUE_PATTERN,
  SECRET_KEY_PATTERN,
};
