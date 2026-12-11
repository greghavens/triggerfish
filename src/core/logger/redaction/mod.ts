/**
 * Secret redaction for log output: the public API of the redaction
 * subsystem (see `../redactor.ts` for the full design notes).
 *
 * The structured walk is requested first so that `../sanitizer.ts` is
 * still the first module evaluated, as it was when this code was one file.
 *
 * @module
 */

export { redactLogArgument, redactSecretValue } from "./value_walk.ts";
export { redactErrorText, redactLogText } from "./key_value/mod.ts";
export { redactCredentialLines, redactCredentialText } from "./secret_patterns.ts";
