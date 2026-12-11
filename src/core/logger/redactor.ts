/**
 * Secret-redaction backstop for structured log arguments.
 *
 * Deep-walks the structured args passed to the logger and masks values
 * that look like credentials: values under secret-shaped keys (apiKey,
 * token, authorization, …) and bearer-like credential strings anywhere
 * in string values. This complements — never replaces — per-call-site
 * discipline about what gets logged.
 *
 * Error instances (whose name/message/stack/cause are non-enumerable and
 * would otherwise serialize as `{}`) are expanded into plain records —
 * name, message, stack (minus its `name: message` header), own
 * enumerable properties, and `cause` / AggregateError `errors` /
 * SuppressedError `error`+`suppressed`. Error text routinely carries
 * upstream content (URLs, headers, response bodies), so inside an Error
 * subtree:
 * - every string is redacted with extra secret shapes, then sanitized,
 *   byte-capped, and «»-tagged as external content so `log_read` scans
 *   it for injection;
 * - every field read is guarded so a hostile getter or proxy yields
 *   "[unreadable]" instead of throwing out of the logger;
 * - text bytes and object nodes share one budget per log argument, and
 *   arrays, object keys, and binary buffers are capped.
 * Values outside Error subtrees are redacted exactly as before.
 *
 * The audit log (`audit.ts`) intentionally bypasses this: it captures
 * raw forensic content and is never read by LLM-facing tools.
 *
 * The implementation lives in `redaction/`, split by concept; this module
 * re-exports its public API so existing imports keep working.
 *
 * @module
 */

export {
  redactCredentialLines,
  redactCredentialText,
  redactErrorText,
  redactLogArgument,
  redactLogText,
  redactSecretValue,
} from "./redaction/mod.ts";
