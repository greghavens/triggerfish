import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { dirname } from "@std/path";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";
import { startSentinelAssessment } from "../../src/sentinel/assessment_store.ts";
import { readGitHubDependencyReview } from "../../src/sentinel/github_workflow_runs.ts";
import {
  assessDependencyChanges,
  type DependencyReviewSource,
} from "../../src/gateway/operator_dependency_review.ts";
import type { OperatorRunToolContext } from "../../src/gateway/operator_run_tool.ts";

const pair = { base: "a".repeat(40), head: "b".repeat(40) };
const vulnerable = {
  change_type: "added",
  name: "org/library",
  version: "1.0.1",
  vulnerabilities: [{
    severity: "high",
    advisory_ghsa_id: "GHSA-fqfj-cmh6-hj49",
  }],
};

Deno.test("GitHub dependency review bounds the GitHub response and reports snapshot warnings", async () => {
  const project = (body: unknown, headers: Record<string, string> = {}) =>
    readGitHubDependencyReview("org", "app", pair, {
      token: "fixture",
      request: () =>
        Promise.resolve({ ok: true, value: Response.json(body, { headers }) }),
    });
  const result = await project([...Array(10).fill(vulnerable), {
    change_type: "removed",
  }], { "x-github-dependency-graph-snapshot-warnings": "opaque-warning" });
  assertEquals([
    result.added,
    result.removed,
    result.advisoryMatches,
    result.sample.length,
    result.snapshotWarnings,
  ], [10, 1, 10, 8, true]);
  assert(!JSON.stringify(result).includes("opaque-warning"));
  await assertRejects(() => project(Array(501).fill(vulnerable)));
  await assertRejects(() =>
    project([{
      ...vulnerable,
      vulnerabilities: [{
        severity: "high",
        advisory_ghsa_id: "<adversarial text>",
      }],
    }])
  );
  await assertRejects(() =>
    project([], { link: '<https://example.invalid/>; rel="next"' })
  );
});

Deno.test("Dependency review reopens the same active case, repository identity, policy, credential and verdict", async () => {
  const base = await Deno.makeTempDir();
  try {
    const caseId = "case-a", asset = "repository";
    const path = resolveSentinelCasePath(base, caseId);
    await Deno.mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{ kind: "asset", id: asset, label: "repo" }],
        edges: [],
      }),
      { mode: 0o600 },
    );
    const { revision } = startSentinelAssessment(path);
    const args = {
      action: "review_dependency_changes",
      kind: "sentinel",
      id: caseId,
      revision,
      assetId: asset,
    };
    let visibility = "internal",
      repositoryId = 12,
      changed = false,
      rotated = false,
      reads = 0;
    const source: DependencyReviewSource = {
      scopes: [{
        case: caseId,
        asset,
        owner: "org",
        repo: "app",
        repository_id: 12,
        dependency_review: pair,
      }],
      resolveToken: () => Promise.resolve(rotated ? "rotated" : "fixture"),
      ssrfChecker: () =>
        Promise.resolve({ ok: false, error: "fixture has no live network" }),
      request: (url) => {
        reads++;
        return Promise.resolve({
          ok: true,
          value: Response.json(
            String(url).includes("/dependency-graph/")
              ? changed ? [] : [vulnerable]
              : { id: repositoryId, full_name: "org/app", visibility },
          ),
        });
      },
    };
    let replay: (() => Promise<boolean>) | undefined;
    const controller = new AbortController();
    const context: OperatorRunToolContext = {
      sourceSignal: controller.signal,
      authenticatedOwnerSessionId: "owner",
      ceiling: "INTERNAL",
      inputClassification: "INTERNAL",
      isOwnerSourceCurrent: () => true,
      authorizeOwnerRunCall: () => Promise.resolve(true),
      authorizeSentinelCaseRead: (id, rev) => id === caseId && rev === revision,
      authorizeRepositoryVisibilityDestination: () => Promise.resolve(true),
      authorizeSavedCall: () => Promise.resolve(false),
      authorizeSavedResponse: () => Promise.resolve(true),
      bindResponseSource: (_check, verify) => {
        replay = verify;
      },
    };
    for (
      const invalid of [{ ...args, assetId: "unknown" }, {
        ...args,
        head: pair.head,
      }, { ...args, revision: revision + 1 }]
    ) {
      assertStringIncludes(
        await assessDependencyChanges(base, invalid, context, source),
        "unavailable",
      );
    }
    assertStringIncludes(
      await assessDependencyChanges(base, args, {
        ...context,
        sourceSignal: undefined,
      }, source),
      "unavailable",
    );
    assertEquals(reads, 0);
    const result = await assessDependencyChanges(base, args, context, source);
    assertEquals(JSON.parse(result).advisoryMatches, 1);
    assert(replay);
    assert(await replay());
    changed = true;
    assertEquals(await replay(), false);
    changed = false;
    repositoryId = 99;
    assertEquals(await replay(), false);
    repositoryId = 12;
    visibility = "private";
    assertEquals(await replay(), false);
    visibility = "public";
    assertEquals(await replay(), false);
    visibility = "internal";
    rotated = true;
    assertEquals(await replay(), false);
    rotated = false;
    controller.abort();
    const before = reads;
    assertEquals(await replay(), false);
    assertEquals(reads, before);
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
