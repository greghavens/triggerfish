/**
 * Expansion of Error objects into plain, loggable records and the walk of
 * Error subtrees: guarded field reads, budgets and caps on text, nodes,
 * keys, and array items, and «»-tagging of every Error-derived string as
 * external content. Also holds the walk helpers shared with the
 * structured-argument walk (`redactEntries`, `visitTracked`).
 *
 * @module
 */

import { sanitizeExternalText } from "../sanitizer.ts";
import { MASK, SECRET_KEY_PATTERN } from "./secret_patterns.ts";
import { redactErrorText } from "./key_value/mod.ts";

/** Longest BigInt rendered in full inside an Error subtree. */
const MAX_BIGINT_DIGITS = 40;

/** Placeholder for a value whose getter, proxy trap, or walk threw. */
const UNREADABLE = "[unreadable]";

/** Stands in for Error text or nodes once the argument's budget is spent. */
const BUDGET_SPENT = "[error text budget spent]";

/** Maximum object depth walked before the subtree is dropped. */
const MAX_REDACTION_DEPTH = 8;

/** Byte cap for any single string taken from an Error subtree. */
const MAX_ERROR_STRING_BYTES = 2048;

/** Byte budget shared by all Error-derived text in one log argument. */
const MAX_ERROR_TEXT_BYTES = 8192;

/** Object nodes walked inside Error subtrees per log argument. */
const MAX_ERROR_NODES = 256;

/** Items kept from any array in an Error subtree (AggregateError.errors). */
const MAX_ERROR_ARRAY_ITEMS = 10;

/** Keys kept from any object in an Error subtree. */
const MAX_ERROR_OBJECT_KEYS = 32;

/**
 * Characters of a long Error string that are redacted before capping.
 * Twice the cap, so redaction cost is bounded however long the input is.
 */
const REDACTION_WINDOW_CHARS = 2 * MAX_ERROR_STRING_BYTES;

/**
 * Tail of a cut redaction window that is discarded: a secret straddling
 * the cut is only partly visible to the rules, so its fragment (always at
 * the very end of the window) must never be emitted.
 */
const WINDOW_EDGE_GUARD_CHARS = 1024;

/** Longest `name: ` prefix searched for when stripping a stack header. */
const MAX_STACK_HEADER_PREFIX = 128;

/**
 * Non-enumerable own properties of Error subclasses that carry nested
 * errors: `cause` (ES2022), AggregateError `errors`, SuppressedError
 * `error` and `suppressed`.
 */
const NESTED_ERROR_KEYS = ["cause", "errors", "error", "suppressed"] as const;

/**
 * Object keys that may appear untagged in an Error subtree's output:
 * plain identifiers only. `__proto__` is tagged so it stays an own
 * property of the record.
 */
const PLAIN_KEY_PATTERN = /^(?!__proto__$)[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

/** Mutable allowance shared by every Error subtree in one log argument. */
interface ErrorBudget {
  textBytes: number;
  nodes: number;
}

/** Shared state for one redaction walk. */
interface WalkState {
  readonly seen: WeakSet<object>;
  readonly budget: ErrorBudget;
  /** Masking applied to strings outside Error subtrees. */
  readonly redactString: (text: string) => string;
}

/** Entries to render for one object, plus how many keys were dropped. */
interface EntryList {
  readonly entries: Array<[string, unknown]>;
  readonly dropped: number;
}

/** True when a key looks like it holds credential material. */
function isSecretShapedKey(key: string): boolean {
  return SECRET_KEY_PATTERN.test(key);
}

/** True for real Errors, including cross-realm and subclass instances. */
function isErrorValue(value: object): value is Error {
  return Error.isError(value) || value instanceof Error;
}

/** UTF-8 byte length of a string. */
function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/** Read one property, yielding "[unreadable]" if a getter or trap throws. */
function readGuarded(target: object, key: string): unknown {
  try {
    return Reflect.get(target, key);
  } catch {
    // Hostile getter/proxy: the placeholder records the failure in the line.
    return UNREADABLE;
  }
}

/** Own enumerable keys of an object, or none if a proxy trap throws. */
function listKeysGuarded(value: object): string[] {
  try {
    return Object.keys(value);
  } catch {
    // Hostile ownKeys trap: the remaining fields are still reported.
    return [];
  }
}

/** True when the Error has the own property; false if a trap throws. */
function hasOwnGuarded(err: Error, key: string): boolean {
  try {
    return Object.hasOwn(err, key);
  } catch {
    // Hostile getOwnPropertyDescriptor trap: treat as absent.
    return false;
  }
}

/** Read up to MAX_ERROR_OBJECT_KEYS own enumerable entries, guarded. */
function listCappedEntries(value: object): EntryList {
  const keys = listKeysGuarded(value);
  const kept = keys.slice(0, MAX_ERROR_OBJECT_KEYS);
  return {
    entries: kept.map((key) => [key, readGuarded(value, key)]),
    dropped: keys.length - kept.length,
  };
}

/**
 * Drop the `name: message` header V8 puts at the top of a stack: the
 * message is its own field, and a long message would otherwise push
 * every frame past the byte cap.
 */
function stripStackHeader(stack: unknown, message: unknown): unknown {
  if (typeof stack !== "string" || typeof message !== "string") return stack;
  if (message === "") return stack;
  const at = stack.indexOf(`: ${message}`);
  if (at < 0 || at > MAX_STACK_HEADER_PREFIX) return stack;
  if (stack.slice(0, at).includes("\n")) return stack;
  const rest = stack.slice(at + 2 + message.length);
  return rest === "" || rest.startsWith("\n") ? rest.trimStart() : stack;
}

/**
 * List an Error's loggable fields as entries: name, message, stack, its
 * own enumerable properties (e.g. `code`), then any nested-error keys.
 */
function listErrorEntries(err: Error): EntryList {
  const message = readGuarded(err, "message");
  const stack = stripStackHeader(readGuarded(err, "stack"), message);
  const own = listCappedEntries(err);
  const entries: Array<[string, unknown]> = [
    ["name", readGuarded(err, "name")],
    ["message", message],
    ["stack", stack],
    ...own.entries,
  ];
  for (const key of NESTED_ERROR_KEYS) {
    if (hasOwnGuarded(err, key)) entries.push([key, readGuarded(err, key)]);
  }
  return { entries, dropped: own.dropped };
}

/** Walk one set of entries, masking values under secret-shaped keys. */
function redactEntries(
  entries: ReadonlyArray<[string, unknown]>,
  walkChild: (value: unknown) => unknown,
  renderKey: (key: string) => string,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    // Numbers/booleans under secret-shaped keys stay (tokenCount etc.);
    // strings, objects, and arrays are masked wholesale.
    const maskable = typeof value === "string" ||
      (typeof value === "object" && value !== null);
    out[renderKey(key)] = isSecretShapedKey(key) && maskable
      ? MASK
      : walkChild(value);
  }
  return out;
}

/**
 * Cycle check, depth cap, and current-path tracking around one object
 * visit. Only the current path is tracked so shared references serialize.
 */
function visitTracked(
  value: object,
  depth: number,
  seen: WeakSet<object>,
  visit: (node: object) => unknown,
): unknown {
  if (seen.has(value)) return "[circular]";
  if (depth >= MAX_REDACTION_DEPTH) return "[max-depth]";
  seen.add(value);
  try {
    return visit(value);
  } finally {
    seen.delete(value);
  }
}

/**
 * Redact a bounded window of an Error string. Long input is cut to
 * REDACTION_WINDOW_CHARS first (redaction cost stays bounded) and the
 * window's tail, where a cut secret's fragment would sit, is discarded.
 */
function redactErrorWindow(text: string): string {
  if (text.length <= REDACTION_WINDOW_CHARS) return redactErrorText(text);
  const redacted = redactErrorText(text.slice(0, REDACTION_WINDOW_CHARS));
  return redacted.slice(0, redacted.length - WINDOW_EDGE_GUARD_CHARS);
}

/** Redact, sanitize, byte-cap, and «»-tag one string from an Error. */
function tagErrorText(text: string, budget: ErrorBudget): string {
  if (budget.textBytes <= 0) return BUDGET_SPENT;
  const maxBytes = Math.min(MAX_ERROR_STRING_BYTES, budget.textBytes);
  const redacted = redactErrorWindow(text);
  const sanitized = sanitizeExternalText(redacted, maxBytes);
  budget.textBytes -= byteLength(sanitized);
  const cut = text.length > REDACTION_WINDOW_CHARS ||
    byteLength(redacted) > maxBytes;
  const marker = cut ? ` [truncated from ${byteLength(text)}B]` : "";
  return `«${sanitized}${marker}»`;
}

/** Render an Error-subtree key, tagging any that is not an identifier. */
function renderErrorKey(key: string, budget: ErrorBudget): string {
  if (!PLAIN_KEY_PATTERN.test(key)) return tagErrorText(key, budget);
  budget.textBytes -= key.length;
  return key;
}

/** Render a BigInt, abbreviating it past MAX_BIGINT_DIGITS characters. */
function describeBigInt(value: bigint, budget: ErrorBudget): string {
  const digits = value.toString();
  const text = digits.length <= MAX_BIGINT_DIGITS
    ? `${digits}n`
    : `${digits.slice(0, MAX_BIGINT_DIGITS)}…n [${digits.length} digits]`;
  budget.textBytes -= text.length;
  return text;
}

/** Map primitives in an Error subtree to JSON-safe, tagged values. */
function convertErrorPrimitive(value: unknown, budget: ErrorBudget): unknown {
  if (typeof value === "string") return tagErrorText(value, budget);
  if (typeof value === "bigint") return describeBigInt(value, budget);
  if (typeof value === "function" || typeof value === "symbol") {
    return undefined;
  }
  return value;
}

/** Numeric size of a binary buffer, or "?" if its getter is hostile. */
function describeBinary(node: object): string {
  const size = Number(readGuarded(node, "byteLength"));
  return `[binary ${Number.isSafeInteger(size) ? size : "?"}B]`;
}

/**
 * Fixed-format renderings for live objects whose own methods must not be
 * trusted: Dates via the intrinsic toISOString (an own toJSON is ignored)
 * and binary buffers as a size. Undefined for every other object.
 */
function describeLiveObject(node: object): string | undefined {
  if (node instanceof Date) {
    try {
      return Date.prototype.toISOString.call(node);
    } catch {
      // Invalid date or Date-like proxy: fixed text, never caller output.
      return "[invalid date]";
    }
  }
  const binary = ArrayBuffer.isView(node) || node instanceof ArrayBuffer ||
    node instanceof SharedArrayBuffer;
  return binary ? describeBinary(node) : undefined;
}

/** Width-capped, index-based copy of an array (overrides are ignored). */
function walkErrorArray(
  node: object,
  walkChild: (value: unknown) => unknown,
): unknown[] {
  const length = Number(readGuarded(node, "length"));
  const total = Number.isSafeInteger(length) && length > 0 ? length : 0;
  const kept: unknown[] = [];
  for (let i = 0; i < Math.min(total, MAX_ERROR_ARRAY_ITEMS); i++) {
    kept.push(walkChild(readGuarded(node, String(i))));
  }
  return total > kept.length
    ? [...kept, `[+${total - kept.length} more]`]
    : kept;
}

/** Visit one object node inside an Error subtree. */
function visitErrorNode(
  node: object,
  depth: number,
  state: WalkState,
): unknown {
  const live = describeLiveObject(node);
  if (live !== undefined) return live;
  const walkChild = (child: unknown) => walkErrorValue(child, depth + 1, state);
  if (Array.isArray(node)) return walkErrorArray(node, walkChild);
  const list = isErrorValue(node)
    ? listErrorEntries(node)
    : listCappedEntries(node);
  const out = redactEntries(
    list.entries,
    walkChild,
    (key) => renderErrorKey(key, state.budget),
  );
  if (list.dropped > 0) out["[more keys]"] = list.dropped;
  return out;
}

/** Recursive step for any value inside an Error subtree; never throws. */
function walkErrorValue(
  value: unknown,
  depth: number,
  state: WalkState,
): unknown {
  if (value === null || typeof value !== "object") {
    return convertErrorPrimitive(value, state.budget);
  }
  if (state.budget.nodes <= 0 || state.budget.textBytes <= 0) {
    return BUDGET_SPENT;
  }
  state.budget.nodes -= 1;
  try {
    return visitTracked(
      value,
      depth,
      state.seen,
      (node) => visitErrorNode(node, depth, state),
    );
  } catch {
    // Revoked proxy or hostile trap: the placeholder records the failure.
    return UNREADABLE;
  }
}

/** Shared with the other redaction modules; not part of the public API. */
export {
  isErrorValue,
  MAX_ERROR_NODES,
  MAX_ERROR_TEXT_BYTES,
  redactEntries,
  visitTracked,
  walkErrorValue,
};
export type { WalkState };
