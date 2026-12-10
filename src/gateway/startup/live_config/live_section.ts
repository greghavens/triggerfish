/**
 * One live-config consumer: a value derived from a few top-level config keys
 * that is rebuilt when, and only when, those keys change.
 *
 * Readers call `current()` at the point of use. A rebuild swaps the value
 * atomically: work that already read the previous value keeps it, and the
 * next read gets the new one. An invalid change is rejected with a WARN that
 * names the section and reason, and the running value stays in place.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import { enforceConfig } from "../../../core/config.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { Logger } from "../../../core/logger/mod.ts";

/** Top-level key of the gateway configuration. */
export type ConfigKey = keyof TriggerFishConfig & string;

/** A service notified with the previous and the new validated config. */
export type LiveConfigSubscriber = (
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
) => LiveApplyOutcome;

/** What one subscriber did with a config change. */
export type LiveApplyOutcome = "unchanged" | "applied" | "rejected";

/** A derived value that follows the live configuration. */
export interface LiveSection<T> {
  /** Name used in logs. */
  readonly name: string;
  /** The value built from the last accepted configuration. */
  current(): T;
  /** The configuration snapshot the current value was built from. */
  snapshot(): TriggerFishConfig;
  /** Top-level keys the value is derived from. */
  readonly keys: readonly ConfigKey[];
  /**
   * Throw when the candidate's values for `changed` (merged onto the
   * running snapshot) cannot build this section. Swaps nothing.
   */
  check(candidate: TriggerFishConfig, changed: readonly ConfigKey[]): void;
  /** Subscriber: rebuild when this section's keys changed. */
  readonly apply: LiveConfigSubscriber;
}

/** Inputs for {@link createLiveSection}. */
export interface LiveSectionOptions<T> {
  readonly name: string;
  /** Top-level keys the value is derived from. */
  readonly keys: readonly ConfigKey[];
  readonly initial: TriggerFishConfig;
  /** Build the value; throw to reject the configuration. */
  readonly build: (config: TriggerFishConfig) => T;
  readonly log: Logger;
  /** Runs after a new value is live, with the value it replaced. */
  readonly onSwap?: (next: T, previous: T) => void;
}

/**
 * Freeze the top-level shape: a reload replaces whole sections, so a shallow
 * copy keeps every closure built from it on the values it was built with.
 */
export function snapshotConfig(config: TriggerFishConfig): TriggerFishConfig {
  return { ...config };
}

/** Keys whose value differs between two configurations. */
export function changedConfigKeys(
  before: TriggerFishConfig,
  after: TriggerFishConfig,
  keys: readonly ConfigKey[],
): ConfigKey[] {
  return keys.filter((key) => !isDeepStrictEqual(before[key], after[key]));
}

/** The running snapshot with the candidate's values for `keys`. */
function mergeKeys(
  running: TriggerFishConfig,
  next: TriggerFishConfig,
  keys: readonly ConfigKey[],
): TriggerFishConfig {
  const merged = { ...running } as Record<string, unknown>;
  const source = next as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (Object.hasOwn(source, key)) merged[key] = source[key];
    else delete merged[key];
  }
  return merged as unknown as TriggerFishConfig;
}

/** Validate the candidate keys against the running config, then build. */
function buildCandidate<T>(
  options: LiveSectionOptions<T>,
  candidate: TriggerFishConfig,
): T {
  const checked = enforceConfig(
    candidate as unknown as Record<string, unknown>,
  );
  if (!checked.ok) throw new Error(checked.error);
  return options.build(candidate);
}

/** Text of a rejection reason. */
function reasonOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Mutable holder for the accepted snapshot and the value built from it. */
interface SectionState<T> {
  accepted: TriggerFishConfig;
  value: T;
}

/** Log a rejected change; the running value stays. */
function rejectChange(
  name: string,
  log: Logger,
  changed: readonly ConfigKey[],
  err: unknown,
): LiveApplyOutcome {
  log.warn("Live config change rejected; keeping the running value", {
    operation: "liveConfigApply",
    section: name,
    keys: changed,
    reason: reasonOf(err),
    err,
  });
  return "rejected";
}

/** Rebuild the value when the section's keys changed, else do nothing. */
function applySectionChange<T>(
  state: SectionState<T>,
  options: LiveSectionOptions<T>,
  newConfig: TriggerFishConfig,
): LiveApplyOutcome {
  const changed = changedConfigKeys(state.accepted, newConfig, options.keys);
  if (!changed.length) return "unchanged";
  const candidate = mergeKeys(state.accepted, newConfig, options.keys);
  let next: T;
  try {
    next = buildCandidate(options, candidate);
  } catch (err: unknown) {
    return rejectChange(options.name, options.log, changed, err);
  }
  const previous = state.value;
  state.accepted = candidate;
  state.value = next;
  options.onSwap?.(next, previous);
  options.log.info("Live config section applied", {
    operation: "liveConfigApply",
    section: options.name,
    keys: changed,
  });
  return "applied";
}

/** Create a value that rebuilds when its config keys change. */
export function createLiveSection<T>(
  options: LiveSectionOptions<T>,
): LiveSection<T> {
  const accepted = snapshotConfig(options.initial);
  const state: SectionState<T> = { accepted, value: options.build(accepted) };
  return {
    name: options.name,
    keys: options.keys,
    current: () => state.value,
    snapshot: () => state.accepted,
    check(candidate, changed) {
      const keys = options.keys.filter((key) => changed.includes(key));
      if (!keys.length) return;
      buildCandidate(options, mergeKeys(state.accepted, candidate, keys));
    },
    apply: (_oldConfig, newConfig) =>
      applySectionChange(state, options, newConfig),
  };
}
