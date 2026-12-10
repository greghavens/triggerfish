/**
 * Opens the database used for scheduler admissions.
 *
 * @module
 */

/** Open scheduler admission files only from an operator-controlled directory. */
/// <reference path="../core/sqlite_types.d.ts" />
import type { DatabaseSync } from "node:sqlite";
import { openPrivateDatabase } from "../core/storage/private_database.ts";
import { resolve } from "@std/path";

export function schedulerAdmissionDatabase(path: string) {
  const absolute = resolve(path);
  return function withDatabase<T>(action: (db: DatabaseSync) => T): T {
    const db = openPrivateDatabase(absolute);
    try {
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;");
      return action(db);
    } finally {
      db.close();
    }
  };
}
