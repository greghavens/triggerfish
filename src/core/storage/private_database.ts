/** @module core/storage/private_database */

/** Open a private SQLite file under an operator-controlled directory. */
/// <reference path="../sqlite_types.d.ts" />
import { dirname } from "@std/path";
import { DatabaseSync } from "node:sqlite";
import { verifyWindowsDatabaseAcl } from "./windows_database_acl.ts";

export function openPrivateDatabase(absolute: string): DatabaseSync {
  const windows = Deno.build.os === "windows";
  const parent = Deno.lstatSync(dirname(absolute));
  if (
    !parent.isDirectory || parent.isSymlink ||
    (!windows && ((parent.mode ?? 0) & 0o022) !== 0)
  ) throw new Error("Private database requires a trusted directory.");
  if (windows) {
    verifyWindowsDatabaseAcl(absolute);
  } else {
    try {
      Deno.openSync(absolute, { write: true, createNew: true, mode: 0o600 })
        .close();
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  const file = Deno.lstatSync(absolute);
  if (
    !file.isFile || file.isSymlink || (file.nlink ?? 1) !== 1 ||
    (!windows && ((file.mode ?? 0) & 0o077) !== 0)
  ) throw new Error("Private database requires a private regular file.");
  return new DatabaseSync(absolute);
}
