/**
 * Adapter between live-config services and the config watcher.
 *
 * Services register a `(oldConfig, newConfig)` subscriber against the shared
 * gateway config object. The watcher (or whatever owns config reloads) calls
 * {@link connectLiveConfigSubscribers} once with its subscribe function, or
 * calls `notify` directly, and every registered service diffs its own keys.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import type {
  ConfigKey,
  LiveConfigSubscriber,
  LiveSection,
} from "./live_section.ts";

/** One registered service. */
export interface LiveConfigSubscription {
  readonly name: string;
  readonly apply: LiveConfigSubscriber;
  /** Throw when the candidate's changed keys cannot build this service. */
  readonly check?: LiveSection<unknown>["check"];
}

/** A service that cannot take a candidate's change to one key. */
export interface LiveConfigRejection {
  readonly section: string;
  readonly reason: string;
}

/** Services that follow one gateway configuration. */
export interface LiveConfigRegistry {
  /** Read the live configuration at the point of use. */
  readonly read: () => TriggerFishConfig;
  /** Register a service; it is notified on every validated change. */
  register(subscription: LiveConfigSubscription): void;
  /** Register a live section under its own name. */
  track<T>(section: LiveSection<T>): LiveSection<T>;
  /** Every registered service, in registration order. */
  list(): readonly LiveConfigSubscription[];
  /** The first service that rejects the candidate's change to `keys`. */
  check(
    candidate: TriggerFishConfig,
    keys: readonly ConfigKey[],
  ): LiveConfigRejection | undefined;
  /** Notify every service; one failing service does not stop the rest. */
  notify(oldConfig: TriggerFishConfig, newConfig: TriggerFishConfig): void;
}

const log = createLogger("live-config");

/** Run one subscriber, logging a thrown error with the service name. */
function notifySubscriber(
  subscription: LiveConfigSubscription,
  oldConfig: TriggerFishConfig,
  newConfig: TriggerFishConfig,
): void {
  try {
    subscription.apply(oldConfig, newConfig);
  } catch (err: unknown) {
    log.error("Live config subscriber failed; its running value is kept", {
      operation: "liveConfigNotify",
      section: subscription.name,
      err,
    });
  }
}

/** Ask each service whether it can build the candidate's changed keys. */
function checkSubscribers(
  subscriptions: readonly LiveConfigSubscription[],
  candidate: TriggerFishConfig,
  keys: readonly ConfigKey[],
): LiveConfigRejection | undefined {
  for (const subscription of subscriptions) {
    try {
      subscription.check?.(candidate, keys);
    } catch (err: unknown) {
      const reason = err instanceof Error ? err.message : String(err);
      return { section: subscription.name, reason };
    }
  }
  return undefined;
}

/** Create a registry that reads the given live configuration object. */
export function createLiveConfigRegistry(
  read: () => TriggerFishConfig,
): LiveConfigRegistry {
  const subscriptions: LiveConfigSubscription[] = [];
  const registry: LiveConfigRegistry = {
    read,
    register: (subscription) => void subscriptions.push(subscription),
    track(section) {
      registry.register({
        name: section.name,
        apply: section.apply,
        check: section.check,
      });
      return section;
    },
    list: () => [...subscriptions],
    check: (candidate, keys) =>
      checkSubscribers(subscriptions, candidate, keys),
    notify(oldConfig, newConfig) {
      for (const subscription of [...subscriptions]) {
        notifySubscriber(subscription, oldConfig, newConfig);
      }
    },
  };
  return registry;
}

const registries = new WeakMap<TriggerFishConfig, LiveConfigRegistry>();

/**
 * The registry for one shared gateway configuration object. Every startup
 * phase receives the same object, so this needs no extra wiring parameter.
 */
export function liveConfigRegistry(
  config: TriggerFishConfig,
): LiveConfigRegistry {
  let registry = registries.get(config);
  if (!registry) {
    registry = createLiveConfigRegistry(() => config);
    registries.set(config, registry);
  }
  return registry;
}

/** Subscribe function offered by the config watcher. */
export type SubscribeToConfig = (
  subscriber: (
    oldConfig: TriggerFishConfig,
    newConfig: TriggerFishConfig,
  ) => unknown,
) => () => void;

/** Wire every registered service to the watcher; returns the unsubscribe. */
export function connectLiveConfigSubscribers(
  registry: LiveConfigRegistry,
  subscribe: SubscribeToConfig,
): () => void {
  return subscribe((oldConfig, newConfig) =>
    registry.notify(oldConfig, newConfig)
  );
}
