import { assertEquals, assertStrictEquals, assertThrows } from "@std/assert";
import { DatabaseSync } from "node:sqlite";
import { withImmediateTransaction } from "../../../src/core/storage/sqlite_transaction.ts";

Deno.test("An immediate transaction reserves the write lock and commits its return value", () => {
  const path = Deno.makeTempFileSync();
  try {
    using writer = new DatabaseSync(path);
    using observer = new DatabaseSync(path);
    writer.exec("CREATE TABLE entries (value TEXT)");
    observer.exec("PRAGMA busy_timeout = 0");
    const result = withImmediateTransaction(writer, () => {
      assertThrows(
        () => observer.exec("INSERT INTO entries VALUES ('concurrent')"),
        Error,
        "locked",
      );
      writer.exec("INSERT INTO entries VALUES ('committed')");
      return 17;
    });

    assertEquals(result, 17);
    assertEquals(
      observer.prepare("SELECT value FROM entries").get()?.value,
      "committed",
    );
    observer.exec("INSERT INTO entries VALUES ('later')");
  } finally {
    Deno.removeSync(path);
  }
});

Deno.test("A failed immediate transaction rolls back and propagates the original error", () => {
  using db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE entries (value TEXT)");
  const reason = new Error("failed write");
  const thrown = assertThrows(() =>
    withImmediateTransaction(db, () => {
      db.exec("INSERT INTO entries VALUES ('partial')");
      throw reason;
    })
  );
  assertStrictEquals(thrown, reason);
  assertEquals(
    db.prepare("SELECT COUNT(*) AS count FROM entries").get()?.count,
    0,
  );
  db.exec("BEGIN IMMEDIATE");
  db.exec("ROLLBACK");
});
