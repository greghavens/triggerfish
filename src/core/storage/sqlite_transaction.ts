/**
 * Immediate transactions for synchronous SQLite stores.
 *
 * @module
 */

import type { DatabaseSync } from "node:sqlite";

/** Acquire the write lock before running the operation and roll back on failure. */
export function withImmediateTransaction<T>(
  db: DatabaseSync,
  operation: () => T,
): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
