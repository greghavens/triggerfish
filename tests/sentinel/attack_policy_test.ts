import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import {
  attackTierGranted,
  readSentinelAttackBudget,
  readSentinelAttackPolicy,
  recordSentinelAttackPolicy,
  sentinelAttackToolPolicies,
  takeSentinelAttackBudget,
  withSentinelAttackConcurrency,
} from "../../src/sentinel/attack_policy.ts";

async function withDir(run: (path: string) => void | Promise<void>) {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "assessment.json");
  try {
    await run(path);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("attack policy defaults to safe tiers and replaces grants idempotently", async () => {
  await withDir((path) => {
    const initial = readSentinelAttackPolicy(path, "case", "run");
    assertEquals(initial.tiers, ["active-safe", "observe"]);
    assert(attackTierGranted(initial, "active-safe"));
    assert(!attackTierGranted(initial, "credential"));

    const requestId = "33333333-3333-4333-8333-333333333333";
    const grant = recordSentinelAttackPolicy(path, {
      caseId: "case",
      runId: "run",
      tiers: ["active-safe", "credential", "observe"],
      note: "Allow credential validation",
      requestId,
    });
    assert(grant);
    assertEquals(
      recordSentinelAttackPolicy(path, {
        caseId: "case",
        runId: "run",
        tiers: ["observe"],
        requestId,
      })?.tiers,
      ["active-safe", "credential", "observe"],
    );
    const updated = readSentinelAttackPolicy(path, "case", "run");
    assert(attackTierGranted(updated, "credential"));
    assertEquals(updated.note, "Allow credential validation");
  });
});

Deno.test("attack budget enforces the window and run limits", async () => {
  await withDir((path) => {
    const now = 1_000_000;
    const first = takeSentinelAttackBudget(path, {
      caseId: "case",
      runId: "run",
      tool: "sentinel_dns_query",
      cost: 200,
      now,
    });
    assert(first.ok);
    const second = takeSentinelAttackBudget(path, {
      caseId: "case",
      runId: "run",
      tool: "sentinel_dns_query",
      cost: 50,
      now: now + 1,
    });
    assert(!second.ok);
    assertEquals(second.remainingWindow, 40);
    const later = takeSentinelAttackBudget(path, {
      caseId: "case",
      runId: "run",
      tool: "sentinel_dns_query",
      cost: 40,
      now: now + 120_000,
    });
    assert(later.ok);
    const budget = readSentinelAttackBudget(path, {
      caseId: "case",
      runId: "run",
      now: now + 120_000,
    });
    assertEquals(budget.usedRun, 240);
    assertEquals(budget.remainingWindow, 200);
  });
});

Deno.test("attack concurrency caps simultaneous work", async () => {
  let active = 0;
  let maximum = 0;
  await Promise.all(
    Array.from({ length: 10 }, async () => {
      await withSentinelAttackConcurrency("case\nrun", undefined, async () => {
        active++;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active--;
      });
    }),
  );
  assert(maximum <= 4, `maximum was ${maximum}`);
  assert(maximum >= 2);
});

Deno.test("every policy tool has a distinct tier", () => {
  const names = Object.keys(sentinelAttackToolPolicies);
  assertEquals(new Set(names).size, names.length);
  for (const policy of Object.values(sentinelAttackToolPolicies)) {
    assert(policy.summary.length > 0);
  }
});
