import { assert, assertEquals, assertNotEquals } from "@std/assert";
import { createHash } from "node:crypto";
import { join } from "@std/path";
import {
  listSentinelAttackEvidence,
  readSentinelAttackEvidence,
  readSentinelAttackEvidenceBody,
  recordSentinelAttackEvidence,
} from "../../src/sentinel/attack_evidence.ts";

const scope = {
  caseId: "attack-case",
  runId: "run-1",
  evidenceRevision: 3,
  targetId: "asset:web",
};

async function withDir(run: (path: string) => void | Promise<void>) {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "assessment.json");
  try {
    await run(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("attack evidence stores exact bodies by digest and replays request IDs", async () => {
  await withDir((path) => {
    const record = recordSentinelAttackEvidence(path, {
      ...scope,
      kind: "command",
      title: "curl",
      summary: "HTTP response body",
      body: "exact output",
      requestId: "11111111-1111-4111-8111-111111111111",
      metadata: { program: "curl", exit_code: 0 },
    });
    assert(record);
    assertEquals(
      record?.sha256,
      createHash("sha256").update("exact output").digest("hex"),
    );
    assertEquals(record?.preview, "exact output");
    assertEquals(
      readSentinelAttackEvidence(path, record!.id)?.summary,
      "HTTP response body",
    );
    assertEquals(
      readSentinelAttackEvidenceBody(path, record!),
      "exact output",
    );

    const replay = recordSentinelAttackEvidence(path, {
      ...scope,
      kind: "command",
      title: "changed",
      summary: "changed",
      body: "changed",
      requestId: "11111111-1111-4111-8111-111111111111",
    });
    assertEquals(replay?.id, record?.id);
    assertEquals(replay?.body === undefined, true);
    assertEquals(
      listSentinelAttackEvidence(path, {
        caseId: scope.caseId,
        runId: scope.runId,
      }).length,
      1,
    );
  });
});

Deno.test("attack evidence filters by target and kind", async () => {
  await withDir((path) => {
    for (const [index, kind] of ["dns", "tls", "dns"].entries()) {
      recordSentinelAttackEvidence(path, {
        ...scope,
        targetId: index === 2 ? "asset:other" : scope.targetId,
        kind: kind as "dns" | "tls",
        title: `title ${index}`,
        summary: `summary ${index}`,
        body: `body ${index}`,
        requestId: `2222222${index}-2222-4222-8222-222222222222`,
      });
    }
    assertEquals(
      listSentinelAttackEvidence(path, {
        caseId: scope.caseId,
        runId: scope.runId,
        kind: "dns",
      }).length,
      2,
    );
    assertEquals(
      listSentinelAttackEvidence(path, {
        ...scope,
        targetId: "asset:other",
      }).length,
      1,
    );
    assertEquals(
      listSentinelAttackEvidence(path, {
        ...scope,
        offset: 1,
        limit: 1,
      }).length,
      1,
    );
    assertNotEquals(
      listSentinelAttackEvidence(path, {
        ...scope,
        limit: 2,
      })[0].id,
      undefined,
    );
  });
});
