import { enableLiveProviderRoutes } from "../../../src/agent/providers/live_routes.ts";
import {
  readSentinelSharedAssetDiscoveries,
  submitSentinelAssetDiscovery,
} from "../../../src/gateway/sentinel_asset_discoveries.ts";
import { dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import { createProviderRegistry } from "../../../src/agent/llm.ts";
import type { HookRunner } from "../../../src/core/policy/hooks/hooks.ts";
import {
  advanceAdaptiveSentinel,
  createSentinelModelPlanner,
  readAdaptiveSentinel,
  readAssignedSentinelModelReview,
} from "../../../src/gateway/sentinel_adaptive_runtime.ts";
import { createSentinelSubagent } from "../../../src/gateway/sentinel_agent.ts";
import { createSentinelLiveWorkflowReader } from "../../../src/gateway/sentinel_live_workflow.ts";
import { openSentinelAdaptiveStore } from "../../../src/sentinel/adaptive_store.ts";
import { readSentinelAssessment } from "../../../src/sentinel/assessment_store.ts";
import { readSentinelWorkerFindingHistory } from "../../../src/sentinel/worker_finding_store.ts";
import { resolveSentinelCasePath } from "../../../src/sentinel/cases.ts";

import { verifySentinelGitHubWorkflowAccess } from "../../../src/sentinel/github_workflow_runs.ts";

const [baseDir, phase, routeMode] = Deno.args;
const tamperedTrace = phase === "resume_task_goal_proof" &&
  Deno.args[3] === "tampered-trace";
const partialTrace = tamperedTrace || (phase === "resume_task_goal_proof" &&
  Deno.args[3] === "partial-trace");
const controlRenewal = phase.endsWith("_control_renewal");
const renewedControl = phase === "resume_control_renewal";
if (renewedControl) {
  const renewalTime = Number(
    Deno.readTextFileSync(join(baseDir, "renewal-clock")),
  );
  Date.now = () => renewalTime;
}
const path = resolveSentinelCasePath(baseDir);
const directUnavailable = phase === "resume_traffic_direct_blob_unavailable";
const directTraffic = phase.endsWith("_traffic_direct_blob") ||
  directUnavailable;
const trafficPayload = phase.endsWith("_traffic_payload");
const trafficListing = phase.endsWith("_traffic_listing");
const trafficSearch = phase.endsWith("_traffic_search");
const trafficBatch = phase.endsWith("_traffic_batch") || trafficSearch ||
  trafficListing || trafficPayload || directTraffic ||
  phase === "resume_traffic_unavailable";
const traffic = trafficBatch
  ? JSON.parse(await Deno.readTextFile(join(baseDir, "fixture-traffic.json")))
  : undefined;
const database = join(dirname(path), "sentinel-adaptive.db");
const metadataUrl =
  "https://api.github.com/repos/owner/pipeline/actions/workflows/17";
const allowedUrl = `${metadataUrl}/runs?per_page=10&page=1`;
const executionEvidence = phase.includes("_execution_evidence");
const executionFollowup = phase.endsWith("_execution_evidence_followup");
const nativeReceiptNode = (() => {
  try {
    return Deno.readTextFileSync(
      join(baseDir, "native-execution-evidence-node"),
    );
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
})();
const receiptNode = nativeReceiptNode ?? (() => {
  if (executionEvidence) {
    try {
      return Deno.readTextFileSync(join(baseDir, "followup-evidence-node"));
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  }
  return `execution-evidence:${"e".repeat(64)}`;
})();
const executionDiscovery = phase.endsWith("_execution_evidence_page");
const executionFinding = phase.includes("_execution_evidence_finding");
const executionEvidenceDenied = executionEvidence && phase.endsWith("_denied");
const retainedReceiptTool = "sentinel_assigned_execution_evidence";
const inventoryStale = phase === "resume_inventory_coverage_stale";
const inventoryBatch = phase.endsWith("_inventory_graph_batch");
const graphPhase = inventoryBatch || [
  "resume_graph",
  "interrupt_graph_mutation",
  "resume_graph_mutation",
  "interrupt_graph_batch",
  "resume_graph_batch",
].includes(phase);
const findingBatch = phase.endsWith("_finding_batch") ||
  phase.endsWith("_finding_partial");
const recheckBatch = phase.endsWith("_recheck_batch");
const findingTool = executionFollowup
  ? "sentinel_record_finding_recheck"
  : executionFinding || phase.endsWith("_finding") || findingBatch
  ? "sentinel_report_finding"
  : phase.endsWith("_recheck") || recheckBatch
  ? "sentinel_record_finding_recheck"
  : phase.endsWith("_amendment")
  ? "sentinel_update_finding_report"
  : undefined;
const recheckDenied = phase === "resume_recheck_goal_proof_denied";
const proofPhase = phase.endsWith("_goal_proof") || recheckDenied;
const peerFact = phase.endsWith("_peer_goal_proof")
  ? JSON.parse(Deno.readTextFileSync(join(baseDir, "peer-goal-fact")))
  : undefined;
const peerFactPage = peerFact &&
  JSON.stringify({
    _classification: "INTERNAL",
    facts: [peerFact],
    nextOffset: null,
  });
const peerTask = phase.endsWith("_task_goal_proof")
  ? JSON.parse(Deno.readTextFileSync(join(baseDir, "peer-goal-task")))
  : undefined;
const peerRecheck = phase.endsWith("_recheck_goal_proof") || recheckDenied
  ? JSON.parse(Deno.readTextFileSync(join(baseDir, "peer-goal-recheck")))
  : undefined;
const originalFinding = peerRecheck
  ? JSON.parse(Deno.readTextFileSync(join(baseDir, "peer-original-finding")))
  : undefined;
const originalFindingResult = originalFinding &&
  JSON.stringify({ _classification: "INTERNAL", record: originalFinding });
const peerFindingPage = peerRecheck && JSON.stringify({
  _classification: "INTERNAL",
  caseId: peerRecheck.caseId,
  evidenceRevision: peerRecheck.evidenceRevision,
  records: [peerRecheck],
  nextBeforeReceiptId: null,
});
const peerSearch = peerTask
  ? Deno.readTextFileSync(join(baseDir, "peer-goal-search"))
  : undefined;
const peerTrace = peerTask
  ? Deno.readTextFileSync(join(baseDir, "peer-goal-trace"))
  : undefined;
const alteredTrace = tamperedTrace && peerTrace
  ? JSON.stringify({
    ...JSON.parse(peerTrace),
    totalSteps: 1,
    nextOffset: null,
  })
  : undefined;
const peerWorkflow = peerTask
  ? Deno.readTextFileSync(join(baseDir, "peer-goal-workflow"))
  : undefined;
const peerWorkflowPage = peerTask
  ? Deno.readTextFileSync(join(baseDir, "peer-goal-workflow-page"))
  : undefined;
const peerEvidence = peerTask?.[0]?.task ?? peerFact?.id ?? peerRecheck?.id;
const peerTool = peerTask
  ? "sentinel_worker_observation"
  : peerRecheck
  ? "sentinel_worker_findings"
  : "sentinel_graph_facts";
const peerResponse = peerTask
  ? JSON.stringify(peerTask[0])
  : peerFact
  ? JSON.stringify({ _classification: "INTERNAL", ...peerFact })
  : peerRecheck
  ? JSON.stringify({ _classification: "INTERNAL", record: peerRecheck })
  : undefined;
const proposalPhase = phase.endsWith("_goal_proposal");
const discoveryWithdrawn = phase === "resume_discovery_withdrawn";
const discoveryPhase = phase.endsWith("_discovery") || discoveryWithdrawn;
const approvedDiscovery = discoveryPhase
  ? Deno.readTextFileSync(join(baseDir, "approved-discovery"))
  : undefined;
const approvedDiscoveryId = approvedDiscovery
  ? JSON.parse(approvedDiscovery).discovery.id
  : undefined;
const discoveryPages = discoveryPhase && !discoveryWithdrawn
  ? (() => {
    try {
      return JSON.parse(
        Deno.readTextFileSync(join(baseDir, "discovery-pages")),
      ) as { first: string; second: string; after: string };
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    }
  })()
  : undefined;
const approvedDiscoveryListing = discoveryPages?.first ??
  (approvedDiscovery && (() => {
    const { id, claim, sourceCaseId } = JSON.parse(approvedDiscovery).discovery;
    return JSON.stringify({
      discoveries: [{ id, kind: claim.kind, sourceCaseId }],
      truncated: false,
    });
  })());
const assignedPhase = proofPhase || proposalPhase || discoveryPhase ||
  phase === "interrupt_assigned" ||
  phase === "resume_assigned" || graphPhase || findingTool !== undefined;
const firstBatch = phase.endsWith("_first_batch");
const mixedWrite = phase.endsWith("_workflow_batch") || firstBatch;
const mixedPhase = phase.endsWith("_mixed") || phase.endsWith("_multi");
const multiPhase = phase.endsWith("_multi");
const defenseSummary = phase.endsWith("_defense_summary");
const defenseIncidentId = defenseSummary
  ? Deno.readTextFileSync(join(baseDir, "defense-incident-id"))
  : undefined;
const sharedAssetLinks = phase.endsWith("_shared_asset_links");
const pinnedSources = phase.endsWith("_pinned_sources") || sharedAssetLinks;
const pinnedArgs = pinnedSources
  ? JSON.parse(Deno.readTextFileSync(join(baseDir, "pinned-source-args")))
  : undefined;
const pinnedTools = [
  "sentinel_shared_topology_source",
  "sentinel_shared_finding_source",
  "sentinel_provenance_node",
  "sentinel_provenance_search",
  "sentinel_path",
  "sentinel_path",
  "sentinel_path",
  "sentinel_path",
  "sentinel_trace",
  "sentinel_impact",
  "sentinel_report",
  "sentinel_coverage",
];
const priorAssigned = phase.endsWith("_prior_assigned");
const savedWorkflow = phase.endsWith("_saved_workflow");
const prerequisiteTool = priorAssigned
  ? "sentinel_prior_assigned_evidence"
  : savedWorkflow
  ? "sentinel_saved_workflow_receipt"
  : undefined;
const priorEvidence = prerequisiteTool
  ? Deno.readTextFileSync(
    join(
      baseDir,
      priorAssigned ? "prior-assigned-evidence" : "saved-workflow-evidence",
    ),
  )
  : undefined;
const targetTool = "sentinel_assigned_target";
const selectedTool = assignedPhase
  ? "sentinel_assigned_target"
  : "sentinel_live_workflow_status";
const replayDenied = executionEvidenceDenied || discoveryWithdrawn ||
  recheckDenied ||
  ["blocked", "blocked_pre", "revoked", "missing_credential"]
    .includes(phase);
function record(name: string) {
  Deno.writeTextFileSync(join(baseDir, "hook.log"), `${phase}:${name}\n`, {
    append: true,
  });
}

const hookRunner: HookRunner = {
  evaluateHook: (hook, { input, auditInput, session }) => {
    let allowed = input.url === undefined ||
      (input.url === allowedUrl || input.url === metadataUrl) &&
        input.sentinel_case_id === "main";
    const tool = input.tool_name ??
      (input.tool_call as { name?: unknown } | undefined)?.name;
    if (
      executionEvidence &&
      (tool === "github_repos" || tool === "github_actions")
    ) {
      if (hook === "PRE_TOOL_CALL") {
        record("source_pre");
      }
      if (hook === "POST_TOOL_RESPONSE") {
        record("source_post");
      }
    }
    if (
      nativeReceiptNode && hook === "PRE_TOOL_CALL" && input.url === metadataUrl
    ) {
      record("native_metadata_policy");
    }
    const tracked = tool === selectedTool ||
      (mixedPhase || mixedWrite) && tool === targetTool;
    if (hook === "PRE_TOOL_CALL" && tracked) {
      record(
        input.url === metadataUrl
          ? "pre_metadata"
          : input.url === allowedUrl
          ? "pre_outbound"
          : tool === targetTool && mixedPhase
          ? "pre_target"
          : "pre_tool",
      );
      if (phase === "blocked_pre") allowed = false;
    }
    if (
      hook === "POST_TOOL_RESPONSE" &&
      tracked
    ) {
      if (
        typeof input.tool_response !== "string" ||
        !input.tool_response.includes(
          tool === targetTool
            ? '"id":"delivery"'
            : nativeReceiptNode
            ? '"success"'
            : '"failure"',
        ) ||
        Object.hasOwn(auditInput ?? {}, "tool_response") ||
        session.taint !== "INTERNAL"
      ) throw new Error("Invalid post-response policy input");
      if (phase === "blocked" || phase === "blocked_original") allowed = false;
      record(
        tool === targetTool && mixedPhase
          ? "post_target"
          : allowed
          ? "post_allow"
          : "post_deny",
      );
    }
    if (
      hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_publish_workflow_observation"
    ) {
      if (
        typeof input.tool_response !== "string" ||
        !input.tool_response.includes("workflow-observation:")
      ) {
        throw new Error("The fixture did not commit its observation");
      }
      record(
        (phase === "resume_mutation" || phase === "resume_workflow_batch" ||
            phase === "resume_first_batch")
          ? "publication_reauthorized"
          : "mutation_committed",
      );
      if (
        phase === "interrupt_mutation" ||
        phase === "interrupt_workflow_batch" ||
        phase === "interrupt_first_batch"
      ) {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (inventoryBatch && tool === "sentinel_case_inventory") {
      if (hook === "PRE_TOOL_CALL") record("inventory_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        const result = String(input.tool_response);
        const page = JSON.parse(result);
        const view = page.assets?.[0]?.asset
          ? "coverage"
          : page.assets
          ? "assets"
          : "organizations";
        if (
          page.caseId !== "main" || page.evidenceRevision !== 1 ||
          (view === "assets"
            ? page.assets[0]?.id !== "delivery"
            : view === "coverage"
            ? page.assets[0].asset.id !== "delivery" ||
              page.assets[0].findings[0]?.review?.disposition !== "confirmed"
            : page.organizations?.[0]?.id !== "fixture-org")
        ) {
          throw new Error("The pinned case inventory projection changed");
        }
        const file = join(baseDir, "inventory-" + view);
        if (phase.startsWith("interrupt")) {
          Deno.writeTextFileSync(file, result);
        } else if (Deno.readTextFileSync(file) !== result) {
          throw new Error("Inventory recovery changed the original projection");
        }
        record("inventory_post");
      }
    }
    if (
      tool === "sentinel_publish_graph_fact" && hook === "POST_TOOL_RESPONSE" &&
      phase !== "resume_graph"
    ) {
      if (
        typeof input.tool_response !== "string" ||
        !input.tool_response.includes("worker-graph-fact:")
      ) throw new Error("Missing graph fact");
      record(
        (phase === "interrupt_graph_batch" ||
            phase === "interrupt_inventory_graph_batch" ||
            phase === "interrupt_graph_mutation" ||
            phase === "interrupt_finding_partial" ||
            phase === "interrupt_finding_batch")
          ? "graph_committed"
          : "graph_reauthorized",
      );
      if (
        phase === "interrupt_graph_batch" ||
        phase === "interrupt_inventory_graph_batch" ||
        phase === "interrupt_graph_mutation" ||
        phase === "interrupt_finding_partial"
      ) {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (
      recheckBatch && tool === "sentinel_finding_recheck_context" &&
      hook === "POST_TOOL_RESPONSE"
    ) {
      if (
        typeof input.tool_response !== "string" ||
        JSON.parse(input.tool_response).current?.outcome !== "pass"
      ) {
        throw new Error(
          "The recheck context was missing its original finding and current proof",
        );
      }
      record("recheck_context");
    }
    if (findingTool && tool === findingTool && hook === "POST_TOOL_RESPONSE") {
      if (
        typeof input.tool_response !== "string" ||
        !input.tool_response.includes('"id":"worker-')
      ) {
        throw new Error("The finding mutation did not commit");
      }
      record(
        phase.startsWith("interrupt")
          ? "finding_committed"
          : executionFinding
          ? "finding_response_check"
          : "finding_reauthorized",
      );
      if (phase.startsWith("interrupt")) {
        if (executionFinding || executionFollowup) {
          Deno.writeTextFileSync(
            join(baseDir, "original-finding-result"),
            String(input.tool_response),
          );
        }
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (
      hook === "PRE_TOOL_CALL" &&
      (trafficPayload && tool === "sentinel_finding_traffic_links" ||
        directTraffic && tool === "sentinel_traffic_blob")
    ) {
      record("traffic_payload_pre");
    }
    if (
      hook === "POST_TOOL_RESPONSE" &&
      (trafficPayload && tool === "sentinel_finding_traffic_links" ||
        directTraffic && tool === "sentinel_traffic_blob")
    ) {
      const result = String(input.tool_response);
      const page = JSON.parse(result);
      if (
        (directTraffic ? page.text : page.payload?.text) !==
          "retained-payload-tail" ||
        (directTraffic ? page.offsetUnit : page.payload?.offsetUnit) !==
          "bytes" ||
        (directTraffic ? page.nextOffset : page.payload.nextOffset) !== null ||
        (directTraffic
          ? page.evidenceId !== traffic.historicalEvidenceId
          : page.link.id !== traffic.historicalLinkId)
      ) {
        throw new Error("The exact retained payload page changed");
      }
      const proofPath = join(baseDir, "traffic-payload.sha256");
      const hash = createHash("sha256").update(result).digest("hex");
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(proofPath, hash);
      } else if (Deno.readTextFileSync(proofPath) !== hash) {
        throw new Error("Traffic payload changed on replay");
      }
      record("traffic_payload");
    }
    if (
      trafficListing && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_finding_traffic_links"
    ) {
      const result = String(input.tool_response);
      const page = JSON.parse(result);
      if (
        page.links?.length !== 1 || page.links[0].authority?.kind !== "operator"
      ) {
        throw new Error("The saved page was replaced with the current listing");
      }
      const proofPath = join(baseDir, "traffic-listing.sha256");
      const hash = createHash("sha256").update(result).digest("hex");
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(proofPath, hash);
      } else if (Deno.readTextFileSync(proofPath) !== hash) {
        throw new Error("Traffic listing changed on replay");
      }
      record("traffic_listing");
    }
    if (
      trafficSearch && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_traffic_search"
    ) {
      const page = JSON.parse(String(input.tool_response));
      if (
        page.receipts?.length !== 1 || !page.nextCursor ||
        page.receipts[0].observation.origin !== "https://service.example"
      ) {
        throw new Error("Missing exact paginated traffic result");
      }
      const proofPath = join(baseDir, "traffic-page.sha256");
      const hash = createHash("sha256").update(String(input.tool_response))
        .digest("hex");
      if (phase === "interrupt_traffic_search") {
        Deno.writeTextFileSync(proofPath, hash);
      } else if (Deno.readTextFileSync(proofPath) !== hash) {
        throw new Error("The saved traffic search page changed on replay");
      }
      record("traffic_search");
    }
    if (
      trafficBatch && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_traffic_get"
    ) {
      const { receipt } = JSON.parse(String(input.tool_response));
      if (
        receipt?.digest !== traffic.digest ||
        receipt.observation?.origin !== "https://service.example"
      ) {
        throw new Error("The exact traffic proof was missing");
      }
      record("traffic_read");
    }
    if (
      trafficBatch && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_attach_finding_traffic"
    ) {
      const { link } = JSON.parse(String(input.tool_response));
      if (
        link?.trafficDigest !== traffic.digest ||
        link.findingId !== traffic.findingId ||
        (traffic.sourceHintId !== undefined &&
          link.sourceHint?.id !== traffic.sourceHintId)
      ) {
        throw new Error("The exact attachment was missing");
      }
      record("traffic_attachment");
      if (
        phase === "interrupt_traffic_batch" ||
        phase === "interrupt_traffic_search" ||
        phase === "interrupt_traffic_listing" ||
        phase === "interrupt_traffic_payload" ||
        phase === "interrupt_traffic_direct_blob"
      ) {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (defenseSummary && tool === "sentinel_incident_alerts") {
      if (input.case_id !== "main" || typeof input.assignment_id !== "string") {
        throw new Error("Missing incident read policy scope");
      }
      if (hook === "PRE_TOOL_CALL") record("incident_pre");
      if (hook === "POST_TOOL_RESPONSE") record("incident_post");
    }
    if (defenseSummary && tool === "sentinel_defense") {
      if (hook === "PRE_TOOL_CALL") record("defense_pre");
      if (hook === "POST_TOOL_RESPONSE") record("defense_post");
    }
    if (sharedAssetLinks && tool === "sentinel_shared_asset_links") {
      if (hook === "PRE_TOOL_CALL") record("asset_links_pre");
      if (hook === "POST_TOOL_RESPONSE") record("asset_links_post");
    }
    if (
      pinnedSources && typeof tool === "string" && pinnedTools.includes(tool)
    ) {
      const key = tool === pinnedTools[0]
        ? "topology"
        : tool === pinnedTools[1]
        ? "finding"
        : tool === pinnedTools[2]
        ? "provenance"
        : tool === pinnedTools[3]
        ? "provenance_search"
        : tool === "sentinel_trace"
        ? "trace"
        : tool === "sentinel_impact"
        ? "impact"
        : tool === "sentinel_report"
        ? "report"
        : tool === "sentinel_coverage"
        ? "coverage"
        : "path";
      if (hook === "PRE_TOOL_CALL") record(`${key}_pre`);
      if (hook === "POST_TOOL_RESPONSE") record(`${key}_post`);
    }
    if (prerequisiteTool && tool === prerequisiteTool) {
      if (
        savedWorkflow &&
        (hook === "PRE_TOOL_CALL" || hook === "POST_TOOL_RESPONSE") &&
        (input.case_id !== "main" || typeof input.assignment_id !== "string" ||
          typeof input.evidence_revision !== "number" ||
          input.operation_type !== "read")
      ) {
        throw new Error("Workflow receipt policy lost its assignment scope");
      }

      if (hook === "PRE_TOOL_CALL") record("prior_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        if (input.tool_response !== priorEvidence) {
          throw new Error("The exact historical evidence changed");
        }
        record("prior_post");
      }
    }
    if (approvedDiscovery && tool === "sentinel_shared_asset_discoveries") {
      if (hook === "PRE_TOOL_CALL") record("discovery_read_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        if (
          input.tool_response !== approvedDiscovery &&
          input.tool_response !== approvedDiscoveryListing &&
          input.tool_response !== discoveryPages?.second
        ) {
          throw new Error("The approved discovery changed");
        }
        record("discovery_read_post");
      }
    }
    if (
      discoveryPhase && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_submit_asset_discovery"
    ) {
      const result = JSON.parse(String(input.tool_response));
      if (
        !result.id?.startsWith("asset-discovery:") ||
        result.status !== "pending"
      ) {
        throw new Error("The historical discovery result was not pending");
      }
      record("discovery_result");
      if (phase === "interrupt_discovery") {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (
      proposalPhase && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_propose_goal"
    ) {
      const { proposal } = JSON.parse(String(input.tool_response));
      if (
        session.taint !== "INTERNAL" || proposal?.goal.policy !== "operator" ||
        proposal?.goal.criteria?.[0].reference !== "pipeline-record"
      ) {
        throw new Error("The expected proposal receipt was unavailable");
      }
      record("goal_proposal_result");
      if (phase === "interrupt_goal_proposal") {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (peerWorkflow && tool === "sentinel_intermediate_workflow_observation") {
      if (hook === "PRE_TOOL_CALL") record("intermediate_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        if (
          input.tool_response !== peerWorkflow &&
          input.tool_response !== peerWorkflowPage
        ) {
          throw new Error("The published intermediate observation changed");
        }
        record("intermediate_post");
      }
    }
    if (peerTrace && tool === "sentinel_worker_trace_search") {
      if (hook === "PRE_TOOL_CALL") record("trace_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        if (input.tool_response !== (alteredTrace ?? peerTrace)) {
          throw new Error("The original trace page changed");
        }
        record("trace_post");
      }
    }
    if (peerEvidence && tool === peerTool) {
      if (hook === "PRE_TOOL_CALL") record("peer_fact_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        if (
          input.tool_response !== peerResponse &&
          input.tool_response !== peerFactPage &&
          input.tool_response !== peerFindingPage &&
          input.tool_response !== originalFindingResult &&
          input.tool_response !== peerSearch &&
          (!peerTask || input.tool_response !== JSON.stringify(peerTask[1]))
        ) {
          throw new Error(
            "The exact peer receipt did not pass the root response hook",
          );
        }
        if (recheckDenied) allowed = false;
        record(recheckDenied ? "peer_fact_post_denied" : "peer_fact_post");
      }
    }
    if (proofPhase && !peerEvidence && tool === "sentinel_case_hints") {
      if (hook === "PRE_TOOL_CALL") record("case_hints_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        const result = String(input.tool_response);
        const page = JSON.parse(result);
        if (
          page.hints.length !== 1 ||
          page.hints[0].text !== "Review the original latest hint." ||
          page.nextBefore !== page.hints[0].id
        ) throw new Error("The original case hint page changed");
        const path = join(baseDir, "original-case-hints-page");
        if (phase.startsWith("interrupt")) Deno.writeTextFileSync(path, result);
        else if (Deno.readTextFileSync(path) !== result) {
          throw new Error("The original case hint page was not replayed");
        }
        record("case_hints_post");
      }
    }
    if (
      phase.endsWith("_goal_proof") && !peerEvidence &&
      tool === "sentinel_goal_state"
    ) {
      if (hook === "PRE_TOOL_CALL") record("goal_state_pre");
      if (hook === "POST_TOOL_RESPONSE") {
        const result = String(input.tool_response);
        const page = JSON.parse(result);
        if (
          page.status !== "open" || page.criteria.length !== 1 ||
          page.criteria[0].id !== "pipeline-review/operator-proof" ||
          page.criteria[0].verified !== false
        ) throw new Error("The goal state page changed");
        const saved = join(baseDir, "original-goal-state-page");
        if (phase.startsWith("interrupt")) {
          Deno.writeTextFileSync(saved, result);
        } else if (Deno.readTextFileSync(saved) !== result) {
          throw new Error("The original goal state was not recovered");
        }
        record("goal_state_post");
      }
    }
    if (
      proofPhase && hook === "POST_TOOL_RESPONSE" &&
      tool === "sentinel_prove_goal"
    ) {
      const receipt = JSON.parse(String(input.tool_response));
      if (
        receipt.status !== "open" ||
        receipt.proof?.reference !== (peerEvidence ?? "pipeline-record")
      ) {
        throw new Error(
          "The proof receipt did not preserve the original status",
        );
      }
      record("goal_proof_result");
      if (proofPhase && phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
    }
    if (hook === "PRE_OUTPUT") {
      allowed &&= input.target_classification === "INTERNAL";
      record(allowed ? "output_internal" : "output_denied");
    }
    return Promise.resolve({
      allowed,
      action: allowed ? "ALLOW" : "BLOCK",
      ruleId: null,
      duration: 0,
    });
  },
};
const reader = createSentinelLiveWorkflowReader({
  scopes: [{
    case: "main",
    asset: "delivery",
    owner: "owner",
    repo: "pipeline",
    workflow_id: 17,
  }],
  resolveToken: () => {
    record("resolve_credential");
    return Promise.resolve(
      phase === "missing_credential" ? undefined : "fixture-token",
    );
  },
  ssrfChecker: () => Promise.resolve({ ok: true, value: "192.0.2.1" }),
  verifyAccess: (target, options) =>
    verifySentinelGitHubWorkflowAccess(target, {
      ...options,
      request(url, init, _checker, policy) {
        if (
          url !== metadataUrl || init?.method !== "GET" ||
          new Headers(init.headers).get("authorization") !==
            "Bearer fixture-token" ||
          policy?.maxRedirects !== 0 || !policy.isUrlAllowed?.(metadataUrl) ||
          policy.isUrlAllowed?.(allowedUrl)
        ) throw new Error("Invalid workflow permission probe.");
        record("probe_metadata");
        return Promise.resolve({
          ok: true,
          value: phase === "revoked" ||
              (nativeReceiptNode && executionEvidenceDenied)
            ? new Response(null, { status: 403 })
            : Response.json({ id: 17 }),
        });
      },
    }),
  readRuns: () => {
    Deno.writeTextFileSync(join(baseDir, "transport.log"), "read\n", {
      append: true,
    });
    return Promise.resolve([{
      id: phase === "fresh" || renewedControl ? 52 : 51,
      status: "completed",
      conclusion: "failure",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:01:00Z",
    }]);
  },
});
const registry = createProviderRegistry();
function recordRoute(name: string) {
  Deno.writeTextFileSync(
    join(baseDir, "model-route.log"),
    `${phase}:${name}\n`,
    { append: true },
  );
}
registry.register({
  name: "workflow-restart-fixture",
  supportsStreaming: false,
  complete(messages) {
    if (routeMode) recordRoute("original");
    const results = messages.filter(({ role }) => role === "tool");
    if (inventoryStale) {
      if (results.length) {
        throw new Error(
          "An old coverage result reached the replacement revision",
        );
      }
      record("stale_coverage_fresh");
      return Promise.resolve({
        content: '{"summary":"Started with current evidence.","followUps":[]}',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolCalls: [],
      });
    }

    if (
      (executionDiscovery || executionFinding || executionFollowup) &&
      messages.some(({ role, content }) =>
        role === "user" &&
        String(content).startsWith("Write a defensive report")
      )
    ) {
      return Promise.resolve({
        content: '{"summary":"No report change requested.","followUps":[]}',
        usage: { inputTokens: 1, outputTokens: 1 },
        toolCalls: [],
      });
    }
    const monitoredDenial = executionEvidenceDenied || recheckDenied ||
      partialTrace;
    if (monitoredDenial) {
      record(results.length ? "denied_replay_leak" : "fresh_provider");
    } else {
      record("provider");
    }
    if (
      replayDenied || phase === "resume_graph_unproven" ||
      phase === "resume_graph_batch_corrupt" ||
      phase === "resume_finding_partial" ||
      phase === "resume_workflow_unapproved" ||
      phase === "resume_traffic_unavailable" || directUnavailable
    ) {
      throw new Error("Denied receipt reached the provider");
    }
    if (discoveryWithdrawn) {
      throw new Error("Withdrawn discovery reached the provider");
    }
    if (recheckDenied) throw new Error("Denied recheck reached the provider");
    const result = results[0];
    const usage = { inputTokens: 1, outputTokens: 1 };
    if (executionEvidence) {
      const interrupt = phase.startsWith("interrupt");
      const initial = messages.find(({ role }) => role === "user")?.content;
      const assignment = executionFollowup
        ? JSON.parse(String(initial).split("\n").at(-1)!)
        : undefined;
      if (interrupt && !result) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "fixture-only-retained-receipt",
            function: {
              name: retainedReceiptTool,
              arguments: JSON.stringify({
                node: receiptNode,
              }),
            },
          }],
        });
      }
      if (executionFollowup) {
        const finding = JSON.parse(
          Deno.readTextFileSync(join(baseDir, "followup-finding")),
        );
        if (assignment.recheckFindingId !== finding.id) {
          throw new Error(
            "The leased review lost the planner-selected finding",
          );
        }
        if (interrupt && results.length === 1) {
          return Promise.resolve({
            content: "",
            usage,
            toolCalls: [
              {
                name: "sentinel_worker_findings",
                args: {
                  receiptId: assignment.recheckFindingId,
                  revision: finding.evidenceRevision,
                },
              },
              {
                name: "sentinel_record_finding_recheck",
                args: {
                  findingId: assignment.recheckFindingId,
                  evidenceId: receiptNode,
                  requestId: "1171b23f-d70b-42a6-99ee-e9d88f793fde",
                  summary: "Rechecked the exact retained receipt.",
                },
              },
            ].map(({ name, args }, index) => ({
              type: "function",
              id: `fixture-only-followup-${index}`,
              function: { name, arguments: JSON.stringify(args) },
            })),
          });
        }
        if (
          results.length !== 3 ||
          JSON.parse(String(results[1].content)).record?.id !== finding.id ||
          results[2].content !==
            Deno.readTextFileSync(join(baseDir, "original-finding-result"))
        ) {
          throw new Error(
            "The original finding and committed recheck did not recover",
          );
        }
        return Promise.resolve({
          content:
            '{"summary":"Recovered the exact finding and recheck.","followUps":[]}',
          usage,
          toolCalls: [],
        });
      }
      if (executionDiscovery) {
        if (interrupt && results.length === 1) {
          return Promise.resolve({
            content: "",
            usage,
            toolCalls: [{
              type: "function",
              id: "fixture-only-findings-page",
              function: {
                name: "sentinel_worker_findings",
                arguments: '{"limit":1}',
              },
            }],
          });
        }
        const page = String(results[1]?.content);
        if (
          results.length !== 2 || JSON.parse(page).records?.[0]?.summary !==
            "Originally visible in the discovery page."
        ) throw new Error("The original discovery page is unavailable");
        const expected = join(baseDir, "original-execution-finding-page");
        if (interrupt) {
          Deno.writeTextFileSync(expected, page);
          Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
          return new Promise(() => {});
        }
        if (Deno.readTextFileSync(expected) !== page) {
          throw new Error("Discovery page changed after restart");
        }
        return Promise.resolve({
          content:
            '{"summary":"Recovered the original execution finding page.","followUps":[]}',
          toolCalls: [],
          usage,
        });
      }
      if (executionFinding) {
        if (
          interrupt && results.length === 1 &&
          JSON.parse(String(result?.content)).evidence?.payload
              ?.repositoryId === 42
        ) {
          return Promise.resolve({
            content: "",
            usage,
            toolCalls: [{
              type: "function",
              id: "fixture-only-finding-write",
              function: {
                name: "sentinel_report_finding",
                arguments: JSON.stringify({
                  graphFindingId: "receipt-gap",
                  controlId: "receipt-control",
                  evidenceId: receiptNode,
                  requestId: "45e9af60-0290-4063-bb2e-37aeb96234de",
                  title: "Failed receipt control",
                  summary: "Verified the exact retained branch gap.",
                }),
              },
            }],
          });
        }
        if (
          results.length !== 2 ||
          JSON.parse(String(result?.content)).evidence?.payload
              ?.repositoryId !== 42 ||
          results[1].content !==
            Deno.readTextFileSync(join(baseDir, "original-finding-result"))
        ) {
          throw new Error(
            "Receipt or committed finding is missing from recovery",
          );
        }
        return Promise.resolve({
          content:
            '{"summary":"Recovered the receipt-backed finding.","followUps":[]}',
          usage,
          toolCalls: [],
        });
      }
      const saved = String(result?.content);
      if (
        results.length !== 1 ||
        JSON.parse(saved).evidence?.payload?.repositoryId !== 42
      ) {
        throw new Error("Missing the approved execution result");
      }
      const expected = join(baseDir, "original-approved-receipt");
      if (interrupt) {
        Deno.writeTextFileSync(expected, saved);
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      if (Deno.readTextFileSync(expected) !== saved) {
        throw new Error("The approved execution result changed during restart");
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered the exact execution receipt.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (defenseSummary) {
      if (!results.length && phase.startsWith("interrupt")) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [
            {},
            { behavior: "credential_abuse" },
            {
              upstreamCheck: "cloudtrail_logging_stopped",
              offset: 1,
              limit: 1,
            },
            { incidentId: defenseIncidentId, limit: 1 },
            { incidentId: defenseIncidentId, offset: 1, limit: 1 },
          ].map((args, index) => ({
            type: "function" as const,
            id: `defense-${index}`,
            function: {
              name: index < 3 ? "sentinel_defense" : "sentinel_incident_alerts",
              arguments: JSON.stringify(args),
            },
          })),
        });
      }
      const exact = results.map(({ content }) => String(content));
      if (
        exact.length !== 5 ||
        !JSON.parse(exact[0]).behaviors?.some(({ id }: { id: string }) =>
          id === "credential_abuse"
        ) ||
        JSON.parse(exact[1]).id !== "credential_abuse" ||
        JSON.parse(exact[2]).matches?.length !== 1 ||
        JSON.parse(exact[2]).matchCount !== 2 ||
        JSON.parse(exact[3]).incidentId !== defenseIncidentId ||
        JSON.parse(exact[3]).nextOffset !== 1 ||
        JSON.parse(exact[3]).alerts?.length !== 1 ||
        JSON.parse(exact[4]).incidentId !== defenseIncidentId ||
        JSON.parse(exact[4]).offset !== 1 ||
        JSON.parse(exact[4]).alerts?.length !== 1
      ) {
        throw new Error("The saved defensive assessment was unavailable");
      }
      const saved = join(baseDir, "defense-results");
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(saved, JSON.stringify(exact));
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      if (Deno.readTextFileSync(saved) !== JSON.stringify(exact)) {
        throw new Error("The saved defensive assessment changed");
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered the original defense reads.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (sharedAssetLinks) {
      const exact = results.map(({ content }) => String(content));
      if (!exact.length && phase.startsWith("interrupt")) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "shared-links",
            function: {
              name: "sentinel_shared_asset_links",
              arguments: JSON.stringify({
                asset: "delivery",
                includeFindings: true,
                limit: 1,
              }),
            },
          }],
        });
      }
      const page = JSON.parse(exact[0]);
      if (exact.length === 1 && phase.startsWith("interrupt")) {
        const entry = page.findings?.[0];
        if (!entry) throw new Error("The shared finding was not listed");
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "shared-finding",
            function: {
              name: "sentinel_shared_finding_source",
              arguments: JSON.stringify({
                asset: page.asset,
                sourceCase: entry.caseId,
                sourceAsset: entry.assetId,
                finding: entry.finding.id,
                snapshotDigest: entry.snapshotDigest,
              }),
            },
          }],
        });
      }
      if (
        exact.length !== 2 || page.links?.[0]?.caseIds?.[0] !== "reporter" ||
        page.links?.[0]?.from !== "delivery" ||
        page.links?.[0]?.to !== "dependency" ||
        page.links?.[0]?.remapped?.[0]?.from !== "remote-delivery" ||
        page.links?.[0]?.remapped?.[0]?.to !== "remote-dependency" ||
        !/^[a-f0-9]{64}$/.test(page.mappingProof) ||
        "mappingSources" in page ||
        exact.some((value) => value.includes("alias-bridge")) ||
        page.findings?.[0]?.finding?.id !== "remote-finding" ||
        JSON.parse(exact[1]).finding?.id !== "remote-finding" ||
        JSON.parse(exact[1]).reportedAsset?.id !== "remote-delivery"
      ) throw new Error("The saved shared source was unavailable");
      const saved = join(baseDir, "shared-asset-links-results");
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(saved, JSON.stringify(exact));
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      if (Deno.readTextFileSync(saved) !== JSON.stringify(exact)) {
        throw new Error("The shared asset listing changed after restart");
      }
      return Promise.resolve({
        content: '{"summary":"Recovered shared asset links.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (pinnedSources) {
      if (!results.length && phase.startsWith("interrupt")) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: pinnedTools.map((name, index) => ({
            type: "function" as const,
            id: `source-${index}`,
            function: { name, arguments: JSON.stringify(pinnedArgs[index]) },
          })),
        });
      }
      const exact = results.map(({ content }) => String(content));
      const coverageTime = readSentinelAssessment(path)?.result
        ?.controlEvaluationAt;
      if (
        exact.length !== 12 ||
        JSON.parse(exact[10]).findings?.[0]?.label !== "Pinned local finding" ||
        JSON.parse(exact[11]).findings?.[0]?.controlVerification?.status !==
          "pass" ||
        !coverageTime ||
        JSON.parse(exact[11]).findings?.[0]?.controlVerification?.asOf !==
          coverageTime ||
        !JSON.parse(exact[8]).nodes?.some(({ id }: { id: string }) =>
          id === "pipeline-record"
        ) ||
        !JSON.parse(exact[9]).assets?.some(({ id }: { id: string }) =>
          id === "delivery"
        ) ||
        JSON.parse(exact[6]).path?.nodes?.at(-1)?.id !== "delivery" ||
        JSON.parse(exact[7]).paths?.[0]?.nodes?.at(-1)?.id !== "delivery" ||
        JSON.parse(exact[4]).path?.nodes?.at(-1)?.id !== "asset:delivery" ||
        !Array.isArray(JSON.parse(exact[5]).paths) ||
        JSON.parse(exact[3]).nodes?.[0]?.kind !== "observation" ||
        JSON.parse(exact[2]).node?.id !== "evidence:pipeline-record" ||
        JSON.parse(exact[0]).archivedSource?.caseId !== "reporter" ||
        JSON.parse(exact[1]).finding?.id !== "remote-finding"
      ) {
        throw new Error("The exact pinned source was unavailable");
      }
      const expectedPath = join(baseDir, "pinned-source-results");
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(expectedPath, JSON.stringify(exact));
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      if (Deno.readTextFileSync(expectedPath) !== JSON.stringify(exact)) {
        throw new Error("The pinned source changed after restart");
      }
      return Promise.resolve({
        content: '{"summary":"Recovered exact pinned sources.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (prerequisiteTool) {
      if (!results.length && phase.startsWith("interrupt")) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "prior-evidence",
            function: {
              name: prerequisiteTool,
              arguments: "{}",
            },
          }],
        });
      }
      if (results.length !== 1 || result.content !== priorEvidence) {
        throw new Error("Missing exact historical evidence");
      }
      if (phase.startsWith("interrupt")) {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered the exact historical evidence.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (
      trafficBatch &&
      messages.some(({ role, content }) =>
        role === "user" &&
        String(content).startsWith("Write a defensive report")
      )
    ) {
      return Promise.resolve({
        content: '{"summary":"No report change requested.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (trafficBatch) {
      const scopedHint = traffic.sourceHintId !== undefined;
      if (
        scopedHint && phase.startsWith("interrupt_traffic_") && !results.length
      ) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "assigned-traffic-hint",
            function: {
              name: "sentinel_case_hints",
              arguments: JSON.stringify({ assignedTraffic: true, limit: 1 }),
            },
          }],
        });
      }
      if (
        scopedHint &&
        JSON.parse(String(results[0]?.content)).hints[0]?.id !==
          traffic.sourceHintId
      ) {
        throw new Error(
          "The current assignment's approved traffic hint did not survive",
        );
      }
      if (
        phase.startsWith("interrupt_traffic_") &&
        results.length === Number(scopedHint)
      ) {
        const revision = readSentinelAssessment(path)?.revision;
        const { evidenceId, digest, findingId } = traffic;
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [
            ...(directTraffic
              ? [{
                type: "function",
                id: "direct-traffic",
                function: {
                  name: "sentinel_traffic_blob",
                  arguments: JSON.stringify({
                    revision,
                    evidenceId: traffic.historicalEvidenceId,
                    digest: traffic.historicalDigest,
                    payloadPart: "response",
                    offset: 512,
                    byteLength: 32,
                  }),
                },
              }]
              : []),
            ...(trafficListing || trafficPayload
              ? [{
                type: "function",
                id: "traffic-links",
                function: {
                  name: "sentinel_finding_traffic_links",
                  arguments: JSON.stringify({
                    revision,
                    findingId,
                    ...(trafficPayload && {
                      trafficLinkId: traffic.historicalLinkId,
                      payloadPart: "response",
                      payloadOffset: 512,
                      byteLength: 32,
                    }),
                  }),
                },
              }]
              : []),

            ...(trafficSearch
              ? [{
                type: "function",
                id: "traffic-search",
                function: {
                  name: "sentinel_traffic_search",
                  arguments: JSON.stringify({
                    revision,
                    origin: "https://service.example",
                    status: 403,
                    limit: 1,
                  }),
                },
              }]
              : []),

            {
              type: "function",
              id: "traffic-read",
              function: {
                name: "sentinel_traffic_get",
                arguments: JSON.stringify({ revision, evidenceId, digest }),
              },
            },
            {
              type: "function",
              id: "traffic-attach",
              function: {
                name: "sentinel_attach_finding_traffic",
                arguments: JSON.stringify({
                  revision,
                  evidenceId,
                  digest,
                  findingId,
                  reportVersion: 1,
                  ...(traffic.sourceHintId !== undefined &&
                    { sourceHintId: traffic.sourceHintId }),
                  requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
                }),
              },
            },
          ],
        });
      }
      if (
        results.length !==
          (trafficSearch || trafficListing || trafficPayload || directTraffic
              ? 3
              : 2) + Number(scopedHint) ||
        (directTraffic &&
          JSON.parse(String(results[0].content)).text !==
            "retained-payload-tail") ||
        (trafficPayload &&
          JSON.parse(String(results[0].content)).payload?.text !==
            "retained-payload-tail") ||
        (trafficSearch && !JSON.parse(String(results[0].content)).nextCursor) ||
        !String(results.at(-2)?.content).includes(traffic.digest) ||
        !String(results.at(-1)?.content).includes("finding-traffic-link:") ||
        (traffic.sourceHintId !== undefined &&
          JSON.parse(String(results.at(-1)?.content)).link?.sourceHint?.id !==
            traffic.sourceHintId)
      ) throw new Error("Traffic results did not survive");
      return Promise.resolve({
        content:
          '{"summary":"Recovered the traffic and attachment.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (mixedWrite) {
      if (
        phase === "interrupt_workflow_batch" ||
        phase === "interrupt_first_batch"
      ) {
        const names = !firstBatch && !results.length
          ? [targetTool]
          : [selectedTool, "sentinel_publish_workflow_observation"];
        if (results.length > (firstBatch ? 0 : 1)) {
          throw new Error("Publication did not interrupt");
        }
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: names.map((name) => ({
            type: "function",
            id: name,
            function: { name, arguments: "{}" },
          })),
        });
      }
      const read = firstBatch ? 0 : 1;
      if (
        results.length !== read + 2 ||
        (!firstBatch &&
          !String(results[0].content).includes('"id":"delivery"')) ||
        !String(results[read].content).includes('"id":51') ||
        !String(results[read + 1].content).includes(
          '"id":"workflow-observation:',
        )
      ) {
        throw new Error("The mixed checkpoint lost an exact result");
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered a live read and publication from one batch.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (mixedPhase) {
      const complete = (names: string[]) =>
        Promise.resolve({
          content: "fixture-only-mixed-draft",
          usage,
          toolCalls: names.map((name) => ({
            type: "function",
            id: `fixture-only-${name}`,
            function: { name, arguments: "{}" },
          })),
        });
      if (phase.startsWith("interrupt")) {
        if (!results.length) {
          return complete(
            multiPhase ? [targetTool] : [targetTool, selectedTool],
          );
        }
        if (multiPhase && results.length === 1) return complete([selectedTool]);
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      if (
        results.length !== 2 ||
        !String(results[0].content).includes('"id":"delivery"') ||
        !String(results[1].content).includes('"id":51') ||
        JSON.stringify(messages).includes("fixture-only-")
      ) throw new Error("The checkpoint lost or changed a mixed result");
      return Promise.resolve({
        content: '{"summary":"Resumed both approved reads.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (!result) {
      if (
        phase === "resume" || phase === "resume_assigned" ||
        phase === "resume_graph" || phase === "resume_graph_mutation" ||
        phase === "resume_graph_batch" ||
        phase === "resume_inventory_graph_batch" ||
        phase === "resume_discovery" ||
        phase === "resume_goal_proposal" ||
        (proofPhase && phase.startsWith("resume"))
      ) {
        throw new Error("Resume lost the saved tool result");
      }
      const targetCall = {
        type: "function",
        id: "fixture-only-provider-id",
        function: { name: selectedTool, arguments: "{}" },
      };
      const graphCall = {
        type: "function",
        id: "graph-batch-publication",
        function: {
          name: "sentinel_publish_graph_fact",
          arguments: JSON.stringify({
            from: "pipeline-record",
            to: "delivery",
            relation: "observed_on",
            requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
          }),
        },
      };
      return Promise.resolve({
        content: "Synthetic checkpoint draft: fixture-only-draft",
        reasoning: "Synthetic checkpoint reasoning: fixture-only-reasoning",
        usage,
        toolCalls: proofPhase && phase.startsWith("interrupt")
          ? [
            ...(peerWorkflowPage
              ? [{
                type: "function",
                id: "peer-intermediate-page",
                function: {
                  name: "sentinel_intermediate_workflow_observation",
                  arguments: JSON.stringify({ offset: 0, limit: 1 }),
                },
              }]
              : []),
            ...(peerWorkflow
              ? [{
                type: "function",
                id: "peer-intermediate",
                function: {
                  name: "sentinel_intermediate_workflow_observation",
                  arguments: JSON.stringify({
                    id: JSON.parse(peerWorkflow).id,
                  }),
                },
              }]
              : []),
            ...(peerTrace
              ? [{
                type: "function",
                id: "peer-trace",
                function: {
                  name: "sentinel_worker_trace_search",
                  arguments: JSON.stringify({
                    query: "assigned_target",
                    limit: 1,
                  }),
                },
              }]
              : []),
            ...(peerSearch
              ? [{
                type: "function",
                id: "peer-search",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify({
                    query: "retained peer",
                    offset: 0,
                  }),
                },
              }]
              : []),
            ...(peerFactPage
              ? [{
                type: "function",
                id: "peer-fact-page",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify({ offset: 1 }),
                },
              }]
              : []),
            ...(peerFindingPage
              ? [{
                type: "function",
                id: "peer-findings-page",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify({
                    revision: peerRecheck.evidenceRevision,
                    limit: 1,
                  }),
                },
              }]
              : []),
            ...(originalFinding
              ? [{
                type: "function",
                id: "original-finding",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify({
                    receiptId: originalFinding.id,
                    revision: originalFinding.evidenceRevision,
                  }),
                },
              }]
              : []),
            ...(!peerEvidence
              ? [{
                type: "function",
                id: "case-hints",
                function: {
                  name: "sentinel_case_hints",
                  arguments: JSON.stringify({ limit: 1 }),
                },
              }]
              : []),
            ...(!peerEvidence
              ? [{
                type: "function",
                id: "goal-state",
                function: {
                  name: "sentinel_goal_state",
                  arguments: JSON.stringify({ offset: 1, limit: 1 }),
                },
              }]
              : []),
            peerEvidence
              ? {
                type: "function",
                id: "peer-fact",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify(
                    peerTask ? { task: peerEvidence } : peerRecheck
                      ? {
                        receiptId: peerEvidence,
                        revision: peerRecheck.evidenceRevision,
                      }
                      : { id: peerEvidence },
                  ),
                },
              }
              : targetCall,
            ...(peerTask
              ? [{
                type: "function",
                id: "peer-task-page-two",
                function: {
                  name: peerTool,
                  arguments: JSON.stringify({
                    task: peerEvidence,
                    offset: peerTask[1].offset,
                    revision: peerTask[1].revision,
                  }),
                },
              }]
              : []),
            {
              type: "function",
              id: "goal-proof",
              function: {
                name: "sentinel_prove_goal",
                arguments: JSON.stringify({
                  goalId: "pipeline-review",
                  criterionId: "worker-proof",
                  evidenceId: peerEvidence ?? "pipeline-record",
                  ...(peerEvidence &&
                    {
                      source: peerTask
                        ? "adaptive_task"
                        : peerRecheck
                        ? "finding_recheck"
                        : "graph_fact",
                    }),
                  requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
                }),
              },
            },
          ]
          : phase === "interrupt_goal_proposal"
          ? [targetCall, {
            type: "function",
            id: "goal-proposal",
            function: {
              name: "sentinel_propose_goal",
              arguments: JSON.stringify({
                goalId: "pipeline-review",
                title: "  Review the delivery pipeline  ",
                criterion: "Verify the retained pipeline record",
                evidenceId: "pipeline-record",
                requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
              }),
            },
          }]
          : phase === "interrupt_discovery"
          ? [
            targetCall,
            {
              type: "function",
              id: "discovery-list",
              function: {
                name: "sentinel_shared_asset_discoveries",
                arguments: "{}",
              },
            },
            {
              type: "function",
              id: "discovery-read",
              function: {
                name: "sentinel_shared_asset_discoveries",
                arguments: JSON.stringify({ id: approvedDiscoveryId }),
              },
            },
            ...(discoveryPages
              ? [{
                type: "function",
                id: "discovery-next",
                function: {
                  name: "sentinel_shared_asset_discoveries",
                  arguments: JSON.stringify({ after: discoveryPages.after }),
                },
              }]
              : []),
            {
              type: "function",
              id: "discovery-submit",
              function: {
                name: "sentinel_submit_asset_discovery",
                arguments: JSON.stringify({
                  kind: "asset",
                  evidenceId: "pipeline-record",
                  requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
                }),
              },
            },
          ]
          : phase === "interrupt_inventory_graph_batch"
          ? [
            targetCall,
            ...["assets", "organizations", "coverage"].map((view) => ({
              type: "function",
              id: "inventory-" + view,
              function: {
                name: "sentinel_case_inventory",
                arguments: JSON.stringify({
                  view,
                  ...(view === "assets"
                    ? { assetIds: ["delivery"] }
                    : { assetId: "delivery" }),
                  limit: 1,
                }),
              },
            })),
            graphCall,
          ]
          : phase === "interrupt_graph_batch"
          ? [targetCall, graphCall]
          : [targetCall],
      });
    }
    if (phase === "resume_unproven") {
      throw new Error("An uncertain mutation was re-claimed");
    }
    if (phase === "resume_mutation") {
      if (
        results.length !== 2 ||
        !String(results[0].content).includes('"id":51') ||
        !String(results[1].content).includes('"id":"workflow-observation:')
      ) {
        throw new Error(
          "The committed publication did not reach the resumed model",
        );
      }
      return Promise.resolve({
        content:
          '{"summary":"Resumed the committed publication.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (phase === "interrupt_mutation") {
      return Promise.resolve({
        content: "",
        usage,
        toolCalls: [{
          type: "function",
          id: "mutation-call",
          function: {
            name: "sentinel_publish_workflow_observation",
            arguments: "{}",
          },
        }],
      });
    }
    const serialized = String(result.content);
    if (
      phase === "resume" && JSON.stringify(messages).includes("fixture-only-")
    ) {
      throw new Error("Unapproved assistant fields survived worker restart");
    }
    if (findingTool) {
      if (results.length === 1 && phase.startsWith("interrupt")) {
        const original = readSentinelWorkerFindingHistory(path).find((
          { kind },
        ) => kind === "finding");
        const args = findingTool === "sentinel_report_finding"
          ? {
            graphFindingId: "review-gap",
            controlId: "check-control",
            evidenceId: "check",
            title: "Verified control gap",
          }
          : findingTool === "sentinel_record_finding_recheck"
          ? { findingId: original?.id, evidenceId: "check" }
          : {
            findingId: original?.id,
            expectedVersion: 1,
            title: "Updated report",
          };
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [
            ...(recheckBatch
              ? [{
                type: "function",
                id: "finding-context",
                function: {
                  name: "sentinel_finding_recheck_context",
                  arguments: JSON.stringify({ findingId: original?.id }),
                },
              }]
              : []),
            ...(findingBatch
              ? [{
                type: "function",
                id: "batch-graph",
                function: {
                  name: "sentinel_publish_graph_fact",
                  arguments: JSON.stringify({
                    from: "check",
                    to: "delivery",
                    relation: "observed_on",
                    requestId: "cba7ef0f-5479-4f75-93c9-1f144e97eee9",
                  }),
                },
              }]
              : []),
            {
              type: "function",
              id: "finding-write",
              function: {
                name: findingTool,
                arguments: JSON.stringify({
                  ...args,
                  summary: "Verified worker report",
                  requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
                }),
              },
            },
          ],
        });
      }
      if (
        results.length !== (findingBatch || recheckBatch ? 3 : 2) ||
        !String(results.at(-1)?.content).includes('"id":"worker-') ||
        (recheckBatch &&
          JSON.parse(String(results[1].content)).current?.outcome !== "pass") ||
        (findingBatch &&
          !String(results[1].content).includes("worker-graph-fact:"))
      ) {
        throw new Error("Committed finding receipt missing");
      }
      return Promise.resolve({
        content:
          '{"summary":"Resumed the committed finding write.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (proofPhase) {
      const receipt = JSON.parse(String(results.at(-1)?.content));
      if (
        results.length !==
          (peerTask ? 7 : peerRecheck ? 4 : peerFact ? 3 : 4) ||
        receipt.status !== "open" ||
        (peerTask &&
          (results[0].content !== peerWorkflowPage ||
            results[1].content !== peerWorkflow ||
            results[2].content !== peerTrace ||
            results[3].content !== peerSearch ||
            results[5].content !== JSON.stringify(peerTask[1]))) ||
        (peerFactPage && results[0].content !== peerFactPage) ||
        (peerFindingPage &&
          (results[0].content !== peerFindingPage ||
            results[1].content !== originalFindingResult)) ||
        (!peerEvidence &&
          (results[0].content !==
              Deno.readTextFileSync(
                join(baseDir, "original-case-hints-page"),
              ) ||
            results[1].content !==
              Deno.readTextFileSync(
                join(baseDir, "original-goal-state-page"),
              ))) ||
        receipt.criterionId !== "pipeline-review/worker-proof" ||
        (peerEvidence &&
          results[peerTask ? 4 : peerRecheck ? 2 : peerFact ? 1 : 0].content !==
            peerResponse)
      ) {
        throw new Error("The original proof receipt was not recovered");
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered the worker goal proof.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (proposalPhase) {
      const { proposal } = JSON.parse(String(results[1]?.content));
      if (
        results.length !== 2 || !proposal?.id?.startsWith("goal-proposal:") ||
        proposal.goal.title !== "Review the delivery pipeline"
      ) throw new Error("The saved goal proposal is missing");
      return Promise.resolve({
        content:
          '{"summary":"Recovered the worker goal proposal.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (discoveryPhase) {
      const receipt = JSON.parse(String(results.at(-1)?.content));
      if (
        results.length !== (discoveryPages ? 5 : 4) ||
        (discoveryPages && results[3].content !== discoveryPages.second) ||
        results[1].content !== approvedDiscoveryListing ||
        results[2].content !== approvedDiscovery ||
        receipt.status !== "pending" ||
        receipt.claim?.evidenceId !== "pipeline-record"
      ) {
        throw new Error("The saved discovery receipt is missing");
      }
      return Promise.resolve({
        content:
          '{"summary":"Recovered the asset discovery submission.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (graphPhase) {
      if (!serialized.includes('"relation":"observed_on"')) {
        throw new Error("The saved graph edge is missing");
      }
      if (results.length === 1) {
        if (
          phase === "resume_graph_mutation" || phase === "resume_graph_batch"
        ) {
          throw new Error("Graph publication receipt missing");
        }
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "publish-restored-graph",
            function: {
              name: "sentinel_publish_graph_fact",
              arguments: JSON.stringify({
                from: "pipeline-record",
                to: "delivery",
                relation: "observed_on",
                requestId: "15673bf0-5479-4f75-93c9-1f144e97eee9",
              }),
            },
          }],
        });
      }
      if (
        inventoryBatch && (results.length !== 5 ||
          results[1].content !==
            Deno.readTextFileSync(join(baseDir, "inventory-assets")) ||
          results[2].content !==
            Deno.readTextFileSync(join(baseDir, "inventory-organizations")) ||
          results[3].content !==
            Deno.readTextFileSync(join(baseDir, "inventory-coverage")))
      ) throw new Error("Missing the exact reopened inventory pages");
      const fact = JSON.parse(String(results.at(-1)?.content));
      if (
        !fact.id?.startsWith("worker-graph-fact:") || fact.sourceStepIndex !== 0
      ) {
        throw new Error(
          "The restored evidence did not admit an exact publication",
        );
      }
      return Promise.resolve({
        content:
          '{"summary":"Published from the restored target evidence.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (assignedPhase) {
      if (!serialized.includes('"id":"delivery"')) {
        throw new Error("Missing assigned target result");
      }
      if (phase === "interrupt_assigned") {
        Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
        return new Promise(() => {});
      }
      return Promise.resolve({
        content:
          '{"summary":"Resumed with the saved assignment target.","followUps":[]}',
        toolCalls: [],
        usage,
      });
    }
    if (phase === "blocked_original") {
      if (serialized !== "Tool response withheld by policy.") {
        throw new Error("The denied original tool output was forwarded");
      }
      return Promise.resolve({
        content:
          '{"summary":"The workflow response was withheld.","followUps":[]}',
        usage,
        toolCalls: [],
      });
    }
    if (
      !serialized.includes('"failure"') ||
      (renewedControl && results.length !== 1) ||
      ((phase === "fresh" || renewedControl) &&
        !serialized.includes('"id":52')) ||
      messages.filter(({ role, content }) =>
          role === "user" &&
          typeof content === "string" &&
          content.includes("Review this assigned defensive Sentinel task")
        ).length !== 1
    ) throw new Error("Resume changed the saved model conversation");
    if (phase === "interrupt" || phase === "interrupt_control_renewal") {
      Deno.writeTextFileSync(join(baseDir, "checkpoint-ready"), "ready");
      return new Promise(() => {});
    }
    return Promise.resolve({
      content:
        '{"summary":"Resumed using the exact saved failed run.","followUps":[]}',
      usage,
      toolCalls: [],
    });
  },
});
registry.setDefault("workflow-restart-fixture");
if (routeMode) {
  const original = registry.get("workflow-restart-fixture")!;
  registry.register({
    ...original,
    name: "alternate",
    complete(messages, tools, options) {
      recordRoute("alternate");
      return original.complete(messages, tools, options);
    },
  });
}
const workerModels = routeMode
  ? enableLiveProviderRoutes(registry, baseDir, {
    INTERNAL: routeMode === "revoked"
      ? ["alternate"]
      : ["workflow-restart-fixture", "alternate"],
  })
  : registry;

const followupPlannerRegistry = createProviderRegistry();
if (executionFollowup) {
  followupPlannerRegistry.register({
    name: "exact-followup-planner",
    supportsStreaming: false,
    complete(messages) {
      const result = messages.find(({ role }) => role === "tool");
      const node = receiptNode;
      const usage = { inputTokens: 1, outputTokens: 1 };
      if (!result) {
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "fixture-only-planner-receipt",
            function: {
              name: "sentinel_case_execution_evidence",
              arguments: JSON.stringify({ node }),
            },
          }],
        });
      }
      const findingId = JSON.parse(String(result.content)).recheckFindingIds
        ?.[0];
      if (typeof findingId !== "string") {
        throw new Error("The exact receipt did not yield a recheck candidate");
      }
      return Promise.resolve({
        content: JSON.stringify([{
          kind: "review_evidence",
          nodeId: node,
          recheckFindingId: findingId,
        }]),
        usage,
        toolCalls: [],
      });
    },
  });
  followupPlannerRegistry.setDefault("exact-followup-planner");
}

const createWorker: Parameters<typeof createSentinelModelPlanner>[1] = (
  state,
  taskId,
  token,
  role,
) => {
  if (
    role === "planner" && executionFollowup && phase.startsWith("interrupt")
  ) {
    return createSentinelSubagent({
      snapshotPath: path,
      sharedInventoryBaseDir: baseDir,
      assessmentRevision: state.revision,
      plannerExecutionEvidenceRunId: state.plan.runId,
      providerRegistry: followupPlannerRegistry,
      hookRunner,
      allowModelAccess: true,
      authorizeExecutionTracePayload: (payload) =>
        Promise.resolve(payload.repositoryId === 42),
    });
  }
  if (!taskId || !token) {
    return {
      execute(_message, send) {
        send({
          type: "response",
          taint: "INTERNAL",
          text: prerequisiteTool || pinnedSources || controlRenewal ||
              executionFinding || executionDiscovery || executionFollowup
            ? "[]"
            : JSON.stringify([{
              kind: "impact",
              nodeId: traffic?.assetId ?? "delivery",
            }]),
        });
        return Promise.resolve();
      },
      clear() {},
    };
  }
  const withStore = <T>(
    operation: (store: ReturnType<typeof openSentinelAdaptiveStore>) => T,
  ) => {
    const store = openSentinelAdaptiveStore(database);
    try {
      return operation(store);
    } finally {
      store.close();
    }
  };
  const worker = createSentinelSubagent({
    ...((pinnedSources || executionEvidence) &&
      { sharedInventoryBaseDir: baseDir }),
    readRetainedWorkflow: nativeReceiptNode || savedWorkflow || peerWorkflow
      ? reader
      : undefined,
    authorizeExecutionTracePayload: executionEvidence
      ? (payload) => {
        record("source_authorization");
        return Promise.resolve(
          !executionEvidenceDenied && payload.repositoryId === 42,
        );
      }
      : undefined,
    snapshotPath: path,
    assessmentRevision: state.revision,
    assignedTaskId: taskId,
    assignedTaskLeaseToken: token,
    providerRegistry: workerModels,
    hookRunner,
    allowModelAccess: true,
    readSharedAssetDiscoveries: discoveryPhase
      ? ({ task, evidenceRevision, id, signal, after }) =>
        readSentinelSharedAssetDiscoveries(
          path,
          { taskId: task.id, token, evidenceRevision },
          id,
          signal,
          after,
        )
      : undefined,
    submitAssetDiscovery: discoveryPhase
      ? ({ claim, requestId, evidenceRevision, task, signal }) =>
        Promise.resolve(
          signal.aborted ? undefined : submitSentinelAssetDiscovery(
            path,
            {
              taskId: task.id,
              token,
              evidenceRevision,
            },
            claim,
            requestId,
          ),
        )
      : undefined,
    readLiveWorkflowStatus: (
      { task, evidenceRevision, signal, authorize, resumeOnly },
    ) =>
      reader({
        caseId: "main",
        assetId: task.nodeId!,
        evidenceRevision,
        signal,
        authorize,
        resumeOnly,
        isCurrent: () =>
          !!readAssignedSentinelModelReview(
            path,
            evidenceRevision,
            taskId,
            token,
          ),
        loadSaved: () =>
          withStore((store) =>
            store.readLeasedGitHubWorkflowResult(
              task.revision,
              task.id,
              token,
              evidenceRevision,
            )
          ),
        saveResult: (receipt) =>
          withStore((store) =>
            store.recordLeasedGitHubWorkflowResult(
              task.revision,
              task.id,
              token,
              evidenceRevision,
              receipt,
            )
          ),
      }),
  });
  if (!alteredTrace) return worker;
  return {
    ...worker,
    execute(message, send, signal, trace, digests, options) {
      if (!options?.resume) {
        return worker.execute(message, send, signal, trace, digests, options);
      }
      const history = options.resume.history.map((entry) => {
        if (entry.role !== "tool" || entry.content !== peerTrace) return entry;
        record("altered_checkpoint");
        return { ...entry, content: alteredTrace };
      });
      return worker.execute(message, send, signal, trace, digests, {
        ...options,
        resume: { ...options.resume, history },
      });
    },
  };
};
const planner = createSentinelModelPlanner(path, createWorker);
const state = readSentinelAssessment(path)!;
try {
  for (let attempts = 0; attempts < 120; attempts++) {
    advanceAdaptiveSentinel(path, state);
    planner.advance(state);
    const adaptive = readAdaptiveSentinel(path, state);
    if (
      partialTrace && !planner.hasInFlightWork() &&
      Deno.readTextFileSync(join(baseDir, "hook.log")).includes(
        `${phase}:trace_post`,
      )
    ) Deno.exit(0);
    if (
      routeMode === "revoked" &&
      adaptive?.modelReviewStates.some(({ status }) =>
        status === "exhausted"
      ) &&
      !adaptive.modelReviews.length
    ) Deno.exit(0);
    if (
      (phase === "resume_execution_evidence_followup" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the exact finding and recheck." &&
          steps.length === 3 && steps[1].tool === "sentinel_worker_findings" &&
          steps[2].tool === "sentinel_record_finding_recheck"
        )) ||
      (phase === "resume_execution_evidence_page" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the original execution finding page." &&
          steps.length === 2 && steps[1].tool === "sentinel_worker_findings"
        )) ||
      (phase === "resume_execution_evidence_finding" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the receipt-backed finding." &&
          steps.length === 2 && steps[0].tool === retainedReceiptTool &&
          steps[1].tool === "sentinel_report_finding"
        )) ||
      (phase === "resume_execution_evidence" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the exact execution receipt." &&
          steps.length === 1 && steps[0].tool === retainedReceiptTool &&
          steps[0].goalReceiptRead?.args.node ===
            receiptNode
        )) ||
      (phase === "resume_defense_summary" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the original defense reads." &&
          steps.length === 5 &&
          steps[3].goalReceiptRead?.args.incidentId === defenseIncidentId &&
          steps[4].goalReceiptRead?.args.offset === 1 &&
          steps[0].goalReceiptRead !== undefined &&
          steps[1].goalReceiptRead?.args.behavior === "credential_abuse" &&
          steps[2].goalReceiptRead?.args.upstreamCheck ===
            "cloudtrail_logging_stopped"
        )) ||
      (phase === "resume_shared_asset_links" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered shared asset links." && steps.length === 2 &&
          steps[0].goalReceiptRead?.args.includeFindings === true &&
          /^[a-f0-9]{64}$/.test(steps[0].aliasMapping?.proof ?? "") &&
          steps[0].aliasMapping?.sources.some(({ caseId }) =>
            caseId === "reporter"
          ) &&
          steps[0].sourceSnapshots?.[0]?.caseId === "reporter" &&
          steps[1].peerFinding?.sourceFindingId === "remote-finding"
        )) ||
      (phase === "resume_pinned_sources" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered exact pinned sources." &&
          steps.length === 12 &&
          steps[10].goalReceiptRead?.args.limit === 1 &&
          steps[11].goalReceiptRead?.args.limit === 1 &&
          steps[8].goalReceiptRead?.args.node === "delivery" &&
          steps[9].goalReceiptRead?.args.node === "dependency" &&
          steps[6].goalReceiptRead?.args.relation === "observed_on" &&
          steps[7].goalReceiptRead?.args.graph === "inventory" &&
          steps[4].goalReceiptRead?.args.relation === "observed_on" &&
          steps[5].goalReceiptRead?.args.limit === 2 &&
          steps[3].goalReceiptRead?.args.kind === "observation" &&
          steps[2].goalReceiptRead?.args.node === "evidence:pipeline-record" &&
          steps[0].tool === pinnedTools[0] &&
          steps[0].sourceSnapshots?.length === 2 &&
          steps[1].tool === pinnedTools[1] &&
          steps[1].peerFinding?.sourceFindingId === "remote-finding"
        )) ||
      (phase === "resume_saved_workflow" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the exact historical evidence." &&
          steps.length === 1 &&
          steps[0].tool === prerequisiteTool &&
          steps[0].goalReceiptRead !== undefined
        )) ||
      (phase === "resume_prior_assigned" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the exact historical evidence." &&
          steps.length === 1 &&
          steps[0].tool === "sentinel_prior_assigned_evidence" &&
          steps[0].target === "pipeline-record" &&
          steps[0].goalReceiptRead !== undefined
        )) ||
      (proofPhase && phase.startsWith("resume") &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the worker goal proof." &&
          steps.length ===
            (peerTask ? 7 : peerRecheck ? 4 : peerFact ? 3 : 4) &&
          (peerEvidence ||
            (steps[0].tool === "sentinel_case_hints" &&
              steps[0].goalReceiptRead?.args.limit === 1 &&
              steps[1].tool === "sentinel_goal_state" &&
              steps[1].goalReceiptRead?.args.offset === 1)) &&
          (!peerFact || steps[0].goalReceiptRead?.args.offset === 1) &&
          (!peerRecheck || (steps[0].goalReceiptRead?.args.limit === 1 &&
            steps[1].goalReceiptRead?.args.receiptId === originalFinding.id)) &&
          steps.at(-1)?.tool === "sentinel_prove_goal" &&
          steps.at(-1)?.target === (peerEvidence ?? "pipeline-record") &&
          (!peerTask ||
            (steps[1].intermediateWorkflowObservation?.sourceTaskId ===
                JSON.parse(peerWorkflow!).taskId &&
              steps[1].intermediateWorkflowObservation?.sourceStepIndex === 2 &&
              steps[2].goalReceiptRead?.args.query === "assigned_target" &&
              steps[3].goalReceiptRead?.args.query === "retained peer" &&
              steps[5].goalReceiptRead?.args.offset === 1000)) &&
          (!peerEvidence ||
            (steps[peerTask ? 4 : peerRecheck ? 2 : peerFact ? 1 : 0]
                .goalReceiptRead?.args.id ??
                steps[peerTask ? 4 : peerRecheck ? 2 : peerFact ? 1 : 0]
                  .goalReceiptRead?.args
                  .task ??
                steps[peerTask ? 4 : peerRecheck ? 2 : peerFact ? 1 : 0]
                  .goalReceiptRead?.args
                  .receiptId) ===
              peerEvidence)
        )) ||
      (phase === "resume_goal_proposal" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the worker goal proposal." &&
          steps.length === 2 &&
          steps[1].tool === "sentinel_propose_goal" &&
          steps[1].target?.startsWith("goal-proposal:")
        )) ||
      (phase === "resume_discovery" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the asset discovery submission." &&
          steps.length === (discoveryPages ? 5 : 4) &&
          steps[0].assignedTarget?.targetId === "delivery" &&
          steps[1].tool === "sentinel_shared_asset_discoveries" &&
          steps[1].goalReceiptRead !== undefined &&
          steps[2].sharedAssetDiscovery?.id === approvedDiscoveryId &&
          (!discoveryPages ||
            steps[3].goalReceiptRead?.args.after === discoveryPages.after) &&
          steps.at(-1)?.tool === "sentinel_submit_asset_discovery" &&
          steps.at(-1)?.target?.startsWith("asset-discovery:")
        )) ||
      ((phase === "resume_traffic_batch" ||
        phase === "resume_traffic_search" ||
        phase === "resume_traffic_listing" ||
        phase === "resume_traffic_payload" ||
        phase === "resume_traffic_direct_blob") &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Recovered the traffic and attachment." &&
          steps.length ===
            (trafficSearch || trafficListing || trafficPayload || directTraffic
                ? 3
                : 2) + Number(traffic.sourceHintId !== undefined) &&
          (!directTraffic ||
            steps[0].goalReceiptRead?.args.evidenceId ===
              traffic.historicalEvidenceId) &&
          (!trafficPayload ||
            steps[0].linkedTrafficPayload?.args.trafficLinkId ===
              traffic.historicalLinkId) &&
          (!trafficListing ||
            steps[0].trafficLinks?.args.findingId === traffic.findingId) &&
          (!trafficSearch || steps[0].trafficSearch?.args?.limit === 1) &&
          steps.at(-2)?.trafficRead?.digest === traffic.digest &&
          steps.at(-1)?.target?.startsWith("finding-traffic-link:")
        )) ||
      ((phase === "resume_workflow_batch" || phase === "resume_first_batch") &&
        adaptive?.modelReviews.some(({ summary, steps }) => {
          const read = firstBatch ? 0 : 1;
          return summary ===
              "Recovered a live read and publication from one batch." &&
            steps.length === read + 2 &&
            (firstBatch || steps[0].assignedTarget?.targetId === "delivery") &&
            steps[read].githubWorkflowRead?.runs[0]?.id === 51 &&
            steps[read + 1].target?.startsWith("workflow-observation:");
        })) ||
      (phase === "resume_mutation" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Resumed the committed publication." &&
          steps.length === 2 &&
          steps[1].tool === "sentinel_publish_workflow_observation" &&
          steps[1].target?.startsWith("workflow-observation:")
        )) ||
      ((phase === "resume_unproven" || phase === "resume_graph_unproven" ||
        phase === "resume_graph_batch_corrupt" ||
        phase === "resume_finding_partial" ||
        phase === "resume_workflow_unapproved" ||
        phase === "resume_traffic_unavailable" || directUnavailable) &&
        adaptive?.modelReviewStates.some(
          (review) =>
            review.outcomeUncertain && review.status === "interrupted" &&
            !review.retryable && review.attempts === 1,
        )) ||
      (replayDenied &&
        adaptive?.modelReviewStates.some(
          ({ status }) => status === "exhausted",
        ) && !adaptive.modelReviews.length) ||
      (phase === "blocked_original" && adaptive?.modelReviews.some(
        ({ summary, steps }) =>
          summary === "The workflow response was withheld." && !steps.length,
      )) ||
      (mixedPhase && phase.startsWith("resume") &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Resumed both approved reads." && steps.length === 2 &&
          steps[0].assignedTarget?.targetId === "delivery" &&
          steps[1].githubWorkflowRead?.runs[0]?.id === 51
        )) ||
      (findingTool && phase.startsWith("resume") &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Resumed the committed finding write." &&
          steps.length === (findingBatch || recheckBatch ? 3 : 2) &&
          (!recheckBatch ||
            steps[1].recheckContext?.findingId?.startsWith(
              "worker-finding:",
            )) &&
          steps.at(-1)?.tool === findingTool &&
          steps.at(-1)?.target?.startsWith("worker-")
        )) ||
      (inventoryStale &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Started with current evidence." && steps.length === 0
        )) ||
      ((phase === "resume_graph" || phase === "resume_graph_mutation" ||
        phase === "resume_graph_batch" ||
        phase === "resume_inventory_graph_batch") &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Published from the restored target evidence." &&
          steps.length === (inventoryBatch ? 5 : 2) &&
          steps[0].assignedTarget?.targetId === "delivery" &&
          steps.at(-1)?.tool === "sentinel_publish_graph_fact" &&
          steps.at(-1)?.outcome === "returned"
        )) ||
      (phase === "resume_assigned" &&
        adaptive?.modelReviews.some(({ summary, steps }) =>
          summary === "Resumed with the saved assignment target." &&
          steps.length === 1 && steps[0].assignedTarget?.targetId === "delivery"
        )) ||
      ((phase === "resume" || phase === "fresh" || renewedControl) &&
        adaptive?.modelReviews.some((
          { summary, steps },
        ) =>
          summary === "Resumed using the exact saved failed run." &&
          steps.some(({ githubWorkflowRead }) =>
            githubWorkflowRead?.runs[0]?.id ===
              (phase === "fresh" || renewedControl ? 52 : 51)
          )
        ))
    ) Deno.exit(0);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The gateway worker fixture did not finish");
} finally {
  planner.stop();
}
