/**
 * Helpers that let a running scheduler service take a new configuration
 * without a restart. Webhook replay protection and rate-limit state survive
 * the swap, so a reload can never reopen a replay window or reset a source
 * whose limits did not change.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type { RateLimiter } from "./webhooks/rate_limiter.ts";
import {
  createReplayGuard,
  type ReplayGuard,
} from "./webhooks/replay_guard.ts";
import type { SchedulerServiceConfig } from "./service_types.ts";

/** A replay guard whose backing store can be replaced while claims run. */
export interface SwappableReplayGuard extends ReplayGuard {
  /** Rebuild the backing guard when the configured size or store changed. */
  reconfigure(
    previous: SchedulerServiceConfig["webhooks"],
    next: SchedulerServiceConfig["webhooks"],
  ): void;
}

/** Build the replay guard for one webhook configuration. */
function replayGuardFor(
  webhooks: SchedulerServiceConfig["webhooks"],
): ReplayGuard {
  return createReplayGuard({
    maxSize: webhooks.replayGuardSize,
    storage: webhooks.replayStorage,
  });
}

/**
 * Create a replay guard that serializes every claim across guard swaps, so
 * a claim made just before a reload and one made just after cannot both
 * accept the same signature.
 */
export function createSwappableReplayGuard(
  webhooks: SchedulerServiceConfig["webhooks"],
): SwappableReplayGuard {
  let guard = replayGuardFor(webhooks);
  let pending: Promise<unknown> = Promise.resolve();
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const result = pending.then(run, run);
    pending = result.catch(() => undefined);
    return result;
  };
  return {
    claimSignature: (signature) =>
      serialized(() => guard.claimSignature(signature)),
    hasSeenSignature: (signature) =>
      serialized(() => guard.hasSeenSignature(signature)),
    recordSignature: (signature) =>
      serialized(() => guard.recordSignature(signature)),
    reconfigure(previous, next) {
      if (
        previous.replayGuardSize === next.replayGuardSize &&
        previous.replayStorage === next.replayStorage
      ) return;
      // Persistent guards keep seen signatures in storage across the swap.
      if (!next.replayStorage) return;
      guard = replayGuardFor(next);
    },
  };
}

/** Drop rate limiters whose source limits changed; keep the rest. */
export function pruneRateLimiters(
  limiters: Map<string, RateLimiter>,
  previous: SchedulerServiceConfig["webhooks"],
  next: SchedulerServiceConfig["webhooks"],
): void {
  const globalChanged = !isDeepStrictEqual(previous.rateLimit, next.rateLimit);
  for (const sourceId of [...limiters.keys()]) {
    const before = previous.sources[sourceId]?.rateLimit;
    const after = next.sources[sourceId]?.rateLimit;
    if (
      !Object.hasOwn(next.sources, sourceId) ||
      !isDeepStrictEqual(before, after) ||
      (after === undefined && globalChanged)
    ) limiters.delete(sourceId);
  }
}

/** True when the trigger timer must be rebuilt for the new settings. */
export function triggerTimerChanged(
  previous: SchedulerServiceConfig["trigger"],
  next: SchedulerServiceConfig["trigger"],
): boolean {
  return !isDeepStrictEqual(previous, next);
}
