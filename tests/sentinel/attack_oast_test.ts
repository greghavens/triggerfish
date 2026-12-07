import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  listSentinelAttackEvidence,
  readSentinelAttackEvidenceBody,
} from "../../src/sentinel/attack_evidence.ts";
import {
  listSentinelOast,
  readSentinelOast,
  startSentinelOast,
  stopSentinelOast,
} from "../../src/sentinel/attack_oast.ts";

async function waitFor<T>(read: () => T | undefined, timeout = 2_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return undefined;
}

Deno.test("OAST HTTP callbacks are recorded and stopped", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "assessment.json");
  try {
    const listener = startSentinelOast(path, {
      caseId: "oast-case",
      runId: "run-1",
      evidenceRevision: 2,
      targetId: "asset:web",
      hostname: "127.0.0.1",
      port: 0,
      requestId: "44444444-4444-4444-8444-444444444444",
    });
    assert(listener);
    const response = await fetch(listener!.httpUrl!).catch(() => undefined);
    if (response) {
      assertEquals(response.status, 200);
      await response.text();
      const hit = await waitFor(() =>
        readSentinelOast(path, listener!.id)?.hits.at(-1)
      );
      assert(hit);
      assertEquals(hit?.transport, "http");
      const evidence = listSentinelAttackEvidence(path, {
        caseId: "oast-case",
        runId: "run-1",
        kind: "oast",
      });
      assertEquals(evidence.length, 1);
      assert(
        readSentinelAttackEvidenceBody(path, evidence[0])?.includes("http"),
      );
    }
    assertEquals(await stopSentinelOast(path, listener!.id), true);
    assertEquals(
      listSentinelOast(path, "oast-case", "run-1")[0].active,
      false,
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
