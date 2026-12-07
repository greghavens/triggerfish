import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { advanceAdaptiveSentinel } from "../../src/gateway/sentinel_adaptive_runtime.ts";
import { openSentinelAdaptiveStore } from "../../src/sentinel/adaptive_store.ts";
import { executeSentinelAttackTool } from "../../src/gateway/sentinel_attack_tools.ts";
import {
  recordSentinelAttackPolicy,
} from "../../src/sentinel/attack_policy.ts";
import {
  listSentinelAttackEvidence,
  readSentinelAttackEvidenceBody,
} from "../../src/sentinel/attack_evidence.ts";
import {
  adaptiveRevision,
  MODEL_ASSIGNMENT_REASON,
} from "../../src/sentinel/adaptive_planner.ts";
import { startSentinelAssessment } from "../../src/sentinel/assessment_store.ts";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";
import type { SentinelAgentOptions } from "../../src/gateway/sentinel_agent.ts";

type State = ReturnType<typeof startSentinelAssessment>;

function lease(path: string, state: State) {
  const revision = adaptiveRevision(state);
  advanceAdaptiveSentinel(path, state);
  const store = openSentinelAdaptiveStore(
    join(dirname(path), "sentinel-adaptive.db"),
  );
  try {
    store.sync(revision, [{
      kind: "review_evidence",
      nodeId: "app",
      reason: MODEL_ASSIGNMENT_REASON,
    }], store.activeRevision());
    advanceAdaptiveSentinel(path, state);
    const claimed = store.claimModelReview(
      revision,
      MODEL_ASSIGNMENT_REASON,
      (task) => task.kind === "review_evidence" && task.nodeId === "app",
    );
    assert(claimed);
    return {
      assessmentRevision: state.revision,
      assignedTaskId: claimed.task.id,
      assignedTaskLeaseToken: claimed.token,
    };
  } finally {
    store.close();
  }
}

Deno.test("attack tools enforce tiers and record bounded HTTP evidence", async () => {
  const baseDir = await Deno.makeTempDir();
  const path = resolveSentinelCasePath(baseDir, "attack");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0 },
    (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/login") {
        return new Response("ok", {
          status: 200,
          headers: { "set-cookie": "sid=abc; Path=/" },
        });
      }
      return new Response("attack fixture", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    },
  );
  try {
    const port = (server.addr as Deno.NetAddr).port;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{
          kind: "asset",
          id: "app",
          label: "Fixture app",
          properties: { url: [`http://127.0.0.1:${port}/`] },
        }],
        edges: [],
      }),
    );
    const state = startSentinelAssessment(path);
    const assigned = lease(path, state);
    const scope = { snapshotPath: path, ...assigned } as
      & SentinelAgentOptions
      & { snapshotPath: string };

    const denied = await executeSentinelAttackTool(
      scope,
      "sentinel_command",
      {
        program: "openssl",
        args: ["version"],
        requestId: "55555555-5555-4555-8555-555555555555",
      },
    );
    assert(typeof denied === "string" && denied.includes("state-changing"));

    recordSentinelAttackPolicy(path, {
      caseId: "attack",
      runId: state.plan.runId!,
      tiers: ["observe", "active-safe"],
      requestId: "66666666-6666-4666-8666-666666666666",
    });

    const request = await executeSentinelAttackTool(
      scope,
      "sentinel_http_request",
      {
        action: "request",
        url: `http://127.0.0.1:${port}/`,
        requestId: "77777777-7777-4777-8777-777777777777",
      },
    );
    assert(typeof request === "string");
    const parsed = JSON.parse(request);
    assertEquals(parsed.exchange.status, 200);
    assert(parsed.evidence.id.startsWith("sentinel-evidence:"));
    const first = listSentinelAttackEvidence(path, {
      caseId: "attack",
      runId: state.plan.runId!,
    });
    assertEquals(first.length, 1);
    assert(
      readSentinelAttackEvidenceBody(path, first[0])?.includes(
        "attack fixture",
      ),
    );

    const comparison = await executeSentinelAttackTool(
      scope,
      "sentinel_probe_compare",
      {
        baselineId: first[0].id,
        testId: first[0].id,
        requestId: "88888888-8888-4888-8888-888888888888",
      },
    );
    assert(typeof comparison === "string");
    assertEquals(JSON.parse(comparison).comparison.verdict, "identical");
  } finally {
    await server.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("operator attack scope runs without a worker lease", async () => {
  const baseDir = await Deno.makeTempDir();
  const path = resolveSentinelCasePath(baseDir, "operator-attack");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0 },
    () => new Response("operator fixture", { status: 200 }),
  );
  try {
    const port = (server.addr as Deno.NetAddr).port;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{
          kind: "asset",
          id: "app",
          label: "Operator fixture",
          properties: { url: [`http://127.0.0.1:${port}/`] },
        }],
        edges: [],
      }),
    );
    const state = startSentinelAssessment(path);
    const result = await executeSentinelAttackTool(
      {
        snapshotPath: path,
        operatorTarget: {
          caseId: "operator-attack",
          runId: state.plan.runId!,
          revision: state.revision,
          targetId: "app",
          host: "127.0.0.1",
        },
      },
      "sentinel_http_request",
      {
        url: `http://127.0.0.1:${port}/`,
        requestId: "99999999-9999-4999-8999-999999999999",
      },
    );
    assert(typeof result === "string");
    assertEquals(JSON.parse(result).exchange.status, 200);
    assertEquals(
      listSentinelAttackEvidence(path, {
        caseId: "operator-attack",
        runId: state.plan.runId!,
      }).length,
      1,
    );
  } finally {
    await server.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});
