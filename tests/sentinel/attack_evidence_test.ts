import {
  assert,
  assertEquals,
  assertNotEquals,
  assertThrows,
} from "@std/assert";
import { createHash } from "node:crypto";
import { dirname, join } from "@std/path";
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
    assertEquals(replay, record);
    assertEquals(
      [...Deno.readDirSync(join(dirname(path), "sentinel-attack-blobs"))]
        .length,
      1,
    );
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

const fixture = {
  ...scope,
  kind: "dns" as const,
  title: "Fixture label",
  summary: "Fixture summary",
  body: "Fixture text",
  requestId: "fixture",
};

Deno.test("attack evidence scopes request IDs and preserves stored legacy IDs", async () => {
  await withDir((path) => {
    const first = recordSentinelAttackEvidence(path, fixture);
    assert(first);
    const index = join(dirname(path), "sentinel-attack-evidence.json");
    const legacy = {
      ...first,
      id: `sentinel-evidence:${
        createHash("sha256").update(fixture.requestId).digest("hex")
      }`,
    };
    Deno.writeTextFileSync(
      index,
      JSON.stringify({ version: 1, evidence: [legacy] }),
    );
    assertEquals(recordSentinelAttackEvidence(path, fixture), legacy);
    const otherRun = recordSentinelAttackEvidence(path, {
      ...fixture,
      runId: "run-2",
      body: "Run two",
    });
    const otherCase = recordSentinelAttackEvidence(path, {
      ...fixture,
      caseId: "other",
      body: "Other case",
    });
    assert(otherRun && otherCase);
    assertEquals(new Set([legacy.id, otherRun.id, otherCase.id]).size, 3);
    assertEquals(otherRun.preview, "Run two");
    assertEquals(otherCase.preview, "Other case");
  });
});

Deno.test("attack evidence preserves invalid indexes and rejects full indexes before creating blobs", async () => {
  await withDir((path) => {
    const index = join(dirname(path), "sentinel-attack-evidence.json");
    const bodyDir = join(dirname(path), "sentinel-attack-blobs");
    for (
      const invalid of [
        "{",
        '{"version":2,"evidence":[]}',
        '{"version":1,"evidence":[{}]}',
      ]
    ) {
      Deno.writeTextFileSync(index, invalid);
      assertThrows(() => recordSentinelAttackEvidence(path, fixture));
      assertEquals(Deno.readTextFileSync(index), invalid);
      assertThrows(() => Deno.statSync(bodyDir), Deno.errors.NotFound);
    }
    Deno.removeSync(index);
    const first = recordSentinelAttackEvidence(path, fixture);
    assert(first);
    const evidence = Array.from({ length: 4096 }, (_, n) => ({
      ...first,
      requestId: String(n),
      id: `sentinel-evidence:${n.toString(16).padStart(64, "0")}`,
    }));
    const full = JSON.stringify({ version: 1, evidence });
    Deno.writeTextFileSync(index, full);
    assertEquals(
      recordSentinelAttackEvidence(path, { ...fixture, body: "Rejected body" }),
      undefined,
    );
    assertEquals(Deno.readTextFileSync(index), full);
    assertEquals([...Deno.readDirSync(bodyDir)].map(({ name }) => name), [
      first.sha256,
    ]);
  });
});

Deno.test("attack evidence bounds UTF-8 and verifies stored bytes on read", async () => {
  await withDir((path) => {
    const body = "\uFEFF" + "界".repeat(90_000);
    const record = recordSentinelAttackEvidence(path, { ...fixture, body });
    assert(record);
    const stored = readSentinelAttackEvidenceBody(path, record);
    assert(stored !== undefined);
    assertEquals(stored, body.slice(0, Math.floor((256 * 1024) / 3)));
    assertEquals(record.bytes, new TextEncoder().encode(stored).length);
    assert(record.bytes <= 256 * 1024);
    const file = join(dirname(path), "sentinel-attack-blobs", record.sha256);
    Deno.writeTextFileSync(file, "changed");
    assertEquals(readSentinelAttackEvidenceBody(path, record), undefined);
    assertThrows(() => recordSentinelAttackEvidence(path, fixture));
  });
});
