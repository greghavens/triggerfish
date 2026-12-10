/**
 * Retries cleanup of stored gateway data.
 *
 * @module
 */

/** Retry a durably recorded, idempotent cleanup after transient storage failures. */
export async function retryStorageCleanup<T>(
  action: () => Promise<T>,
): Promise<T> {
  for (const wait of [100, 300, 900]) {
    try {
      return await action();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return await action();
}
