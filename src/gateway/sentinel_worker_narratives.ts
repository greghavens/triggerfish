/** @module gateway/sentinel_worker_narratives */

import {
  type SentinelWorkerNarrativeReceipt,
  type WorkerNarrativeFactSource,
  workerNarrativeSources,
} from "../sentinel/worker_narratives.ts";
import { dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import {
  readSentinelAssessment,
  readSentinelOperatingConstraints,
} from "../sentinel/assessment_store.ts";
import { readAdaptiveWorkerNarrative } from "../sentinel/adaptive_store.ts";
import { SENTINEL_PROVENANCE_NODE_READ } from "../sentinel/worker_goal_recovery.ts";
import { sentinelOperatingConstraintsAllow } from "../sentinel/operating_constraints.ts";
import { locateSentinelCase } from "../sentinel/cases.ts";
import { readProjectedSentinelTrafficReceipt } from "./sentinel_traffic_tool.ts";
import { resolveWorkerNarrativeAlert } from "../sentinel/worker_narrative_alerts.ts";

export function currentWorkerNarrativeScope(
  path: string,
  runId: string,
  revision: number,
) {
  const state = readSentinelAssessment(path);
  const graph = state?.result?.sharedGraph.snapshot;
  const location = locateSentinelCase(path);
  if (
    !state?.active || state.paused || state.revision !== revision ||
    state.plan.runId !== runId || !graph || !location
  ) return;
  const constraints = readSentinelOperatingConstraints(path, runId);
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const links = new Map<string, Set<string>>();
  const allowed = new Map<string, boolean>();
  function canRead(nodeId: string) {
    let resolved = allowed.get(nodeId);
    if (resolved === undefined) {
      resolved = sentinelOperatingConstraintsAllow(constraints?.constraints, {
        kind: "review_evidence",
        nodeId,
      }, graph);
      allowed.set(nodeId, resolved);
    }
    return resolved;
  }
  for (const { from, to } of graph.edges) {
    const asset = nodes.get(from)?.kind === "asset" ? from : to;
    const evidence = asset === from ? to : from;
    if (
      nodes.get(asset)?.kind !== "asset" ||
      nodes.get(evidence)?.kind !== "evidence"
    ) continue;
    let owned = links.get(asset);
    if (!owned) links.set(asset, owned = new Set());
    owned.add(evidence);
  }
  return (
    asset: string,
    evidenceId: string,
    trafficDigest?: string,
    upstreamCheck?: string,
  ) => {
    if (upstreamCheck) {
      const source = resolveWorkerNarrativeAlert(
        path,
        runId,
        revision,
        asset,
        evidenceId,
        upstreamCheck,
      );
      return source &&
        {
          caseId: location.caseId,
          runId,
          alert: source.alert,
          alertProjection: source.projection,
          constraintsVersion: source.constraintsVersion,
          constraintsDigest: source.constraintsDigest,
          evidence: undefined,
          traffic: undefined,
        };
    }
    const evidence = nodes.get(evidenceId);
    if (
      evidence?.kind !== "evidence" || evidence.executionSource ||
      evidence.nativeWorkflowSource || !links.get(asset)?.has(evidenceId) ||
      !canRead(asset) || !canRead(evidenceId)
    ) return;
    const traffic = trafficDigest
      ? readProjectedSentinelTrafficReceipt(
        path,
        location.caseId,
        revision,
        { evidenceId, digest: trafficDigest },
        asset,
      )
      : undefined;
    if (trafficDigest && !traffic) return;
    return {
      caseId: location.caseId,
      runId,
      evidence,
      alert: undefined,
      alertProjection: undefined,
      ...(traffic && { traffic }),
      constraintsVersion: constraints?.version,
      constraintsDigest: constraints?.digest,
    };
  };
}

export function currentWorkerNarrativeEvidence(
  path: string,
  runId: string,
  revision: number,
  asset: string,
  evidenceId: string,
  trafficDigest?: string,
  upstreamCheck?: string,
) {
  return currentWorkerNarrativeScope(path, runId, revision)?.(
    asset,
    evidenceId,
    trafficDigest,
    upstreamCheck,
  );
}

export function currentWorkerNarrative(
  path: string,
  runId: string,
  revision: number,
  id: string,
  asset: string,
) {
  const record = readAdaptiveWorkerNarrative(
    join(dirname(path), "sentinel-adaptive.db"),
    runId,
    revision,
    { id },
  );
  if (record?.targetId !== asset || record.evidenceRevision !== revision) {
    return;
  }
  for (
    const proof of workerNarrativeSources(record.receipt, record.stepIndex)
  ) {
    const source = currentWorkerNarrativeEvidence(
      path,
      runId,
      revision,
      asset,
      proof.evidenceId,
      proof.trafficDigest,
      proof.upstreamCheck,
    );
    const projection = source?.traffic ?? source?.alertProjection;
    if (
      !source || (projection &&
        createHash("sha256").update(JSON.stringify(projection)).digest(
            "hex",
          ) !==
          proof.sourceSha256)
    ) return;
  }
  return record;
}

export function workerNarrativeEvidenceCall(
  evidenceId: string,
  revision: number,
) {
  return {
    name: SENTINEL_PROVENANCE_NODE_READ,
    args: { node: "evidence:" + evidenceId, revision },
  };
}

/** Complete the same authorization for every source before making a batch visible. */
export async function authorizeWorkerNarrativeSources(
  receipt: SentinelWorkerNarrativeReceipt,
  authorize: (
    source: WorkerNarrativeFactSource,
  ) => Promise<boolean> | undefined,
) {
  for (const source of workerNarrativeSources(receipt, 0)) {
    if (!await authorize(source)) return false;
  }
  return true;
}
