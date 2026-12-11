/// <reference path="../sqlite_types.d.ts" />
/**
 * SQLite-backed StorageProvider implementation.
 *
 * Uses the SQLite engine embedded in Deno. Data persists across
 * process restarts. WAL mode is enabled for concurrent read performance.
 *
 * Default location: `~/.triggerfish/data/triggerfish.db`
 *
 * @module
 */

import { DatabaseSync } from "node:sqlite";
import type { StorageProvider } from "./provider.ts";
import { withImmediateTransaction } from "./sqlite_transaction.ts";

/** Prepared statements for the key-value table. */
interface SqliteStatements {
  readonly set: ReturnType<DatabaseSync["prepare"]>;
  readonly get: ReturnType<DatabaseSync["prepare"]>;
  readonly setIfMissing: ReturnType<DatabaseSync["prepare"]>;
  readonly setIfMatching: ReturnType<DatabaseSync["prepare"]>;
  readonly delRange: ReturnType<DatabaseSync["prepare"]>;
  readonly del: ReturnType<DatabaseSync["prepare"]>;
  readonly listAll: ReturnType<DatabaseSync["prepare"]>;
  readonly listPrefix: ReturnType<DatabaseSync["prepare"]>;
}

/** Open the database, enable WAL mode, and ensure the kv schema exists. */
function initSqliteDatabase(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode=WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS kv (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `);
  return db;
}

/** Prepare all reusable SQL statements for the kv table. */
function prepareSqliteStatements(db: DatabaseSync): SqliteStatements {
  return {
    set: db.prepare("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)"),
    get: db.prepare("SELECT value FROM kv WHERE key = ?"),
    setIfMissing: db.prepare(
      "INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING",
    ),
    setIfMatching: db.prepare(
      "UPDATE kv SET value = ? WHERE key = ? AND value = ?",
    ),
    delRange: db.prepare("DELETE FROM kv WHERE key >= ? AND key < ?"),
    del: db.prepare("DELETE FROM kv WHERE key = ?"),
    listAll: db.prepare("SELECT key FROM kv"),
    // Range scan, NOT `LIKE prefix || '%'`: a `%` or `_` inside the prefix
    // would act as a wildcard and over-broaden the listing across key
    // namespaces. The range scan matches the prefix literally (and
    // case-sensitively, like the memory provider's startsWith).
    listPrefix: db.prepare("SELECT key FROM kv WHERE key >= ? AND key < ?"),
  };
}

/**
 * Exclusive upper bound for a literal-prefix range scan.
 *
 * Appends U+10FFFF (the highest code point — last in SQLite's UTF-8 byte
 * ordering), so the scan covers exactly the keys that start with the
 * prefix byte-for-byte. Keys containing the noncharacter U+10FFFF itself
 * are not supported by prefix listing.
 */
function prefixUpperBound(prefix: string): string {
  return prefix + "\u{10FFFF}";
}

/** List keys, optionally filtered by a literal (non-wildcard) prefix. */
function listSqliteKeys(
  stmts: SqliteStatements,
  prefix?: string,
): string[] {
  if (prefix === undefined) {
    return stmts.listAll.all().map((r) => String(r.key));
  }
  return stmts.listPrefix
    .all(prefix, prefixUpperBound(prefix))
    .map((r) => String(r.key));
}

/** Build the StorageProvider method set backed by SQLite statements. */
function buildSqliteProvider(
  db: DatabaseSync,
  stmts: SqliteStatements,
): StorageProvider {
  return {
    // deno-lint-ignore require-await
    async set(key: string, value: string): Promise<void> {
      stmts.set.run(key, value);
    },
    // deno-lint-ignore require-await
    async get(key: string): Promise<string | null> {
      const row = stmts.get.get(key);
      return row ? String(row.value) : null;
    },
    // deno-lint-ignore require-await
    async compareAndSet(key, expected, value) {
      const result = expected === null
        ? stmts.setIfMissing.run(key, value)
        : stmts.setIfMatching.run(value, key, expected);
      return Number(result.changes) === 1;
    },
    // deno-lint-ignore require-await
    async compareAndSetBatch(mutations) {
      return withImmediateTransaction(db, () => {
        if (
          new Set(mutations.map(({ key }) => key)).size !== mutations.length ||
          mutations.some(({ key, expected }) =>
            (stmts.get.get(key)?.value ?? null) !== expected
          )
        ) return false;
        for (const { key, value } of mutations) {
          if (value === null) stmts.del.run(key);
          else stmts.set.run(key, value);
        }
        return true;
      });
    },
    // deno-lint-ignore require-await
    async deleteRange(start, end) {
      stmts.delRange.run(start, end);
    },
    // deno-lint-ignore require-await
    async delete(key: string): Promise<void> {
      stmts.del.run(key);
    },
    // deno-lint-ignore require-await
    async list(prefix?: string): Promise<string[]> {
      return listSqliteKeys(stmts, prefix);
    },
    // deno-lint-ignore require-await
    async close(): Promise<void> {
      db.close();
    },
  };
}

/**
 * Create a SQLite-backed StorageProvider.
 *
 * Opens (or creates) a SQLite database at `dbPath`, initialises the schema
 * if it does not exist, and returns a `StorageProvider`.
 */
export function createSqliteStorage(dbPath: string): StorageProvider {
  const db = initSqliteDatabase(dbPath);
  const stmts = prepareSqliteStatements(db);
  return buildSqliteProvider(db, stmts);
}
