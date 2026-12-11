/**
 * In-memory StorageProvider implementation.
 *
 * Backed by a plain `Map<string, string>`. Suitable for tests and
 * short-lived processes where persistence across restarts is not required.
 *
 * @module
 */

import type { StorageProvider } from "./provider.ts";

/** Filter map keys by an optional prefix. */
function filterKeysByPrefix(
  data: Map<string, string>,
  prefix?: string,
): string[] {
  if (prefix === undefined) return [...data.keys()];
  return [...data.keys()].filter((k) => k.startsWith(prefix));
}

/** Build the StorageProvider methods backed by an in-memory Map. */
function buildMemoryStorageMethods(
  data: Map<string, string>,
): StorageProvider {
  return {
    // deno-lint-ignore require-await
    async set(key: string, value: string): Promise<void> {
      data.set(key, value);
    },
    // deno-lint-ignore require-await
    async get(key: string): Promise<string | null> {
      return data.get(key) ?? null;
    },
    // deno-lint-ignore require-await
    async compareAndSet(key, expected, value) {
      if ((data.get(key) ?? null) !== expected) return false;
      data.set(key, value);
      return true;
    },
    // deno-lint-ignore require-await
    async compareAndSetBatch(mutations) {
      if (
        new Set(mutations.map(({ key }) => key)).size !== mutations.length ||
        mutations.some(({ key, expected }) =>
          (data.get(key) ?? null) !== expected
        )
      ) return false;
      for (const { key, value } of mutations) {
        if (value === null) data.delete(key);
        else data.set(key, value);
      }
      return true;
    },
    // deno-lint-ignore require-await
    async deleteRange(start, end) {
      for (const key of data.keys()) {
        if (key >= start && key < end) data.delete(key);
      }
    },
    // deno-lint-ignore require-await
    async delete(key: string): Promise<void> {
      data.delete(key);
    },
    // deno-lint-ignore require-await
    async list(prefix?: string): Promise<string[]> {
      return filterKeysByPrefix(data, prefix);
    },
    // deno-lint-ignore require-await
    async close(): Promise<void> {
      data.clear();
    },
  };
}

/** Create an in-memory StorageProvider. */
export function createMemoryStorage(): StorageProvider {
  return buildMemoryStorageMethods(new Map<string, string>());
}
