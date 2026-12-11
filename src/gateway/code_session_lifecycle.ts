/** Observation of a classified Code conversation’s live execution. @module */

import type { StorageProvider } from "../core/storage/provider.ts";

export class CodeSessionLifecycleError extends Error {}

export function createCodeSessionLifecycle(storage: StorageProvider) {
  const running = new Map<string, PromiseWithResolvers<void>>();
  let waiters = 0;

  return {
    active: (channel: string) => running.has(channel),
    channels: () => running.keys(),
    start(channel: string) {
      if (running.has(channel)) {
        throw new CodeSessionLifecycleError("The Code session is busy.");
      }
      const lease = Promise.withResolvers<void>();
      running.set(channel, lease);
      return async () => {
        if (running.get(channel) !== lease) return;
        try {
          const pointer = "coding-idle:" + channel;
          const previous = Number(await storage.get(pointer));
          await storage.set(
            pointer,
            String(Math.max(Date.now(), previous + 1)),
          );
        } finally {
          running.delete(channel);
          lease.resolve();
        }
      };
    },
    async wait(channel: string, signal?: AbortSignal) {
      if (waiters >= 32) {
        throw new CodeSessionLifecycleError("Too many Code session observers.");
      }
      waiters++;
      const cancelled = Promise.withResolvers<void>();
      const abort = () => cancelled.resolve();
      signal?.addEventListener("abort", abort, { once: true });
      try {
        while (true) {
          signal?.throwIfAborted();
          const lease = running.get(channel);
          if (!lease) return;
          await Promise.race([lease.promise, cancelled.promise]);
        }
      } finally {
        signal?.removeEventListener("abort", abort);
        waiters--;
      }
    },
    async view(
      channel: string,
      requestedIdle: unknown,
      currentIdle: number | undefined,
    ) {
      if (
        typeof requestedIdle !== "number" ||
        !Number.isSafeInteger(requestedIdle) || requestedIdle < 0
      ) {
        throw new CodeSessionLifecycleError(
          "Supply an observed Code idle timestamp.",
        );
      }
      const pointer = "coding-viewed:" + channel;
      for (let attempt = 0; attempt < 16; attempt++) {
        const before = await storage.get(pointer);
        const viewed = before === null ? undefined : Number(before);
        if (
          currentIdle === undefined || requestedIdle > currentIdle ||
          (viewed !== undefined && viewed >= requestedIdle)
        ) return viewed;
        if (
          await storage.compareAndSet?.(pointer, before, String(requestedIdle))
        ) return requestedIdle;
      }
      throw new CodeSessionLifecycleError(
        "The Code session view was not saved.",
      );
    },
    async idle(channel: string) {
      const value = await storage.get("coding-idle:" + channel);
      return value === null ? undefined : Number(value);
    },
    async viewed(channel: string) {
      const value = await storage.get("coding-viewed:" + channel);
      return value === null ? undefined : Number(value);
    },
    async purge(channel: string) {
      await storage.delete("coding-viewed:" + channel);
      await storage.delete("coding-idle:" + channel);
    },
  };
}
