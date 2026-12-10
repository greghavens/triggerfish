/**
 * Authorized current case references for a versioned inventory change.
 * @module
 */

import { canFlowTo } from "../core/types/classification.ts";
import { matchSentinelInventoryAssets } from "../sentinel/asset_discovery_evidence.ts";
import {
  readSentinelAssessment,
  readSentinelAssessmentRevisionIndex,
  readSentinelOperatingConstraints,
} from "../sentinel/assessment_store.ts";
import {
  listSentinelCaseIds,
  resolveSentinelCasePath,
} from "../sentinel/cases.ts";
import { loadSentinelGraph } from "../sentinel/graph.ts";
import { readSentinelWorkerFindingReport } from "../sentinel/worker_finding_store.ts";
import type { OperatorRunToolContext } from "./operator_run_tool.ts";

type Snapshot = ReturnType<ReturnType<typeof loadSentinelGraph>["snapshot"]>;
export interface BatchAssetRef {
  readonly id: string;
  readonly assetIds: readonly string[];
}

export function inventoryImpactCases(baseDir: string) {
  return ["main", ...listSentinelCaseIds(baseDir)].flatMap((caseId) => {
    const latest = readSentinelAssessmentRevisionIndex(
      resolveSentinelCasePath(baseDir, caseId),
    )[0];
    return latest ? [{ caseId, revision: latest.revision }] : [];
  });
}

type Case = ReturnType<typeof inventoryImpactCases>[number];

export async function authorizeInventoryImpact(
  scopes: readonly Case[],
  context: OperatorRunToolContext,
) {
  if (
    !context.authenticatedOwnerSessionId || !context.authorizeOwnerRunCall ||
    !canFlowTo("INTERNAL", context.ceiling ?? "PUBLIC")
  ) return false;
  for (const { caseId, revision } of scopes) {
    if (context.authorizeSentinelCaseRead?.(caseId, revision) === false) {
      return false;
    }
    for (
      const action of [
        "inventory",
        "constraints",
        "findings",
        "finding_receipts",
      ]
    ) {
      if (
        !await context.authorizeOwnerRunCall({
          action,
          kind: "sentinel",
          id: caseId,
          revision,
        })
      ) return false;
    }
  }
  return true;
}

/** Only project matching IDs and membership receipts. Preserve each source item's identity. */
export function inventoryBatchImpact(
  baseDir: string,
  scopes: readonly Case[],
  sourceCaseId: string,
  sourceRevision: number,
  source: Snapshot,
  items: readonly BatchAssetRef[],
  publication: boolean,
) {
  const sourceAssets = source.nodes.filter((node) => node.kind === "asset");
  const groups = scopes.map(({ caseId, revision }) => {
    const path = resolveSentinelCasePath(baseDir, caseId);
    const state = readSentinelAssessment(path);
    const snapshot = state?.result?.sharedGraph.snapshot;
    if (!state || state.revision !== revision || !snapshot) {
      return undefined;
    }
    // A child case can receive discoveries only from its reviewed revisions.
    if (
      publication && caseId !== sourceCaseId && state.plan.linkedCaseSources &&
      !state.plan.linkedCaseSources.some((s) =>
        s.caseId === sourceCaseId && s.revision === sourceRevision
      )
    ) return [];
    const matches = matchSentinelInventoryAssets(
      sourceAssets,
      snapshot.nodes.filter((node) => node.kind === "asset"),
    );
    const policy = state.plan.runId
      ? readSentinelOperatingConstraints(path, state.plan.runId)
      : undefined;
    const members = new Set(policy?.constraints.allowedAssetIds ?? []);
    const findings =
      readSentinelWorkerFindingReport(path, revision)?.findings ?? [];
    const references = items.flatMap((item) => {
      const ids = new Set(item.assetIds.flatMap((id) => {
        const mapped = caseId === sourceCaseId ? id : matches.get(id);
        return mapped ? [mapped] : [];
      }));
      if (!ids.size) return [];
      const memberAssetIds = [...ids].filter((id) => members.has(id)).sort();
      const observations = new Set(
        snapshot.edges.filter((edge) =>
          edge.relation === "observed_on" && ids.has(edge.to)
        ).map((edge) => edge.from),
      );
      const findingIds = [
        ...new Set([
          ...snapshot.edges.flatMap((edge) =>
            edge.relation === "affects" && ids.has(edge.to)
              ? [edge.from]
              : edge.relation === "supports" && observations.has(edge.from)
              ? [edge.to]
              : []
          ),
          ...findings.filter((finding) =>
            ids.has(finding.targetId) || observations.has(finding.evidenceId)
          ).map((finding) => finding.id),
        ]),
      ].sort();
      return memberAssetIds.length || findingIds.length
        ? [{ item: item.id, memberAssetIds, findingIds }]
        : [];
    });
    return references.length
      ? [{
        caseId,
        revision,
        ...(references.some((r) => r.memberAssetIds.length) && policy && {
          membership: {
            runId: policy.runId,
            version: policy.version,
            digest: policy.digest,
          },
        }),
        references,
      }]
      : [];
  });
  if (groups.some((group) => !group)) return undefined;
  return groups.flatMap((group) => group ?? []);
}
