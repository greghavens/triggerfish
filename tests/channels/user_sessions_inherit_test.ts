/**
 * A re-registered channel's user session manager keeps the open sessions
 * (and their taint) of the manager it replaces.
 */
import { assert, assertEquals } from "@std/assert";
import { createUserSessionManager } from "../../src/channels/user_sessions.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";

function manager(
  channelDefault: ClassificationLevel,
  inheritSessionsFrom?: ReturnType<typeof createUserSessionManager>,
) {
  return createUserSessionManager(
    { channelDefault, userOverrides: new Map() },
    { inheritSessionsFrom },
  );
}

Deno.test("user sessions: a successor shares its predecessor's open sessions", () => {
  const before = manager("CONFIDENTIAL");
  const open = before.getOrCreate("telegram", "5");
  before.updateSession("telegram", "5", { ...open, taint: "CONFIDENTIAL" });
  const after = manager("PUBLIC", before);
  assertEquals(after.getSession("telegram", "5")?.taint, "CONFIDENTIAL");
  assertEquals(after.getOrCreate("telegram", "5").id, open.id);
  assert(after.knownUsers().includes("5"));
  before.updateSession("telegram", "5", { ...open, taint: "RESTRICTED" });
  assertEquals(after.getSession("telegram", "5")?.taint, "RESTRICTED");
  assertEquals(after.getClassification("5"), "PUBLIC");
});

Deno.test("user sessions: without a predecessor the store starts empty", () => {
  const first = manager("PUBLIC");
  first.getOrCreate("telegram", "5");
  const unrelated = manager("PUBLIC");
  assertEquals(unrelated.getSession("telegram", "5"), undefined);
});

Deno.test("user sessions: runtime pairing classifications are not inherited", () => {
  const before = manager("PUBLIC");
  before.addClassification("7", "INTERNAL");
  const after = manager("PUBLIC", before);
  assertEquals(after.hasExplicitClassification("7"), false);
});

Deno.test("user sessions: an unknown predecessor starts a fresh store", () => {
  const foreign = {
    ...manager("PUBLIC"),
  };
  foreign.getOrCreate("telegram", "9");
  const after = manager("PUBLIC", foreign);
  assertEquals(after.getSession("telegram", "9"), undefined);
});
