/**
 * Walk of structured log arguments and the public structured entry
 * points: `redactSecretValue` (general credential masking, used outside
 * the logger as a detector) and `redactLogArgument` (the logger's full
 * plain-string masking). Error instances are handed to the Error walk.
 *
 * @module
 */

import {
  isErrorValue,
  MAX_ERROR_NODES,
  MAX_ERROR_TEXT_BYTES,
  redactEntries,
  visitTracked,
  walkErrorValue,
} from "./error_walk.ts";
import type { WalkState } from "./error_walk.ts";
import { redactCredentialText } from "./secret_patterns.ts";
import { redactLogText } from "./key_value/mod.ts";

/** Identity key renderer for ordinary (non-Error) objects. */
function keepKey(key: string): string {
  return key;
}

/** Recursive redaction step with cycle protection and a depth cap. */
function walkRedaction(
  value: unknown,
  depth: number,
  state: WalkState,
): unknown {
  if (typeof value === "string") return state.redactString(value);
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (isErrorValue(value)) return walkErrorValue(value, depth, state);
  const walkChild = (child: unknown) => walkRedaction(child, depth + 1, state);
  return visitTracked(
    value,
    depth,
    state.seen,
    (node) =>
      Array.isArray(node)
        ? node.map(walkChild)
        : redactEntries(Object.entries(node), walkChild, keepKey),
  );
}

/**
 * Redact secret-shaped material from one structured log argument.
 *
 * Returns the argument unchanged when there is nothing to mask;
 * otherwise returns a new structure with masked values. Error instances
 * become plain records of their fields (name, message, stack, extra
 * properties, nested causes) whose text is redacted, capped, and
 * «»-tagged as external content. Cycles are replaced with "[circular]"
 * and subtrees beyond the depth cap with "[max-depth]" so unredacted
 * material can never slip past the walk.
 */
export function redactSecretValue(value: unknown): unknown {
  return redactStructure(value, redactCredentialText);
}

/** Walk one value with the given plain-string masking. */
function redactStructure(
  value: unknown,
  redactString: (text: string) => string,
): unknown {
  if (typeof value === "string") return redactString(value);
  if (value === null || typeof value !== "object") return value;
  const budget = { textBytes: MAX_ERROR_TEXT_BYTES, nodes: MAX_ERROR_NODES };
  const seen = new WeakSet<object>();
  return walkRedaction(value, 0, { seen, budget, redactString });
}

/**
 * Redact one structured logger argument: like `redactSecretValue`, but
 * every plain string — the argument itself, array items, and object
 * values at any depth — is masked with `redactLogText`. Object keys are
 * structure and are never rewritten. `redactSecretValue` keeps the
 * narrower general-credential masking for plain strings because callers
 * outside the logger use it as a secret detector.
 */
export function redactLogArgument(value: unknown): unknown {
  return redactStructure(value, redactLogText);
}
