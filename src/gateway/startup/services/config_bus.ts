/**
 * Publishes each accepted triggerfish.yaml to the services that use it.
 *
 * The gateway has one live configuration object, created at startup and
 * shared by every service. The config watcher parses and validates the whole
 * file, then publishes it here. Publishing runs in two phases:
 *
 * 1. **stage** — every subscriber with a `stage` callback checks (and may
 *    pre-build) the values it needs. A throw rejects the whole file: nothing
 *    has changed yet, the watcher restores the previous YAML, and the running
 *    configuration stays in force.
 * 2. **commit** — every staged change commits, the live configuration object
 *    takes the new values in place (so getters such as `config.web` read the
 *    new file from now on), and every `apply` callback runs with the old and
 *    the new configuration.
 *
 * Each subscriber diffs its own slice (see {@link configSliceChanged}) and
 * does nothing when its values did not change. There is no list of sections
 * that need a restart: every key in the file reloads.
 *
 * Subscriptions are keyed by the live configuration object, so any code that
 * holds that object can subscribe without extra wiring.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { createLogger } from "../../../core/logger/mod.ts";

/** A prepared change that is applied only if the whole file is accepted. */
export interface StagedConfigChange {
  /** Make the prepared change live. Must not throw. */
  commit(): void;
  /** Release anything prepared but not committed (always called last). */
  dispose?(): void;
}

/** Validate and prepare one subscriber's slice of a new configuration. */
export type ConfigStager = (
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
) =>
  | StagedConfigChange
  | undefined
  | Promise<StagedConfigChange | undefined>;

/** Apply one subscriber's slice after the live configuration holds `next`. */
export type ConfigListener = (
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
) => void | Promise<void>;

/** One service that reacts to configuration changes. */
export interface ConfigSubscriber {
  /** Names the service in logs (for example `"mcp"` or `"web.search"`). */
  readonly name: string;
  /**
   * Check the new values before anything changes. Throw to reject the whole
   * file; the error message is logged at WARN as the rejection reason.
   */
  readonly stage?: ConfigStager;
  /** Apply the new values. Errors are logged; they do not undo the reload. */
  readonly apply?: ConfigListener;
}

/** Logger used to report rejections and apply failures. */
type BusLogger = Pick<ReturnType<typeof createLogger>, "warn" | "error">;

/** Options for one publish. */
export interface PublishConfigOptions {
  /** Where rejections and apply failures are logged. */
  readonly log: BusLogger;
  /** False once a newer file has superseded this one. */
  readonly isCurrent?: () => boolean;
}

const subscribers = new WeakMap<object, Set<ConfigSubscriber>>();

/** The subscriber set for one live configuration object. */
function subscribersOf(config: TriggerFishConfig): Set<ConfigSubscriber> {
  let set = subscribers.get(config);
  if (!set) {
    set = new Set();
    subscribers.set(config, set);
  }
  return set;
}

/**
 * Subscribe to changes of the live configuration. Returns a function that
 * removes the subscription.
 */
export function subscribeConfig(
  config: TriggerFishConfig,
  subscriber: ConfigSubscriber,
): () => void {
  const set = subscribersOf(config);
  set.add(subscriber);
  return () => {
    set.delete(subscriber);
  };
}

/** Names of the subscribers of a live configuration, in order. */
export function listConfigSubscribers(config: TriggerFishConfig): string[] {
  return [...subscribersOf(config)].map(({ name }) => name);
}

/** True when the value selected from each configuration differs. */
export function configSliceChanged<T>(
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
  select: (config: Readonly<TriggerFishConfig>) => T,
): boolean {
  return !isDeepStrictEqual(select(previous), select(next));
}

/** Top-level keys whose value differs between two configurations. */
export function changedConfigKeys(
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
): string[] {
  const before = previous as unknown as Record<string, unknown>;
  const after = next as unknown as Record<string, unknown>;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => !isDeepStrictEqual(before[key], after[key]))
    .sort();
}

/** Replace the given top-level keys of the live configuration in place. */
function assignConfigKeys(
  config: TriggerFishConfig,
  next: Readonly<TriggerFishConfig>,
  keys: readonly string[],
): void {
  const target = config as unknown as Record<string, unknown>;
  const source = next as unknown as Record<string, unknown>;
  for (const key of keys) {
    if (Object.hasOwn(source, key)) target[key] = source[key];
    else delete target[key];
  }
}

/** Reason text for a rejected stage. */
function rejectionReason(err: unknown): string {
  return err instanceof Error ? err.message : "Configuration value invalid";
}

/** Run every stager; on the first failure dispose the rest and rethrow. */
async function stageAll(
  list: readonly ConfigSubscriber[],
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
  log: BusLogger,
): Promise<StagedConfigChange[]> {
  const staged: StagedConfigChange[] = [];
  for (const subscriber of list) {
    try {
      const change = await subscriber.stage?.(previous, next);
      if (change) staged.push(change);
    } catch (err: unknown) {
      log.warn("Configuration reload rejected: invalid configuration value", {
        operation: "configReload",
        section: subscriber.name,
        reason: rejectionReason(err),
      });
      disposeAll(staged);
      throw err;
    }
  }
  return staged;
}

/** Dispose every staged change, logging nothing (dispose must not throw). */
function disposeAll(staged: readonly StagedConfigChange[]): void {
  for (const change of staged) change.dispose?.();
}

/** Run every apply listener in order, logging each failure. */
async function applyAll(
  list: readonly ConfigSubscriber[],
  previous: Readonly<TriggerFishConfig>,
  next: Readonly<TriggerFishConfig>,
  log: BusLogger,
): Promise<void> {
  for (const subscriber of list) {
    try {
      await subscriber.apply?.(previous, next);
    } catch (err: unknown) {
      log.error("Configuration change could not be applied by a service", {
        operation: "configReload",
        section: subscriber.name,
        err,
      });
    }
  }
}

/**
 * Publish a validated configuration to every subscriber of the live
 * configuration `config`. Throws (after logging the subscriber and reason at
 * WARN) when a subscriber rejects it; nothing changes in that case. Returns
 * false when the file was superseded before commit, true once committed.
 */
export function publishConfig(
  config: TriggerFishConfig,
  next: TriggerFishConfig,
  options: PublishConfigOptions,
): Promise<boolean> {
  const prior = queues.get(config) ?? Promise.resolve();
  const run = prior.then(() => publishNow(config, next, options));
  queues.set(config, run.catch(() => undefined));
  return run;
}

/** Publishes to one live configuration run one at a time, in order. */
const queues = new WeakMap<object, Promise<unknown>>();

/** Stage, commit and apply one publish (callers hold the queue). */
async function publishNow(
  config: TriggerFishConfig,
  next: TriggerFishConfig,
  options: PublishConfigOptions,
): Promise<boolean> {
  const previous = { ...config } as TriggerFishConfig;
  const list = [...subscribersOf(config)];
  const staged = await stageAll(list, previous, next, options.log);
  try {
    if (options.isCurrent && !options.isCurrent()) return false;
    for (const change of staged) change.commit();
    assignConfigKeys(config, next, changedConfigKeys(previous, next));
  } finally {
    disposeAll(staged);
  }
  await applyAll(list, previous, next, options.log);
  return true;
}
