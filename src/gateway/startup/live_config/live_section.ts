/**
 * One live-config consumer: a value derived from a few top-level config keys
 * that is rebuilt when, and only when, those keys change.
 *
 * A section is a config-bus subscriber (see `services/config_bus.ts`). Its
 * `stage` builds the new value from the candidate file and throws when it
 * cannot, which rejects the whole file. Its commit swaps the value
 * atomically: work that already read the previous value keeps it, and the
 * next `current()` gets the new one. Its `apply` runs the post-swap hook.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import { enforceConfig } from "../../../core/config.ts";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { Logger } from "../../../core/logger/mod.ts";
import type {
  ConfigListener,
  ConfigStager,
} from "../services/config_bus.ts";

/** Top-level key of the gateway configuration. */
export type ConfigKey = keyof TriggerFishConfig & string;

/** A derived value that follows the live configuration. */
export interface LiveSection<T> {
  /** Name used in logs and as the config-bus subscriber name. */
  readonly name: string;
  /** The value built from the last accepted configuration. */
  current(): T;
  /** The configuration snapshot the current value was built from. */
  snapshot(): TriggerFishConfig;
  /** Top-level keys the value is derived from. */
  readonly keys: readonly ConfigKey[];
  /** Build the new value when its keys changed; throw to reject the file. */
  readonly stage: ConfigStager;
  /** Run the post-swap hook when the last commit swapped the value. */
  readonly apply: ConfigListener;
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
  before: Readonly<TriggerFishConfig>,
  after: Readonly<TriggerFishConfig>,
  keys: readonly ConfigKey[],
): ConfigKey[] {
  return keys.filter((key) => !isDeepStrictEqual(before[key], after[key]));
}

/** The running snapshot with the candidate's values for `keys`. */
function mergeKeys(
  running: TriggerFishConfig,
  next: Readonly<TriggerFishConfig>,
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

/** Validate the candidate, then build; throws when either fails. */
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

/** Mutable holder for the accepted snapshot and the value built from it. */
interface SectionState<T> {
  accepted: TriggerFishConfig;
  value: T;
  /** Set by a commit, consumed by the next apply. */
  swapped?: { readonly previous: T; readonly keys: readonly ConfigKey[] };
}

/** Build the candidate value; throw (with the section named) to reject. */
function stageSection<T>(
  state: SectionState<T>,
  options: LiveSectionOptions<T>,
  next: Readonly<TriggerFishConfig>,
) {
  const changed = changedConfigKeys(state.accepted, next, options.keys);
  if (!changed.length) return undefined;
  const candidate = mergeKeys(state.accepted, next, options.keys);
  let built: T;
  try {
    built = buildCandidate(options, candidate);
  } catch (err: unknown) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Live config section ${options.name} rejected: ${reason}`);
  }
  return {
    commit() {
      state.swapped = { previous: state.value, keys: changed };
      state.accepted = candidate;
      state.value = built;
    },
  };
}

/** Run the post-swap hook once after a commit that swapped the value. */
function applySwap<T>(
  state: SectionState<T>,
  options: LiveSectionOptions<T>,
): void {
  const swapped = state.swapped;
  if (!swapped) return;
  state.swapped = undefined;
  options.log.info("Live config section applied", {
    operation: "liveConfigApply",
    section: options.name,
    keys: swapped.keys,
  });
  options.onSwap?.(state.value, swapped.previous);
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
    stage: (_previous, next) => stageSection(state, options, next),
    apply: () => applySwap(state, options),
  };
}
