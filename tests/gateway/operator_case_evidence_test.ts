import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import type { OperatorRunRef } from "../../src/core/operator_runs.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import type { OperatorRunToolContext } from "../../src/gateway/operator_run_tool.ts";
import {
  caseEvidenceKinds,
  executeCaseEvidence,
} from "../../src/gateway/operator_case_evidence.ts";
import { ingestSentinelTraffic } from "../../src/cli/commands/sentinel_traffic.ts";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";
import {
  recordSentinelOperatingConstraints,
  startSentinelAssessment,
  stopSentinelAssessment,
} from "../../src/sentinel/assessment_store.ts";
import { openSentinelAdaptiveStore } from "../../src/sentinel/adaptive_store.ts";
import { openSentinelWorkerGraphFacts } from "../../src/sentinel/worker_graph_facts.ts";
import { digestSentinelSnapshot } from "../../src/sentinel/shared_inventory.ts";

Deno.test("Retained evidence families reopen exact sources, compare historical and current labels and fence replay", async () => {
  const baseDir = await Deno.makeTempDir();
  try {
    const id = "reviewed";
    const path = resolveSentinelCasePath(baseDir, id);
    await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [
          {
            kind: "asset",
            id: "service",
            label: "Reviewed service",
            aliases: ["service.example"],
          },
          {
            kind: "finding",
            id: "finding",
            label: "Reviewed finding",
            severity: "low",
          },
          {
            kind: "finding",
            id: "finding-z",
            label: "Second saved finding",
            severity: "low",
          },
          { kind: "evidence", id: "evidence", label: "Reviewed evidence" },
        ],
        edges: [{ from: "finding-z", to: "service", relation: "affects" }, {
          from: "finding",
          to: "service",
          relation: "affects",
        }, {
          from: "evidence",
          to: "service",
          relation: "observed_on",
        }],
      }),
      { mode: 0o600 },
    );
    await ingestSentinelTraffic(
      new Blob([
        JSON.stringify({
          request: {
            method: "GET",
            url: "https://service.example/private?token=never-in-metadata",
          },
          response: { status: 200 },
          startedDateTime: "2026-01-01T00:00:00Z",
        }),
      ]).stream(),
      "reviewed HTTP metadata",
      path,
    );
    const state = startSentinelAssessment(path);
    const { revision } = state;
    const runId = state.plan.runId!;
    const db = openSentinelAdaptiveStore(
      join(dirname(path), "sentinel-adaptive.db"),
    );
    let taskId: string;
    try {
      const saved = "evidence:one";
      db.sync(
        saved,
        [{ kind: "trace", nodeId: "service", reason: "fixture" }],
        null,
        {
          number: revision,
          goal: { id: runId, label: "Review saved evidence" },
        },
      );
      const lease = db.claim(saved)!;
      taskId = lease.task.id;
      assert(
        db.complete({
          taskId,
          leaseToken: lease.leaseToken,
          observation: {
            summary: "Reviewed output",
            marker: "body-only-query",
            text: "X".repeat(2200),
          },
        }),
      );
      const review = db.claimModelReview(saved, "fixture")!;
      assert(
        db.finishModelReview(saved, review.task.id, review.token, {
          note: "Reviewed",
          steps: [{ tool: "sentinel_report", outcome: "returned" }],
        }),
      );
    } finally {
      db.close();
    }
    const facts = openSentinelWorkerGraphFacts(path);
    try {
      assert(facts.record({
        caseId: id,
        runId,
        evidenceRevision: revision,
        taskId,
        targetId: "service",
        snapshotDigest: digestSentinelSnapshot(
          state.result!.sharedGraph.snapshot!,
        ),
        resultSha256: "a".repeat(64),
        relationship: {
          from: "evidence",
          to: "service",
          relation: "observed_on",
        },
        sourceStepIndex: 0,
        requestId: crypto.randomUUID(),
      }, () => true));
    } finally {
      facts.close();
    }
    let historical: ClassificationLevel = "CONFIDENTIAL",
      current: ClassificationLevel = "INTERNAL";
    let deny: string | undefined;
    let fence: (() => Promise<boolean>) | undefined;
    const calls: string[] = [];
    const context: OperatorRunToolContext = {
      authenticatedOwnerSessionId: "owner",
      isOwnerSourceCurrent: () => true,
      authorizeSavedCall: () => Promise.resolve(true),
      authorizeSavedResponse: () => Promise.resolve(true),
      ceiling: "CONFIDENTIAL",
      bindResponseSource: (_current, authorize) => fence = authorize,
      authorizeSentinelTraceRead: (scope, name, args, result, level) => {
        assertEquals(scope.caseId, id);
        assertEquals(scope.revision, revision);
        assertEquals(level, "CONFIDENTIAL");
        if (name === "sentinel_traffic_get") {
          assert(
            typeof args.digest === "string" &&
              typeof args.evidenceId === "string",
          );
        }
        if (name === "sentinel_graph_facts") {
          assert(typeof args.id === "string");
        }
        calls.push(name);
        return Promise.resolve(name !== deny || result === undefined);
      },
    };
    const controller = {
      inspect: (ref: OperatorRunRef) =>
        Promise.resolve({
          ref: { ...ref, revision },
          label: id,
          status: "active",
          classification: ref.revision ? historical : current,
        }),
    };
    const run = (payload: Record<string, unknown>, authority = context) =>
      executeCaseEvidence(baseDir, payload, authority, controller);
    const exactSources = [
      "sentinel_graph_facts",
      "sentinel_provenance_node",
      "sentinel_traffic_get",
      "sentinel_worker_trace_search",
      "sentinel_worker_observation",
    ];
    for (const [index, evidenceKind] of caseEvidenceKinds.entries()) {
      const args = {
        action: "search_case_evidence",
        evidenceKind,
        scopes: [{ id, revision }],
        query: "",
      };
      calls.length = 0;
      const result = await run(args);
      const page = JSON.parse(result);
      const [match] = page.groups[0].matches;
      assert(match, evidenceKind);
      assert(calls.includes(exactSources[index]), evidenceKind);
      assertEquals(match.runId, runId);
      assertEquals(match.caseId, id);
      assertEquals(match.revision, revision);
      assertEquals(page._classification, "CONFIDENTIAL");
      const detail = {
        ...args,
        action: "case_evidence_detail",
        digest: match.digest,
      };
      const read = JSON.parse(await run(detail)).match;
      assert(read.record);
      assertEquals(read.digest, match.digest);
      assert(!JSON.stringify(read).includes("never-in-metadata"));
      if (evidenceKind === "output") {
        assertEquals(read.record.nextOffset, 1000);
        const next = JSON.parse(await run({ ...detail, offset: 1000 })).match;
        assertEquals(next.digest, match.digest);
        assertEquals(next.record.offset, 1000);
        assertEquals(
          JSON.parse(await run({ ...args, query: "body-only-query" })).groups[0]
            .matches,
          [],
        );
      }
      assertStringIncludes(
        await run({ ...detail, digest: "0".repeat(64) }),
        "unavailable",
      );
      deny = exactSources[index];
      assert(fence && !await fence());
      assertStringIncludes(await run(args), "unavailable");
      deny = undefined;
      current = "RESTRICTED";
      assert(fence && !await fence());
      assertStringIncludes(await run(args), "unavailable");
      current = "INTERNAL";
      assertStringIncludes(
        await run(args, { ...context, authenticatedOwnerSessionId: undefined }),
        "unavailable",
      );
    }
    const census = {
      action: "search_case_evidence",
      evidenceKind: "finding",
      scopes: [{ id, revision }],
      limit: 1,
    };
    const first = JSON.parse(await run(census)).groups[0];
    assertEquals(first.total, 2);
    const second = JSON.parse(
      await run({
        ...census,
        scopes: [{ id, revision, offset: first.nextOffset }],
      }),
    ).groups[0].matches[0];
    const deniedNode = "finding:" + second.id;
    const unavailable = await run(census, {
      ...context,
      authorizeSentinelTraceRead: (scope, name, args, result, level) =>
        args.node === deniedNode
          ? Promise.resolve(false)
          : context.authorizeSentinelTraceRead!(
            scope,
            name,
            args,
            result,
            level,
          ),
    });
    assertStringIncludes(unavailable, "unavailable");
    assert(!unavailable.includes('"total"'));
    historical = "INTERNAL";
    current = "CONFIDENTIAL";
    const args = {
      action: "search_case_evidence",
      evidenceKind: "finding",
      scopes: [{ id, revision }],
    };
    assertEquals(JSON.parse(await run(args))._classification, "CONFIDENTIAL");
    assertStringIncludes(
      await run(args, { ...context, ceiling: "INTERNAL" }),
      "unavailable",
    );
    assert(stopSentinelAssessment(path, { runId, revision }));
    const newer = startSentinelAssessment(path);
    assert(newer.plan.runId !== runId);
    assert(recordSentinelOperatingConstraints(path, {
      runId: newer.plan.runId!,
      evidenceRevision: newer.revision,
      expectedVersion: 0,
      requestId: crypto.randomUUID(),
      operatorScope: "fixture",
      constraints: { deniedKinds: [], allowedAssetIds: [] },
    }));
    for (const evidenceKind of caseEvidenceKinds) {
      const after = JSON.parse(await run({ ...args, evidenceKind })).groups[0];
      assertEquals(after.matches, [], evidenceKind);
    }
  } finally {
    await Deno.remove(baseDir, { recursive: true });
  }
});
