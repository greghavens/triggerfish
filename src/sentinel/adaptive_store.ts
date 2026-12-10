/** @module sentinel/adaptive_store */

import type { retainedBranchExecutionProjection } from "./case_execution_evidence.ts";
import {
  parsePlannerReadCheckpoint,
  type SentinelPlannerReadCheckpoint,
} from "./planner_read_checkpoint.ts";
import {
  computeSoftLimit,
  injectSoftLimitWarning,
} from "../agent/loop/loop_types.ts";
import {
  parseSentinelPeerWorkerReview,
  type SentinelPeerWorkerReviewReference,
} from "./linked_case_sources.ts";
import {
  isSentinelHintTrafficSelection,
  type SentinelHintTrafficReference,
  sentinelHintTrafficReferences,
  type SentinelHintTrafficSelection,
} from "./traffic_receipts.ts";
import { isModelRouteIdentity } from "../core/model_route_identity.ts";
import { readVerifiedPassingFindingRecheck } from "./worker_finding_evidence.ts";
import { sentinelOperatingConstraintsAllow } from "./operating_constraints.ts";
import {
  readSentinelCaseFindingReceipts,
  type SentinelWorkerFindingRecheckRecord,
} from "./worker_finding_store.ts";
import type { TodoItem, TodoList } from "../tools/todo_defs.ts";
import { createEvidenceTaskSettler } from "../core/evidence_task_progression.ts";
import { createAssignmentObservationJournal } from "../core/assignment_observations.ts";
import {
  isSentinelLiveRepositoryRead,
  projectRepositoryVisibility,
  repositoryVisibilityReceipt,
  repositoryVisibilityRecheckBinding,
  repositoryVisibilityReference,
  SENTINEL_LIVE_BRANCH_PROTECTION,
  SENTINEL_SAVED_REPOSITORY_VISIBILITY,
  type SentinelRepositoryVisibilityReceipt,
  type SentinelRepositoryVisibilityRecheckBinding,
  type SentinelRepositoryVisibilityReference,
} from "./github_repository_visibility.ts";
import {
  isWorkerNarrativeId,
  readWorkerNarrativeFactBatch,
  readWorkerNarrativeReceipt,
  SENTINEL_WORKER_NARRATIVE_COMMIT,
  SENTINEL_WORKER_NARRATIVE_READ,
  type SentinelWorkerNarrativeReceipt,
  workerNarrativeArguments,
  workerNarrativeSources,
} from "./worker_narratives.ts";
import {
  type AssignmentControlReceipt,
  createAssignmentCheckpointJournal,
  createAssignmentControlJournal,
  createAssignmentLeaseJournal,
} from "../core/durable_assignment.ts";
import { readSentinelPlannerInventoryResult } from "./inventory_queries.ts";
import { readSentinelPlannerDigestResult } from "./evidence_digests.ts";
import { readSentinelGraphFactPageReference } from "./worker_graph_facts.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import { parseSharedAssetLinkPage } from "./shared_asset_link_page.ts";
import { latestAssignedControlCheck } from "./assigned_relationship_facts.ts";
import {
  type loadSentinelGraph,
  readSentinelFindingAnalyst,
  type SentinelFindingAnalyst,
} from "./graph.ts";
import {
  MAX_SHARED_ASSET_MAPPING_SOURCES,
  type SharedAssetMappingSource,
} from "./shared_inventory.ts";
import {
  isRepeatableSentinelReceiptRead,
  isSentinelArchivedInventoryRead,
  isSentinelAssignedPrerequisiteRead,
  isSentinelGoalReceiptRead,
  isSentinelRetainedReadReceipt,
  parseSavedPlannerProvenancePath,
  readSavedSentinelProvenanceNode,
  readSavedSentinelProvenanceSearch,
  readSentinelDiscoveryPageReference,
  readSentinelFindingPageReference,
  readSentinelGoalStateProjection,
  readSentinelGraphOverviewProjection,
  readSentinelObservationSearchReference,
  readSentinelProvenanceNodeReference,
  readSentinelProvenanceSearchReference,
  readSentinelTaskObservationPageReference,
  readSentinelWorkerTracePageReference,
  SENTINEL_ASSIGNED_EXECUTION_EVIDENCE,
  SENTINEL_CASE_INVENTORY_READ,
  SENTINEL_GOAL_PROPOSE,
  SENTINEL_GOAL_PROVE,
  SENTINEL_GOAL_RECHECK_READ,
  SENTINEL_PROVENANCE_NODE_READ,
  SENTINEL_SAVED_WORKFLOW_READ,
  SENTINEL_SHARED_WORKER_REVIEW,
  sentinelDefenseReadArgs,
  sentinelGoalProofArguments,
  sentinelGoalProposalArguments,
  sentinelGoalReceiptReadArguments,
  sentinelIntermediateWorkflowPageReference,
  sentinelSharedAssetLinksArgs,
} from "./worker_goal_recovery.ts";
import {
  SENTINEL_ASSET_DISCOVERY_SUBMIT,
  sentinelAssetDiscoveryArguments,
} from "./asset_discovery_recovery.ts";
import {
  SENTINEL_TRAFFIC_ATTACH,
  SENTINEL_TRAFFIC_BLOB,
  SENTINEL_TRAFFIC_LINKS,
  SENTINEL_TRAFFIC_READ,
  SENTINEL_TRAFFIC_SEARCH,
  sentinelLinkedTrafficPayloadArgs,
  sentinelLinkedTrafficPayloadReference,
  sentinelTrafficAttachArgs,
  sentinelTrafficAttachBatchArgs,
  sentinelTrafficLinkPageReference,
  sentinelTrafficLinksArgs,
  sentinelTrafficPageReference,
  sentinelTrafficReadArgs,
  sentinelTrafficSearchArgs,
} from "./traffic_recovery.ts";
/// <reference path="../core/sqlite_types.d.ts" />
import {
  type SentinelOutputLanguage,
  sentinelOutputLanguages,
} from "../core/config_types.ts";
import {
  isSentinelFindingMutation,
  normalizeSentinelRecheckNote,
  SENTINEL_RECHECK_CONTEXT_TOOL,
  sentinelFindingMutationArguments,
  sentinelRecheckContextArgs,
} from "./worker_finding_recovery.ts";
import type { AgentTurnCheckpoint } from "../core/types/orchestrator.ts";

/** Durable leases and evidence provenance for allowlisted defensive tasks. */

import {
  normalizeSentinelWorkflowReviewStep,
  projectSentinelTraceMetadata,
  readSentinelAssessmentRevision,
  readSentinelAssignedTargetReceipt,
  readSentinelGitHubWorkflowReadReceipt,
  readSentinelOperatingConstraints,
  type SentinelGitHubWorkflowReadReceipt,
  type SentinelReviewStep,
} from "./assessment_store.ts";
import {
  parseSentinelGraphFactRelationship,
  parseSentinelGraphFactRequirement,
  readSentinelWorkerGraphFact,
  readSentinelWorkerGraphRelationship,
  satisfiesSentinelGraphFactRequirement,
  type SentinelGraphFactRequirement,
  sentinelGraphFactScopeFilter,
  type SentinelWorkerGraphFact,
} from "./worker_graph_facts.ts";
import { isSentinelCaseId, locateSentinelCase } from "./cases.ts";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { dirname, join, resolve } from "@std/path";

const APPLICATION_ID = 0x53414450;
const VERSION = 1;
export const MAX_ADAPTIVE_TASKS = 1000;
export const MAX_WORKER_NARRATIVES = MAX_ADAPTIVE_TASKS * 16;
export const MAX_SENTINEL_DEPENDENCY_CONFIRMATION_CHARS = 8_000;
const MAX_DEPENDENCY_REASON_CHARS = 300;
const TERMINAL_MODEL_FAILURE_AVAILABLE_AT = Number.MAX_SAFE_INTEGER;
export const workerScopeConflicts = [
  "asset_outside_scope",
  "evidence_outside_scope",
  "action_outside_scope",
  "scope_unclear",
] as const;
export type WorkerScopeConflict = typeof workerScopeConflicts[number];
export function isWorkerScopeConflict(
  value: unknown,
): value is WorkerScopeConflict {
  return workerScopeConflicts.some((reason) => reason === value);
}
export const MAX_ADAPTIVE_TASK_ATTEMPTS = 3;
const MAX_OBSERVATION_BYTES = 1024 * 1024;
const WORKFLOW_CHECKPOINT_TOOL = "sentinel_live_workflow_status";
const WORKFLOW_CHECKPOINT_CALL = "sentinel-workflow-status";
const WORKFLOW_PUBLICATION_TOOL = "sentinel_publish_workflow_observation";
const WORKFLOW_PUBLICATION_CALL = "sentinel-workflow-publication";
const GRAPH_PUBLICATION_TOOL = "sentinel_publish_graph_fact";
const GRAPH_PUBLICATION_CALL = "sentinel-graph-publication";

export type SentinelJournalMutationLookup = (
  taskId: string,
  targetId: string,
  tool: string,
  requestId: string,
  narrative?: WorkerNarrativeRecoverySelector,
) => {
  readonly id: string;
  readonly args: Record<string, unknown>;
  readonly result: string;
  readonly source?: { stepIndex: number; sha256: string };
  readonly traffic?: ReturnType<typeof sentinelTrafficReadArgs>;
  readonly trafficBatch?: readonly {
    readonly args: NonNullable<ReturnType<typeof sentinelTrafficReadArgs>>;
    readonly stepIndex: number;
    readonly sha256: string;
  }[];
} | undefined;

export function sentinelGraphPublicationArguments(input: unknown) {
  if (!input || typeof input !== "object" || Object.keys(input).length !== 4) {
    return;
  }
  const { from, to, relation, requestId } = input as Record<string, unknown>;
  if (
    typeof from !== "string" || typeof requestId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(requestId)
  ) return;
  const edge = parseSentinelGraphFactRelationship({ from, to, relation }, from);
  return edge && { ...edge, requestId: requestId.toLowerCase() };
}

function workflowPublicationResult(observation: AdaptiveWorkflowObservation) {
  const { id, targetId, evidenceRevision } = observation;
  return JSON.stringify({ id, targetId, evidenceRevision });
}
const ASSIGNED_TARGET_CHECKPOINT_TOOL = "sentinel_assigned_target";
const ASSIGNED_TARGET_CHECKPOINT_CALL = "sentinel-assigned-target";
const WORKER_STEERING_PREFIX = "Operator guidance for this assignment:\n";

export function formatSentinelWorkerSteering(id: number, note: string): string {
  return `Steering #${id}: ${JSON.stringify(note)}`;
}

export function workerSteeringCheckpointIds(
  history: AgentTurnCheckpoint["history"],
  steering: readonly Pick<
    SentinelWorkerControlReceipt,
    "steeringId" | "note"
  >[],
): number[] | undefined {
  const notes = steering.flatMap(({ steeringId, note }) =>
    steeringId === undefined || note === undefined ? [] : [{
      id: steeringId,
      text: formatSentinelWorkerSteering(steeringId, note),
    }]
  );
  const delivered: number[] = [];
  for (const entry of history.slice(1)) {
    if (entry?.role !== "user") continue;
    if (
      typeof entry.content !== "string" ||
      !entry.content.startsWith(WORKER_STEERING_PREFIX)
    ) return;
    let block: number[] | undefined;
    for (let start = 0; start < notes.length && !block; start++) {
      if (notes[start].id <= (delivered.at(-1) ?? 0)) continue;
      for (let end = start + 1; end <= notes.length; end++) {
        const candidate = notes.slice(start, end);
        if (
          entry.content ===
            WORKER_STEERING_PREFIX +
              candidate.map(({ text }) => text).join("\n")
        ) {
          block = candidate.map(({ id }) => id);
          break;
        }
      }
    }
    if (!block) return;
    delivered.push(...block);
  }
  return delivered;
}

type ReopenLinkedTrafficPayload = (
  targetId: string,
  args: NonNullable<ReturnType<typeof sentinelLinkedTrafficPayloadArgs>>,
) => string | undefined;

function normalizeWorkerCheckpoint(
  value: AgentTurnCheckpoint,
  promptSha256: string,
  targetId: string,
  receipt: SentinelGitHubWorkflowReadReceipt | undefined,
  progress: readonly SentinelReviewStep[],
  publication: AdaptiveWorkflowObservation | undefined,
  steering: readonly Pick<
    SentinelWorkerControlReceipt,
    "steeringId" | "note"
  >[],
  lookupMutation?: (
    tool: string,
    requestId: string,
    selector?: WorkerNarrativeRecoverySelector,
  ) => ReturnType<SentinelJournalMutationLookup>,
  reopenLinkedPayload?: ReopenLinkedTrafficPayload,
  keepReopenableReferences = false,
): AgentTurnCheckpoint | undefined {
  if (
    !value || !Array.isArray(value.history) || value.history.length < 3 ||
    (value.modelRouteIdentity !== undefined &&
      !isModelRouteIdentity(value.modelRouteIdentity)) ||
    value.history.length > 16 ||
    !Number.isSafeInteger(value.completedIterations) ||
    value.completedIterations < 1 || value.completedIterations > 4 ||
    value.nudgeCount !== 0 || value.eosRetries !== 0 ||
    !Array.isArray(value.toolCallCounts)
  ) return;
  const softLimit: AgentTurnCheckpoint["history"][number][] = [];
  injectSoftLimitWarning(softLimit, computeSoftLimit(4), 4);
  // The shared loop's generated warning is transient model guidance.
  const exchangesWithoutWarning = value.history.filter((entry, index) =>
    index === 0 || !isDeepStrictEqual(entry, softLimit[0])
  );
  if (!workerSteeringCheckpointIds(exchangesWithoutWarning, steering)) return;
  const [user, ...exchanges] = exchangesWithoutWarning;
  const inputTokens = value.tokenUsage?.inputTokens;
  const outputTokens = value.tokenUsage?.outputTokens;
  if (
    !Number.isSafeInteger(inputTokens) || inputTokens < 0 ||
    !Number.isSafeInteger(outputTokens) || outputTokens < 0 ||
    user?.role !== "user" || typeof user.content !== "string" ||
    user.content.length > 8_000 ||
    createHash("sha256").update(user.content).digest("hex") !== promptSha256
  ) return;
  const history: AgentTurnCheckpoint["history"][number][] = [
    { role: "user", content: user.content },
  ];
  const seen = new Map<string, readonly [string, number]>();
  const orderedAssignedTargets = value.toolCallCounts.some((entry) =>
    Array.isArray(entry) &&
    entry[0] === `${ASSIGNED_TARGET_CHECKPOINT_TOOL}:{}` &&
    typeof entry[1] === "number" && entry[1] > 1
  );
  const sourceResults: string[] = [];
  const trafficReads = new Map<
    number,
    NonNullable<ReturnType<typeof sentinelTrafficReadArgs>>
  >();
  let batches = 0;
  let guidance = 0;
  for (let index = 0; index < exchanges.length; index++) {
    const assistant = exchanges[index];
    if (assistant?.role === "user") {
      history.push({ role: "user", content: assistant.content });
      guidance++;
      continue;
    }
    if (
      assistant?.role !== "assistant" ||
      !Array.isArray(assistant.tool_calls) || !assistant.tool_calls.length ||
      assistant.tool_calls.length > 15
    ) return;
    batches++;
    const calls = [];
    const results: typeof history = [];
    const providerIds = new Set<string>();
    for (const raw of assistant.tool_calls) {
      const call = raw as {
        id?: unknown;
        type?: unknown;
        function?: { name?: unknown; arguments?: unknown };
      } | undefined;
      const name = call?.function?.name;
      const workflow = name === WORKFLOW_CHECKPOINT_TOOL;
      const graph = name === GRAPH_PUBLICATION_TOOL;
      const finding =
        typeof name === "string" && isSentinelFindingMutation(name)
          ? name
          : undefined;
      const trafficRead = name === SENTINEL_TRAFFIC_READ;
      const trafficSearch = name === SENTINEL_TRAFFIC_SEARCH;
      const trafficLinks = name === SENTINEL_TRAFFIC_LINKS;
      const trafficAttach = name === SENTINEL_TRAFFIC_ATTACH;
      const discovery = name === SENTINEL_ASSET_DISCOVERY_SUBMIT;
      const proposal = name === SENTINEL_GOAL_PROPOSE;
      const goalProof = name === SENTINEL_GOAL_PROVE;
      const goalReceiptRead = isSentinelGoalReceiptRead(name);
      const journalWrite = graph || trafficAttach || discovery || proposal ||
        goalProof ||
        finding !== undefined;
      const published = name === WORKFLOW_PUBLICATION_TOOL;
      const recheckContext = name === SENTINEL_RECHECK_CONTEXT_TOOL;
      if (
        typeof name !== "string" ||
        (!workflow && !published && !journalWrite && !recheckContext &&
          !trafficRead && !trafficSearch && !trafficLinks && !goalReceiptRead &&
          name !== ASSIGNED_TARGET_CHECKPOINT_TOOL) ||
        (!trafficRead && name !== ASSIGNED_TARGET_CHECKPOINT_TOOL &&
          !isRepeatableSentinelReceiptRead(name) && seen.has(name)) ||
        typeof call?.id !== "string" ||
        !/^[A-Za-z0-9._:-]{1,128}$/.test(call.id) || providerIds.has(call.id) ||
        (call.type !== undefined && call.type !== "function") ||
        typeof call.function?.arguments !== "string" ||
        (!journalWrite && !recheckContext && !trafficRead && !trafficSearch &&
          !trafficLinks && !goalReceiptRead &&
          !/^\s*\{\s*\}\s*$/.test(call.function.arguments))
      ) return;
      const tool = exchanges[++index];
      if (
        tool?.role !== "tool" || tool.tool_call_id !== call.id ||
        typeof tool.content !== "string" || tool.content.length > 7_000
      ) return;
      let args: Record<string, unknown> = {};
      let retainedContent = tool.content;
      let linkedPayloadRead = false;
      if (journalWrite) {
        let claimed:
          | ReturnType<typeof sentinelGraphPublicationArguments>
          | ReturnType<typeof sentinelFindingMutationArguments>
          | ReturnType<typeof sentinelTrafficAttachArgs>
          | ReturnType<typeof sentinelTrafficAttachBatchArgs>
          | ReturnType<typeof sentinelAssetDiscoveryArguments>
          | ReturnType<typeof sentinelGoalProposalArguments>
          | ReturnType<typeof sentinelGoalProofArguments>;
        try {
          const offered = JSON.parse(call.function.arguments);
          claimed = finding
            ? sentinelFindingMutationArguments(finding, offered)
            : trafficAttach
            ? sentinelTrafficAttachArgs(offered) ??
              sentinelTrafficAttachBatchArgs(offered)
            : discovery
            ? sentinelAssetDiscoveryArguments(offered, targetId)
            : goalProof
            ? sentinelGoalProofArguments(offered)
            : proposal
            ? sentinelGoalProposalArguments(offered)
            : sentinelGraphPublicationArguments(offered);
        } catch {
          return;
        }
        const saved = claimed &&
          lookupMutation?.(String(name), claimed.requestId);
        const source = saved?.source && sourceResults[saved.source.stepIndex];
        if (
          !claimed || !saved || !isDeepStrictEqual(claimed, saved.args) ||
          tool.content !== saved.result ||
          ((trafficAttach ||
            (finding === "sentinel_report_finding" &&
              ("trafficDigest" in claimed || "trafficRefs" in claimed))) &&
            (saved.trafficBatch
              ? saved.trafficBatch.some(({ args, stepIndex, sha256 }) =>
                !isDeepStrictEqual(trafficReads.get(stepIndex), args) ||
                createHash("sha256").update(sourceResults[stepIndex] ?? "")
                    .digest("hex") !== sha256
              )
              : !saved.traffic ||
                !Array.from(trafficReads.values()).some((read) =>
                  isDeepStrictEqual(read, saved.traffic)
                ))) ||
          (saved.source &&
            (!source || !seen.has(ASSIGNED_TARGET_CHECKPOINT_TOOL) ||
              saved.source.sha256 !==
                createHash("sha256").update(source).digest("hex")))
        ) return;
        args = claimed;
      } else if (goalReceiptRead) {
        let input: ReturnType<typeof sentinelGoalReceiptReadArguments>;
        try {
          input = sentinelGoalReceiptReadArguments(
            name,
            JSON.parse(call.function.arguments),
          );
        } catch {
          return;
        }
        if (!input) return;
        const reference = name === SENTINEL_TRAFFIC_BLOB
          ? "sentinel-traffic-blob"
          : isSentinelLiveRepositoryRead(name) ||
              name === SENTINEL_SAVED_REPOSITORY_VISIBILITY
          ? "sentinel-repository-visibility"
          : name === SENTINEL_CASE_INVENTORY_READ && input.view !== "coverage"
          ? "sentinel-case-inventory"
          : name === SENTINEL_SHARED_WORKER_REVIEW
          ? "sentinel-shared-worker-review"
          : name === SENTINEL_WORKER_NARRATIVE_READ ||
              name === SENTINEL_WORKER_NARRATIVE_COMMIT
          ? "sentinel-worker-narrative"
          : undefined;
        const sha256 = createHash("sha256").update(tool.content).digest("hex");
        const receipt = progress.find((step) =>
          step.tool === name && step.outcome === "returned" &&
          isDeepStrictEqual(step.goalReceiptRead?.args, input) &&
          (step.goalReceiptRead?.sha256 === sha256 ||
            (reference && tool.content ===
                `${reference}:${step.goalReceiptRead?.sha256}`))
        )?.goalReceiptRead;
        if (!receipt) return;
        if (reference) {
          const marker = `${reference}:${receipt.sha256}`;
          if (tool.content === marker) {
            const reopened = lookupMutation?.(
              name,
              JSON.stringify(input),
              { resultSha256: receipt.sha256 },
            )?.result;
            if (
              !reopened ||
              createHash("sha256").update(reopened).digest("hex") !==
                receipt.sha256
            ) return;
            retainedContent = keepReopenableReferences ? marker : reopened;
          } else {
            if (reopenLinkedPayload && !keepReopenableReferences) return;
            retainedContent = marker;
          }
        }
        args = input;
      } else if (trafficLinks) {
        let offered: unknown;
        try {
          offered = JSON.parse(call.function.arguments);
        } catch {
          return;
        }
        const payload = sentinelLinkedTrafficPayloadArgs(offered);
        if (payload) {
          const reference = progress.flatMap((step) => {
            const binding = sentinelLinkedTrafficPayloadReference(
              step.linkedTrafficPayload,
            );
            return step.tool === name && step.outcome === "returned" &&
                binding && isDeepStrictEqual(binding.args, payload)
              ? [binding]
              : [];
          }).at(-1);
          if (!reference) return;
          const marker = `sentinel-linked-payload:${reference.sha256}`;
          if (reopenLinkedPayload && tool.content === marker) {
            const reopened = reopenLinkedPayload(targetId, payload);
            if (
              !reopened ||
              createHash("sha256").update(reopened).digest("hex") !==
                reference.sha256
            ) return;
            retainedContent = keepReopenableReferences ? marker : reopened;
          } else {
            if (
              (reopenLinkedPayload && !keepReopenableReferences) ||
              createHash("sha256").update(tool.content).digest("hex") !==
                reference.sha256
            ) return;
            retainedContent = marker;
          }
          args = payload;
          linkedPayloadRead = true;
        } else {
          const input = sentinelTrafficLinksArgs(offered);
          const sha256 = createHash("sha256").update(tool.content).digest(
            "hex",
          );
          if (
            !input ||
            !progress.some((step) =>
              step.tool === name && step.outcome === "returned" &&
              step.trafficLinks?.sha256 === sha256 &&
              isDeepStrictEqual(step.trafficLinks.args, input)
            )
          ) return;
          args = input;
        }
      } else if (trafficSearch) {
        let input: ReturnType<typeof sentinelTrafficSearchArgs>;
        try {
          input = sentinelTrafficSearchArgs(
            JSON.parse(call.function.arguments),
          );
        } catch {
          return;
        }
        const sha256 = createHash("sha256").update(tool.content).digest("hex");
        if (
          !input ||
          !progress.some((step) =>
            step.tool === name && step.outcome === "returned" &&
            isDeepStrictEqual(step.trafficSearch, { args: input, sha256 })
          )
        ) return;
        args = input;
      } else if (trafficRead) {
        let input: ReturnType<typeof sentinelTrafficReadArgs>;
        try {
          input = sentinelTrafficReadArgs(JSON.parse(call.function.arguments));
        } catch {
          return;
        }
        const digest = createHash("sha256").update(tool.content).digest("hex");
        if (
          !input ||
          !progress.some((step) =>
            step.tool === name && step.outcome === "returned" &&
            isDeepStrictEqual(step.trafficRead, { ...input, sha256: digest })
          )
        ) return;
        args = input;
        trafficReads.set(sourceResults.length, input);
      } else if (recheckContext) {
        let input: ReturnType<typeof sentinelRecheckContextArgs>;
        try {
          input = sentinelRecheckContextArgs(
            JSON.parse(call.function.arguments),
          );
        } catch {
          return;
        }
        const digest = createHash("sha256").update(tool.content).digest("hex");
        if (
          !input ||
          !progress.some((step) =>
            step.tool === name && step.outcome === "returned" &&
            step.recheckContext?.findingId === input?.findingId &&
            step.recheckContext?.sha256 === digest
          )
        ) return;
        args = input;
      } else if (workflow) {
        if (
          !receipt || tool.content !== JSON.stringify({ targetId, ...receipt })
        ) return;
      } else if (published) {
        if (
          !publication || !seen.has(WORKFLOW_CHECKPOINT_TOOL) ||
          tool.content !== workflowPublicationResult(publication)
        ) return;
      } else {
        const digest = createHash("sha256").update(tool.content).digest("hex");
        const matches = (step?: SentinelReviewStep) =>
          step?.tool === name && step.outcome === "returned" &&
          step.assignedTarget?.targetId === targetId &&
          step.resultSnapshot?.sha256 === digest;
        if (
          orderedAssignedTargets
            ? !matches(progress[sourceResults.length])
            : !progress.some(matches)
        ) return;
      }
      const signature = `${name}:${
        JSON.stringify(args, Object.keys(args).sort())
      }`;
      const repeatable = trafficRead || linkedPayloadRead ||
        isRepeatableSentinelReceiptRead(name);
      const key = repeatable ? signature : name;
      const prior = seen.get(key);
      if (prior && name !== ASSIGNED_TARGET_CHECKPOINT_TOOL) return;
      const id = repeatable
        ? `recovery-${name}-${sourceResults.length}`
        : workflow
        ? WORKFLOW_CHECKPOINT_CALL
        : published
        ? WORKFLOW_PUBLICATION_CALL
        : graph
        ? GRAPH_PUBLICATION_CALL
        : finding || discovery || proposal || goalProof
        ? `recovery-${name}`
        : recheckContext
        ? "sentinel-recheck-context"
        : trafficRead || trafficAttach || trafficSearch || trafficLinks ||
            goalReceiptRead
        ? `recovery-${name}`
        : prior
        ? `${ASSIGNED_TARGET_CHECKPOINT_CALL}-${sourceResults.length}`
        : ASSIGNED_TARGET_CHECKPOINT_CALL;
      seen.set(key, [signature, (prior?.[1] ?? 0) + 1]);
      sourceResults.push(tool.content);
      providerIds.add(call.id);
      calls.push({
        id,
        type: "function",
        function: { name, arguments: JSON.stringify(args) },
      });
      results.push({
        role: "tool",
        content: retainedContent,
        tool_call_id: id,
      });
    }
    history.push(
      { role: "assistant", content: " ", tool_calls: calls },
      ...results,
    );
  }
  const counts = [...seen.values()];
  if (
    history.at(-1)?.role !== "tool" || value.completedIterations < batches ||
    value.completedIterations > batches + guidance ||
    !isDeepStrictEqual(value.toolCallCounts, counts)
  ) return;
  return {
    ...(value.modelRouteIdentity !== undefined &&
      { modelRouteIdentity: value.modelRouteIdentity }),
    history,
    completedIterations: value.completedIterations,
    tokenUsage: { inputTokens, outputTokens },
    nudgeCount: 0,
    eosRetries: 0,
    toolCallCounts: counts,
  };
}
function portablePausedWorkerRead(
  raw: unknown,
  evidenceRevision: number,
) {
  const call = raw as {
    id?: unknown;
    function?: { name?: unknown; arguments?: unknown };
  } | undefined;
  if (
    typeof call?.id !== "string" ||
    typeof call.function?.arguments !== "string"
  ) return;
  try {
    const args: unknown = JSON.parse(call.function.arguments);
    if (
      call.function.name === ASSIGNED_TARGET_CHECKPOINT_TOOL &&
      args && typeof args === "object" && !Array.isArray(args) &&
      Object.keys(args).length === 0
    ) return { id: call.id, tool: ASSIGNED_TARGET_CHECKPOINT_TOOL } as const;
    if (
      (call.function.name === SENTINEL_SAVED_WORKFLOW_READ ||
        call.function.name === WORKFLOW_CHECKPOINT_TOOL ||
        call.function.name === SENTINEL_LIVE_BRANCH_PROTECTION) &&
      args && typeof args === "object" && !Array.isArray(args) &&
      Object.keys(args).length === 0
    ) return { id: call.id, tool: call.function.name } as const;
    if (call.function.name === SENTINEL_ASSIGNED_EXECUTION_EVIDENCE) {
      const source = sentinelGoalReceiptReadArguments(
        SENTINEL_ASSIGNED_EXECUTION_EVIDENCE,
        args,
      );
      if (!source?.node) return;
      return {
        id: call.id,
        tool: call.function.name,
        source: { node: source.node },
      } as const;
    }
    if (call.function.name === SENTINEL_PROVENANCE_NODE_READ) {
      const provenance = sentinelGoalReceiptReadArguments(
        SENTINEL_PROVENANCE_NODE_READ,
        args,
      );
      if (provenance?.revision !== evidenceRevision || !provenance.node) return;
      return {
        id: call.id,
        tool: SENTINEL_PROVENANCE_NODE_READ,
        provenance,
      } as const;
    }
    if (call.function.name !== SENTINEL_TRAFFIC_READ) return;
    const traffic = sentinelTrafficReadArgs(args);
    if (traffic?.revision !== evidenceRevision) return;
    return { id: call.id, tool: SENTINEL_TRAFFIC_READ, traffic } as const;
  } catch {
    return undefined;
  }
}

type PortableWorkerSources = {
  readonly branchExecution: (
    targetId: string,
    node: string,
    expected: Parameters<typeof retainedBranchExecutionProjection>[5],
  ) => string | undefined;
  readonly traffic: (
    args: NonNullable<ReturnType<typeof sentinelTrafficReadArgs>>,
    targetId: string,
  ) => string | undefined;
  readonly provenanceNode: (
    page: NonNullable<ReturnType<typeof readSentinelProvenanceNodeReference>>,
    text: string,
    taskId: string,
    targetId: string,
  ) => boolean;
};

function retainedWorkerWorkflowReceipt(
  db: DatabaseSync,
  revision: string,
  sourceTaskId: string,
  targetId: string,
  evidenceRevision: number,
  resultSha256: string,
) {
  const row = db.prepare(`
    SELECT trace.steps FROM adaptive_tasks AS source
    JOIN adaptive_model_reviews AS review ON review.taskId = source.id
    JOIN adaptive_notes AS note ON note.rowid = review.noteId
      AND note.revision = source.revision AND note.taskId = source.id
    JOIN adaptive_note_steps AS trace ON trace.note_id = note.rowid
    WHERE source.id = ? AND source.revision = ? AND source.nodeId = ?
      AND source.status = 'completed'
  `).get(taskId(sourceTaskId), revisionKey(revision), targetId);
  if (typeof row?.steps !== "string") return undefined;
  const steps = JSON.parse(row.steps) as SentinelReviewStep[];
  let matched:
    | {
      sourceTaskId: string;
      stepIndex: number;
      receipt: SentinelGitHubWorkflowReadReceipt;
    }
    | undefined;
  for (const [stepIndex, step] of steps.slice(0, 16).entries()) {
    if (
      step.tool !== "sentinel_live_workflow_status" ||
      step.outcome !== "returned" ||
      (step.target !== targetId && step.target !== targetId.slice(0, 256))
    ) continue;
    const receipt = readSentinelGitHubWorkflowReadReceipt(
      step.githubWorkflowRead,
      evidenceRevision,
    );
    if (receipt?.resultSha256 === resultSha256) {
      if (matched && !isDeepStrictEqual(matched.receipt, receipt)) {
        return undefined;
      }
      matched ??= { sourceTaskId, stepIndex, receipt };
    }
  }
  return matched;
}

function matchesPortableSavedWorkflow(
  db: DatabaseSync,
  evidenceRevision: number,
  taskId: string,
  targetId: string,
  text: string,
) {
  const row = db.prepare(`
    SELECT task.* FROM adaptive_tasks AS task
    WHERE task.id = ? AND task.nodeId = ? AND task.revision = (
      SELECT revision FROM adaptive_evidence_revisions
      WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
    )
  `).get(taskId, targetId, evidenceRevision);
  if (!row) return false;
  const task = decodeTask(row);
  const citation = task.plannerRound?.githubWorkflowCitation;
  if (
    !citation || citation.sourceTaskId === task.id ||
    !task.prerequisites.includes(citation.sourceTaskId) ||
    !taskWorkerSources(task).some(({ taskId, kind }) =>
      taskId === citation.sourceTaskId && kind === "model_review"
    )
  ) return false;
  const proof = retainedWorkerWorkflowReceipt(
    db,
    task.revision,
    citation.sourceTaskId,
    targetId,
    evidenceRevision,
    citation.resultSha256,
  );
  return proof?.receipt.connectorId === "github-actions" &&
    createHash("sha256").update(JSON.stringify(proof.receipt.runs)).digest(
        "hex",
      ) ===
      proof.receipt.resultSha256 &&
    text === JSON.stringify({ targetId, ...proof });
}

function portableLiveWorkflowReceipt(
  db: DatabaseSync,
  revision: string,
  taskId: string,
  evidenceRevision: number,
  control: string | null,
) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_live_workflow_results'",
    ).get()
  ) return;
  const row = db.prepare(`
    SELECT receipt FROM adaptive_live_workflow_results
    WHERE revision = ? AND taskId = ? AND evidenceRevision = ? AND controlClaimSha256 IS ?
  `).get(revision, taskId, evidenceRevision, control);
  if (typeof row?.receipt !== "string" || row.receipt.length > 7000) return;
  const receipt = readSentinelGitHubWorkflowReadReceipt(
    JSON.parse(row.receipt),
    evidenceRevision,
  );
  if (
    receipt?.connectorId !== "github-actions" ||
    JSON.stringify(receipt) !== row.receipt ||
    createHash("sha256").update(JSON.stringify(receipt.runs)).digest("hex") !==
      receipt.resultSha256
  ) return;
  return receipt;
}

function portableBranchCheckpoint(
  db: DatabaseSync,
  revision: string,
  evidenceRevision: number,
  taskId: string,
  targetId: string,
  control: string | null,
) {
  const task = db.prepare(
    "SELECT * FROM adaptive_tasks WHERE id = ? AND revision = ? AND nodeId = ?",
  ).get(taskId, revision, targetId);
  if (!task) return;
  const followup = decodeTask(task).plannerRound?.findingFollowup;
  const scope = followup?.nativeRepositoryVisibility;
  if (!scope?.branch || !followup || followup.completedAssessmentSha256) return;
  const row = db.prepare(`
    SELECT receipt, sourceStepIndex FROM adaptive_repository_visibility_results
    WHERE revision = ? AND evidenceRevision = ? AND taskId = ? AND controlClaimSha256 IS ?
  `).get(revision, evidenceRevision, taskId, control);
  if (
    typeof row?.receipt !== "string" || typeof row.sourceStepIndex !== "number"
  ) return;
  const receipt = repositoryVisibilityReceipt(JSON.parse(row.receipt));
  if (
    !receipt || receipt.visibility === "public" ||
    receipt.evidenceRevision !== evidenceRevision ||
    JSON.stringify(receipt) !== row.receipt ||
    receipt.repository !== scope.repository ||
    receipt.repositoryId !== scope.repositoryId ||
    receipt.branch !== scope.branch
  ) return;
  return {
    source: followup.evidenceId,
    expected: {
      repository: scope.repository,
      repositoryId: scope.repositoryId,
      branch: scope.branch,
    },
    result: JSON.stringify(
      projectRepositoryVisibility(receipt, taskId, targetId),
    ),
    step: row.sourceStepIndex,
  };
}

function portablePausedWorkerProgress(
  db: DatabaseSync,
  value: AgentTurnCheckpoint,
  steps: readonly SentinelReviewStep[],
  evidenceRevision: number,
  taskId: string,
  nodeId: string,
  sources?: PortableWorkerSources,
  workflow?: SentinelGitHubWorkflowReadReceipt,
  branch?: ReturnType<typeof portableBranchCheckpoint>,
): SentinelReviewStep[] | undefined {
  const calls = value.history.flatMap(({ tool_calls = [] }) => tool_calls);
  const results = value.history.filter(({ role }) => role === "tool");
  if (
    !calls.length || calls.length > 15 || calls.length !== steps.length ||
    calls.length !== results.length
  ) return;
  const safe: SentinelReviewStep[] = [];
  for (const [index, raw] of calls.entries()) {
    const call = portablePausedWorkerRead(raw, evidenceRevision);
    const step = steps[index];
    const result = results[index];
    if (
      !call || result.tool_call_id !== call.id ||
      typeof result.content !== "string" || step?.tool !== call.tool ||
      step.outcome !== "returned"
    ) return;
    const hash = createHash("sha256").update(result.content).digest("hex");
    if (call.tool === SENTINEL_TRAFFIC_READ) {
      const proof = { ...call.traffic, sha256: hash };
      if (
        !isDeepStrictEqual(step.trafficRead, proof) ||
        sources?.traffic(call.traffic, nodeId) !== result.content
      ) return;
      safe.push({
        tool: SENTINEL_TRAFFIC_READ,
        outcome: "returned",
        trafficRead: proof,
      });
      continue;
    }
    if (call.tool === WORKFLOW_CHECKPOINT_TOOL) {
      if (
        !workflow || step.target !== nodeId ||
        !isDeepStrictEqual(step.githubWorkflowRead, workflow) ||
        result.content !== JSON.stringify({ targetId: nodeId, ...workflow })
      ) return;
      safe.push({
        tool: call.tool,
        outcome: "returned",
        target: nodeId,
        githubWorkflowRead: workflow,
      });
      continue;
    }
    if (call.tool === SENTINEL_ASSIGNED_EXECUTION_EVIDENCE) {
      const proof = { args: call.source, sha256: hash };
      if (
        !branch || branch.step <= index ||
        branch.source !== call.source.node ||
        !isDeepStrictEqual(step.goalReceiptRead, proof) ||
        sources?.branchExecution(nodeId, call.source.node, branch.expected) !==
          result.content
      ) return;
      safe.push({
        tool: call.tool,
        outcome: "returned",
        goalReceiptRead: proof,
      });
      continue;
    }
    if (call.tool === SENTINEL_LIVE_BRANCH_PROTECTION) {
      if (!branch) return;
      const proof = {
        args: {},
        sha256: createHash("sha256").update(branch.result).digest("hex"),
      };
      if (
        branch.step !== index ||
        result.content !== `sentinel-repository-visibility:${proof.sha256}` ||
        !isDeepStrictEqual(step.goalReceiptRead, proof) ||
        !safe.some(({ tool }) => tool === SENTINEL_ASSIGNED_EXECUTION_EVIDENCE)
      ) return;
      safe.push({
        tool: call.tool,
        outcome: "returned",
        goalReceiptRead: proof,
      });
      continue;
    }
    if (call.tool === SENTINEL_SAVED_WORKFLOW_READ) {
      const proof = { args: {}, sha256: hash };
      if (
        !isDeepStrictEqual(step.goalReceiptRead, proof) ||
        !matchesPortableSavedWorkflow(
          db,
          evidenceRevision,
          taskId,
          nodeId,
          result.content,
        )
      ) return;
      safe.push({
        tool: call.tool,
        outcome: "returned",
        goalReceiptRead: proof,
      });
      continue;
    }
    if (call.tool === SENTINEL_PROVENANCE_NODE_READ) {
      const page = readSentinelProvenanceNodeReference(step.provenanceNodePage);
      if (
        !page || !isDeepStrictEqual(page.args, call.provenance) ||
        step.target !== page.args.node ||
        step.workerProvenanceNodeResult !== result.content ||
        !isDeepStrictEqual(step.goalReceiptRead?.args, page.args) ||
        step.goalReceiptRead?.sha256 !== hash ||
        !readSavedSentinelProvenanceNode(
          result.content,
          page,
          evidenceRevision,
        ) ||
        !sources?.provenanceNode(page, result.content, taskId, nodeId)
      ) return;
      safe.push({
        tool: SENTINEL_PROVENANCE_NODE_READ,
        outcome: "returned",
        target: page.args.node,
        provenanceNodePage: page,
        goalReceiptRead: { args: page.args, sha256: hash },
        workerProvenanceNodeResult: result.content,
      });
      continue;
    }
    const graph = JSON.parse(result.content);
    const linked = step.assignedTarget?.linkedNodeIds;
    if (
      step.assignedTarget?.targetId !== nodeId ||
      step.resultSnapshot?.sha256 !== hash ||
      !Array.isArray(linked) || linked.length > 200 ||
      linked.some((id) =>
        typeof id !== "string" || !id || id.length > 4096 ||
        redactCredentialText(id) !== id
      ) ||
      graph.taskId !== taskId || graph.revision !== evidenceRevision ||
      graph.target?.id !== nodeId || !Array.isArray(graph.linked) ||
      !isDeepStrictEqual(
        graph.linked.flatMap(
          (node: { kind?: string; id?: string } | null) =>
            node?.kind === "evidence" ? [node.id] : [],
        ),
        linked,
      )
    ) return;
    safe.push({
      tool: ASSIGNED_TARGET_CHECKPOINT_TOOL,
      outcome: "returned",
      target: nodeId,
      assignedTarget: { targetId: nodeId, linkedNodeIds: linked },
      resultSnapshot: { sha256: hash, excerpt: "", truncated: true },
    });
  }
  return safe;
}

/** Keep only a validated portable checkpoint for an explicitly held local graph assignment. */
export function retainPortablePausedGraphCheckpoints(
  db: DatabaseSync,
  evidenceRevision: number,
  verifyingArchive = false,
  sources?: PortableWorkerSources,
) {
  const hasTable = (name: string) =>
    !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
    ).get(name);
  const hasWorkflow = hasTable("adaptive_live_workflow_results");
  const clearWorkflow = () => {
    if (hasWorkflow) db.exec("DELETE FROM adaptive_live_workflow_results");
  };
  if (!hasTable("adaptive_worker_progress")) {
    if (hasTable("adaptive_worker_checkpoints")) {
      db.exec("DELETE FROM adaptive_worker_checkpoints");
    }
    clearWorkflow();
    return;
  }
  if (hasTable("adaptive_worker_checkpoints")) {
    const columns = new Set(
      db.prepare("PRAGMA table_info(adaptive_worker_checkpoints)").all()
        .map(({ name }) => name),
    );
    if (
      ![
        "revision",
        "taskId",
        "evidenceRevision",
        "promptSha256",
        "expiresAt",
        "version",
        "checkpoint",
      ].every((name) => columns.has(name))
    ) {
      db.exec(
        "DELETE FROM adaptive_worker_checkpoints; DELETE FROM adaptive_worker_progress",
      );
      clearWorkflow();
      return;
    }
  }
  const valid = new Map<string, {
    revision: string;
    taskId: string;
    progress: SentinelReviewStep[];
    control: string | null;
    workflow?: SentinelGitHubWorkflowReadReceipt;
  }>();
  if (hasTable("adaptive_worker_checkpoints")) {
    const checkpoints = db.prepare(`
      SELECT checkpoint.*, task.nodeId, task.kind, review.attempts,
        (
          SELECT hold.note FROM adaptive_events AS hold
          WHERE hold.revision = task.revision AND hold.taskId = task.id
            AND hold.event IN ('model_review_paused', 'model_review_resumed')
          ORDER BY hold.rowid DESC LIMIT 1
        ) AS savedHold
      FROM adaptive_worker_checkpoints AS checkpoint
      JOIN adaptive_tasks AS task ON task.id = checkpoint.taskId AND task.revision = checkpoint.revision
      JOIN adaptive_model_reviews AS review ON review.taskId = task.id
      WHERE checkpoint.evidenceRevision = ? AND checkpoint.version = 1
        AND checkpoint.expiresAt > ? AND task.kind IN ('trace', 'impact')
        AND task.status = 'completed' AND review.token IS NULL AND review.noteId IS NULL
        AND (SELECT hold.event FROM adaptive_events AS hold
          WHERE hold.revision = task.revision AND hold.taskId = task.id
            AND hold.event IN ('model_review_paused', 'model_review_resumed')
          ORDER BY hold.rowid DESC LIMIT 1) = 'model_review_paused'
    `).all(evidenceRevision, Date.now());
    const originalProgress = checkpoints.length
      ? db.prepare(`
      SELECT steps, controlClaimSha256 FROM adaptive_worker_progress
      WHERE revision = ? AND taskId = ?
    `)
      : undefined;
    for (const row of checkpoints) {
      const { revision, taskId, nodeId, promptSha256, checkpoint, savedHold } =
        row;
      if (
        typeof revision !== "string" || typeof taskId !== "string" ||
        typeof nodeId !== "string" || typeof promptSha256 !== "string" ||
        typeof checkpoint !== "string" || typeof savedHold !== "string" ||
        redactCredentialText(checkpoint) !== checkpoint
      ) continue;
      try {
        const hold = JSON.parse(savedHold);
        const value = JSON.parse(checkpoint);
        const progress = originalProgress?.get(revision, taskId);
        const control = value.controlClaimSha256 ?? null;
        if (
          typeof progress?.steps !== "string" ||
          progress.controlClaimSha256 !== control ||
          (control !== null &&
            (typeof control !== "string" || !/^[a-f0-9]{64}$/.test(control))) ||
          hold.scope?.action !== "pause_assignment" ||
          hold.scope.taskId !== taskId ||
          hold.scope.evidenceRevision !== evidenceRevision ||
          hold.scope.attempt !== Number(row.attempts) + 1 ||
          (value.attempt !== undefined &&
            value.attempt !== hold.scope.attempt) ||
          hold.checkpointSha256 !==
            createHash("sha256").update(checkpoint).digest("hex")
        ) continue;
        const needsWorkflow = value.history.some((
          { tool_calls }: AgentTurnCheckpoint["history"][number],
        ) =>
          tool_calls?.some((call) =>
            portablePausedWorkerRead(call, evidenceRevision)?.tool ===
              WORKFLOW_CHECKPOINT_TOOL
          )
        );
        const workflow = needsWorkflow
          ? portableLiveWorkflowReceipt(
            db,
            revision,
            taskId,
            evidenceRevision,
            control,
          )
          : undefined;
        const branch = value.history.some((
            { tool_calls }: AgentTurnCheckpoint["history"][number],
          ) =>
            tool_calls?.some((call) =>
              portablePausedWorkerRead(call, evidenceRevision)?.tool ===
                SENTINEL_LIVE_BRANCH_PROTECTION
            )
          )
          ? portableBranchCheckpoint(
            db,
            revision,
            evidenceRevision,
            taskId,
            nodeId,
            control,
          )
          : undefined;
        const safeSteps = portablePausedWorkerProgress(
          db,
          value,
          JSON.parse(progress.steps),
          evidenceRevision,
          taskId,
          nodeId,
          sources,
          workflow,
          branch,
        );
        if (!safeSteps) continue;
        const normalized = normalizeWorkerCheckpoint(
          value,
          promptSha256,
          nodeId,
          workflow,
          safeSteps,
          undefined,
          [],
          branch
            ? (tool) =>
              tool === SENTINEL_LIVE_BRANCH_PROTECTION
                ? { id: taskId, args: {}, result: branch.result }
                : undefined
            : undefined,
          undefined,
          true,
        );
        if (
          !normalized ||
          !isDeepStrictEqual({
            ...normalized,
            ...(value.attempt !== undefined && { attempt: value.attempt }),
            ...(control && { controlClaimSha256: control }),
          }, value)
        ) continue;
        valid.set(JSON.stringify([revision, taskId]), {
          revision,
          taskId,
          progress: safeSteps,
          control,
          workflow,
        });
      } catch {
        // Unrecognized or incomplete checkpoints carry no archive authority.
      }
    }
    if (verifyingArchive && valid.size !== checkpoints.length) {
      throw new Error("Invalid archived Sentinel paused worker checkpoint");
    }
    const drop = db.prepare(
      "DELETE FROM adaptive_worker_checkpoints WHERE revision = ? AND taskId = ? AND evidenceRevision = ?",
    );
    for (
      const row of db.prepare(
        "SELECT revision, taskId, evidenceRevision FROM adaptive_worker_checkpoints",
      ).all()
    ) {
      if (
        row.evidenceRevision !== evidenceRevision ||
        !valid.has(JSON.stringify([row.revision, row.taskId]))
      ) {
        drop.run(row.revision, row.taskId, row.evidenceRevision);
      }
    }
  }
  clearWorkflow();
  if (hasWorkflow && [...valid.values()].some(({ workflow }) => workflow)) {
    const insert = db.prepare(`
      INSERT INTO adaptive_live_workflow_results
        (revision, taskId, evidenceRevision, receipt, controlClaimSha256)
      VALUES (?, ?, ?, ?, ?)
    `);
    for (const { revision, taskId, workflow, control } of valid.values()) {
      if (workflow) {
        insert.run(
          revision,
          taskId,
          evidenceRevision,
          JSON.stringify(workflow),
          control,
        );
      }
    }
  }
  db.exec("DELETE FROM adaptive_worker_progress");
  if (!valid.size) return;
  const retain = db.prepare(
    "INSERT INTO adaptive_worker_progress (revision, taskId, steps, controlClaimSha256) VALUES (?, ?, ?, ?)",
  );
  for (const { revision, taskId, progress, control } of valid.values()) {
    retain.run(revision, taskId, JSON.stringify(progress), control);
  }
}

const MAX_PLANNER_RELATED_NODE_IDS = 50;

function validatedPlannerObservationNodeIds(raw: unknown): string[] {
  if (typeof raw !== "string" || raw.length > MAX_OBSERVATION_BYTES) return [];
  const values: unknown = JSON.parse(raw);
  if (!Array.isArray(values)) return [];
  const ids = new Set<string>();
  for (const value of values) {
    if (
      typeof value === "string" && value.length <= 4096 && value.trim() &&
      !value.includes("\x00")
    ) {
      ids.add(value);
      if (ids.size === MAX_PLANNER_RELATED_NODE_IDS) break;
    }
  }
  return [...ids];
}

function savedAssignedTargetEvidenceIds(raw: unknown, nodeId: unknown) {
  if (typeof raw !== "string" || raw.length > MAX_OBSERVATION_BYTES) return [];
  const receipts: unknown = JSON.parse(raw);
  if (!Array.isArray(receipts)) return [];
  const ids = new Set<string>();
  for (const value of receipts) {
    const receipt = readSentinelAssignedTargetReceipt(value, nodeId);
    for (const id of receipt?.linkedNodeIds ?? []) {
      ids.add(id);
      if (ids.size === MAX_PLANNER_RELATED_NODE_IDS) return [...ids];
    }
  }
  return [...ids];
}

function savedGitHubWorkflowReads(raw: unknown, evidenceRevision: number) {
  if (typeof raw !== "string" || raw.length > MAX_OBSERVATION_BYTES) return [];
  const receipts = JSON.parse(raw) as unknown[];
  const retained = new Map<string, SentinelGitHubWorkflowReadReceipt>();
  for (const value of receipts) {
    const receipt = readSentinelGitHubWorkflowReadReceipt(
      value,
      evidenceRevision,
    );
    if (receipt) retained.set(JSON.stringify(receipt), receipt);
  }
  return [...retained.values()];
}
const MAX_REVISION_OBSERVATION_BYTES = 16 * 1024 * 1024;
const taskKinds = [
  "coverage",
  "defense_coverage",
  "impact",
  "trace",
  "exploit",
  "case",
  "incident_correlation",
  "review_finding",
  "report_finding",
  "review_evidence",
  "review_incident",
  "verify_control_coverage",
] as const;
const scopedKinds = new Set<AdaptiveTaskKind>([
  "impact",
  "trace",
  "exploit",
  "review_finding",
  "report_finding",
  "review_evidence",
  "review_incident",
]);

export type AdaptiveTaskKind = typeof taskKinds[number];
export type AdaptiveTaskStatus =
  | "queued"
  | "running"
  | "completed"
  | "failed"
  | "superseded"
  | "cancelled";

export type AdaptiveSourceKind = "worker_result" | "model_review";

export interface AdaptiveUpstreamCitation {
  readonly alertId: string;
  readonly checkId: string;
}

export interface AdaptiveWorkerSource {
  readonly taskId: string;
  readonly kind: AdaptiveSourceKind;
}

export interface AdaptivePeerFindingCitation {
  readonly localAssetId: string;
  readonly sourceCaseId: string;
  readonly sourceAssetId: string;
  readonly sourceFindingId: string;
  readonly snapshotDigest: string;
  readonly mappingSources?: readonly SharedAssetMappingSource[];
}

/** A completed, internal check against a destination evidence revision. */
export interface AdaptivePeerFindingVerification {
  readonly citation: AdaptivePeerFindingCitation;
  readonly verified: boolean;
}

export interface AdaptivePriorAssignedTargetCitation {
  readonly sourceTaskId: string;
  readonly evidenceRevision: number;
  readonly targetId: string;
  readonly stepIndex: number;
}

export interface AdaptiveCarriedAssignedTargetCitation {
  readonly carrierTaskId: string;
  readonly citation: AdaptivePriorAssignedTargetCitation;
}

export type AdaptiveCommittedObservationCitation = NonNullable<
  SentinelReviewStep["intermediateWorkflowObservation"]
>;

export interface AdaptiveFindingFollowup {
  readonly findingId: string;
  readonly sourceTaskId?: string;
  readonly sourceAnalystSha256?: string;
  readonly evidenceId: string;
  readonly sourceRevision: number;
  readonly assignedRevision: number;
  readonly snapshotDigest: string;
  readonly reportVersion: number;
  readonly note: string;
  readonly nativeRepositoryVisibility?:
    SentinelRepositoryVisibilityRecheckBinding;
  /** Exact completion and constraints reviewed for an assignment-only admission. */
  readonly completedAssessmentSha256?: string;
}

export interface SentinelQueuedCancellation {
  readonly requestId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly taskId: string;
  readonly reason: string;
  readonly stoppedAttempt?: number;
}

export interface SentinelQueuedCancellationReceipt
  extends SentinelQueuedCancellation {
  readonly adaptiveRevision: string;
  readonly affectedTaskIds: readonly string[];
  readonly at: string;
}

export interface AdaptiveRecheckBaseline {
  readonly reportVersion: number;
  readonly evidenceVersion: string;
  readonly constraintsDigest: string | null;
}

/** A retained fact or finding frozen by reviewed assignment admission. */
export type AdaptiveReviewedAssignmentSource =
  & {
    readonly id: string;
    readonly evidenceRevision: number;
    readonly digest: string;
    readonly sourceStepIndex?: number;
    readonly executionEvidenceId?: string;
    readonly contextOnly?: true;
  }
  & (
    | { readonly taskId: string; readonly analyst?: never }
    | { readonly analyst: SentinelFindingAnalyst; readonly taskId?: never }
  );

export interface AdaptivePlannerRound {
  readonly cancelledTaskRequestId?: string;
  readonly stoppedRetry?: {
    readonly sourceTaskId: string;
    readonly stopRequestId: string;
  };
  readonly sourceEvidence?: readonly AdaptiveReviewedAssignmentSource[];
  readonly assignmentQuestion?: {
    readonly requestId: string;
    readonly sha256: string;
  };
  readonly findingFollowup?: AdaptiveFindingFollowup;
  readonly peerWorkerReview?: SentinelPeerWorkerReviewReference;
  readonly workerNarrativeId?: string;
  readonly repositoryVisibility?: SentinelRepositoryVisibilityReference;
  readonly passingRecheckId?: string;
  readonly passingRecheckForFindingId?: string;
  readonly recheckFindingId?: string;
  readonly recheckNote?: string;
  readonly recheckBaseline?: AdaptiveRecheckBaseline;
  readonly graphFactId?: string;
  readonly graphFactOnly?: true;
  readonly graphRelationship?: SentinelGraphFactRequirement;
  readonly identity: string;
  readonly committedObservation?: AdaptiveCommittedObservationCitation;
  readonly futureWorkflowOutcome?: SentinelFutureWorkflowOutcome;
  readonly requiredWorkflowOutcome?: "success" | "failure";
  readonly githubWorkflowCitation?: {
    readonly sourceTaskId: string;
    readonly resultSha256: string;
  };
  readonly attempt: number;
  readonly hintId?: number;
  readonly sourceKind?: AdaptiveSourceKind;
  readonly workerSources?: readonly AdaptiveWorkerSource[];
  readonly upstreamCheckId?: string;
  readonly upstreamCitations?: readonly AdaptiveUpstreamCitation[];
  readonly peerFindingCitations?: readonly AdaptivePeerFindingCitation[];
  readonly priorAssignedTargetCitations?:
    readonly AdaptivePriorAssignedTargetCitation[];
  readonly carriedAssignedTargetCitations?:
    readonly AdaptiveCarriedAssignedTargetCitation[];
}

export interface AdaptivePlannerConstraintProof {
  readonly version: number;
  readonly digest: string;
}

/** Exact bounded inputs included in the rendered request for one attempt. */
export interface AdaptivePlannerInputManifest {
  readonly promptSha256: string;
  readonly operatingConstraints?: AdaptivePlannerConstraintProof;
  readonly hintIds: readonly number[];
  readonly findingReviewIds: readonly number[];
  readonly incidentReviewIds: readonly number[];
  readonly incidentCandidateIds: readonly string[];
  readonly investigationIds: readonly string[];
  readonly inventoryNodeIds: readonly string[];
  readonly workerObservations: readonly {
    readonly taskId: string;
    readonly workerResult: boolean;
    readonly modelReviewSummary: boolean;
    readonly modelReviewRelatedNodeIds?: readonly string[];
    readonly priorAssignedTargetCitations?:
      readonly AdaptivePriorAssignedTargetCitation[];
  }[];
  readonly upstreamCheckIds?: readonly string[];
  readonly graphFactIds?: readonly string[];
  readonly findingRecheckIds?: readonly string[];
  readonly committedObservationIds?: readonly string[];
  readonly coldDigestIds?: readonly string[];
}

/** Metadata from one completed tool call in a dispatched planner attempt. */
export interface AdaptivePlannerRead {
  readonly peerWorkerReview?: SentinelPeerWorkerReviewReference;
  readonly graphOverviewProjection?:
    SentinelReviewStep["graphOverviewProjection"];
  readonly plannerCoverageResult?: SentinelReviewStep["plannerCoverageResult"];
  readonly plannerDigestResult?: SentinelReviewStep["plannerDigestResult"];
  readonly sharedAssetLinksPage?: string;
  readonly intermediateWorkflowPage?:
    SentinelReviewStep["intermediateWorkflowPage"];
  readonly intermediateWorkflowObservation?:
    SentinelReviewStep["intermediateWorkflowObservation"];
  readonly discoveryPage?: SentinelReviewStep["discoveryPage"];
  readonly sharedAssetDiscovery?: SentinelReviewStep["sharedAssetDiscovery"];
  readonly findingPage?: SentinelReviewStep["findingPage"];
  readonly graphFactPage?: SentinelReviewStep["graphFactPage"];
  readonly trafficLinks?: SentinelReviewStep["trafficLinks"];
  readonly linkedTrafficPayload?: SentinelReviewStep["linkedTrafficPayload"];
  readonly trafficRead?: SentinelReviewStep["trafficRead"];
  readonly trafficSearch?: SentinelReviewStep["trafficSearch"];
  readonly trafficSearchPage?: SentinelReviewStep["trafficSearchPage"];
  readonly caseHintFirstId?: SentinelReviewStep["caseHintFirstId"];
  readonly goalStateProjection?: SentinelReviewStep["goalStateProjection"];
  readonly plannerProvenancePath?: string;
  readonly plannerProvenanceNodeResult?: string;
  readonly provenanceSearchResult?: string;
  readonly plannerDefenseContainment?: boolean | null;
  readonly provenanceSearchPage?: SentinelReviewStep["provenanceSearchPage"];
  readonly provenanceNodePage?: SentinelReviewStep["provenanceNodePage"];
  readonly taskObservationPage?: SentinelReviewStep["taskObservationPage"];
  readonly observationSearch?: SentinelReviewStep["observationSearch"];
  readonly workerTracePage?: SentinelReviewStep["workerTracePage"];
  readonly goalReceiptRead?: SentinelReviewStep["goalReceiptRead"];
  readonly recheckFindingIds?: readonly string[];
  readonly tool: string;
  readonly outcome: "returned" | "error";
  readonly target?: string;
  readonly resultSha256?: string;
  readonly sourceSnapshots?: SentinelReviewStep["sourceSnapshots"];
  readonly aliasMapping?: SentinelReviewStep["aliasMapping"];
}

export interface AdaptiveTaskRequest {
  readonly passingRecheckId?: string;
  readonly passingRecheckForFindingId?: string;
  readonly recheckFindingId?: string;
  readonly kind: AdaptiveTaskKind;
  readonly nodeId?: string;
  readonly depth?: number;
  readonly prerequisites?: readonly string[];
  readonly reason?: string;
  readonly plannerRound?: AdaptivePlannerRound;
  readonly carriedFrom?: string;
  readonly revalidatedPeerFindingCitations?:
    readonly AdaptivePeerFindingCitation[];
  readonly revalidatedAssignedTargetCitations?:
    readonly AdaptivePriorAssignedTargetCitation[];
  readonly carriedAssignedTargetCitations?:
    readonly AdaptiveCarriedAssignedTargetCitation[];
  readonly reviewedFrom?: string;
  readonly reopened?: boolean;
  readonly reuseObservation?: boolean;
  readonly removedEvidenceIds?: readonly string[];
  readonly evidenceIds?: readonly string[];
}

interface PlannerQueueChanges {
  readonly priorities?: readonly string[];
  readonly retirements?: readonly { id: string; reason: string }[];
}

export interface AdaptiveTask extends AdaptiveTaskRequest {
  readonly id: string;
  readonly revision: string;
  readonly prerequisites: readonly string[];
  readonly evidenceIds: readonly string[];
  readonly status: AdaptiveTaskStatus;
  readonly attempts: number;
  readonly prioritized?: boolean;
  readonly plannerPriority?: number;
  readonly operatorPriority?: number;
  readonly retirementReason?: string;
  readonly dependencyRecommendation?: {
    readonly id: string;
    readonly prerequisites: readonly string[];
    readonly reason: string;
    readonly size?: number;
    readonly queueOnly?: boolean;
    readonly affectedOnly?: boolean;
    readonly planningIdentity?: string;
    readonly queueChanges?: PlannerQueueChanges;
    readonly citations?: readonly AdaptiveTaskRequest[];
    readonly additions?:
      readonly (AdaptiveTaskRequest & { readonly id: string })[];
  };
  readonly observation?: unknown;
  readonly factSatisfaction?: AdaptiveFactSatisfaction;
  readonly leaseExpiresAt?: string;
}

/** Normalize asset references carried by a reviewed operator hint. */
export function normalizeSentinelHintAssets(
  value: unknown,
): string[] | undefined {
  if (
    !Array.isArray(value) || !value.length || value.length > 4 ||
    new Set(value).size !== value.length ||
    value.some((id) =>
      typeof id !== "string" || !id.trim() ||
      id.length > 100 || id.includes("\0")
    )
  ) return;
  return [...value].sort();
}

export interface AdaptiveGraphRetryScope {
  readonly requestId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly adaptiveRevision: string;
  readonly taskIds: readonly string[];
}

export interface AdaptiveGraphRetryReceipt extends AdaptiveGraphRetryScope {
  readonly recordedAt: string;
  readonly tasks: readonly AdaptiveGraphRetryTask[];
  readonly constraintsVersion: number;
  readonly paused: boolean;
}

export interface AdaptiveAnalystObservation {
  readonly evidenceId: string;
  readonly confidence: "observed" | "inferred";
  readonly sourceSha256: string;
}

function readAnalystObservation(
  value: unknown,
): AdaptiveAnalystObservation | undefined {
  if (!value || typeof value !== "object") return;
  const { evidenceId, confidence, sourceSha256 } = value as Record<
    string,
    unknown
  >;
  if (
    typeof evidenceId !== "string" || !evidenceId.trim() ||
    evidenceId.length > 256 || evidenceId.includes("\0") ||
    (confidence !== "observed" && confidence !== "inferred") ||
    typeof sourceSha256 !== "string" || !/^[a-f0-9]{64}$/.test(sourceSha256)
  ) return;
  return { evidenceId, confidence, sourceSha256 };
}

export interface AdaptiveOperatorHintSelection {
  readonly note: string;
  readonly assetIds?: readonly string[];
  readonly trafficReference?: SentinelHintTrafficSelection;
  readonly analystObservation?: AdaptiveAnalystObservation;
}

export interface AdaptiveOperatorHintBatch {
  readonly requestId: string;
  readonly runId: string;
  readonly revision: number;
  readonly hints: readonly AdaptiveOperatorHintSelection[];
}

export interface AdaptiveOperatorHintBatchReceipt {
  readonly requestId: string;
  readonly runId: string;
  readonly revision: number;
  readonly hintIds: readonly number[];
}

export interface AdaptiveGraphRetryTask {
  readonly id: string;
  readonly kind: "trace" | "impact";
  readonly nodeId: string;
  readonly attempts: number;
  readonly prerequisites: readonly string[];
}

export function selectAdaptiveGraphRetries(
  tasks: readonly AdaptiveTask[],
  ids: readonly string[],
): AdaptiveGraphRetryTask[] | undefined {
  if (!ids.length || ids.length > 8 || new Set(ids).size !== ids.length) return;
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const selected: AdaptiveGraphRetryTask[] = [];
  for (const id of ids) {
    const task = byId.get(id);
    if (
      !task || task.status !== "failed" || !task.nodeId ||
      (task.kind !== "trace" && task.kind !== "impact") ||
      task.attempts >= MAX_ADAPTIVE_TASK_ATTEMPTS ||
      task.plannerRound || task.carriedFrom || task.reviewedFrom ||
      task.evidenceIds.length ||
      task.prerequisites.some((parent) =>
        byId.get(parent)?.status !== "completed"
      )
    ) return;
    selected.push({
      id,
      kind: task.kind,
      nodeId: task.nodeId,
      attempts: task.attempts,
      prerequisites: task.prerequisites,
    });
  }
  return selected;
}

export interface AdaptiveFactSatisfaction {
  readonly sourceTaskId: string;
  readonly sourceObservationSha256: string;
  readonly graphFactId?: string;
  readonly findingRecheckId?: string;
  readonly protectedRepositoryVerdict?: SentinelRepositoryVisibilityReference;
  readonly workflowObservationId?: string;
  readonly evidenceRevision?: number;
  readonly checkedAt?: string;
}

export interface SentinelWorkerHold {
  readonly action: "pause_assignment" | "resume_assignment";
  readonly requestId: string;
  readonly taskId: string;
  readonly evidenceRevision: number;
  readonly attempt: number;
}

export type SentinelWorkerControlReceipt = AssignmentControlReceipt;

/** A committed intermediate workflow fact, independent of review completion. */
export interface AdaptiveWorkflowObservation {
  readonly id: string;
  readonly taskId: string;
  readonly targetId: string;
  readonly evidenceRevision: number;
  readonly stepIndex: number;
  readonly receipt: SentinelGitHubWorkflowReadReceipt;
}

export interface SentinelFutureWorkflowOutcome {
  readonly repository: string;
  readonly workflowId: number;
  readonly outcome: "success" | "failure";
}

export function parseSentinelFutureWorkflowOutcome(
  value: unknown,
): SentinelFutureWorkflowOutcome | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { repository, workflowId, outcome } = value as Record<string, unknown>;
  if (
    typeof repository !== "string" ||
    !/^[a-zA-Z0-9_.-]{1,100}\/[a-zA-Z0-9_.-]{1,100}$/.test(repository) ||
    typeof workflowId !== "number" || !Number.isSafeInteger(workflowId) ||
    workflowId <= 0 || (outcome !== "success" && outcome !== "failure")
  ) return;
  return { repository, workflowId, outcome };
}

export function futureWorkflowOutcomeMatches(
  selector: SentinelFutureWorkflowOutcome,
  observation: AdaptiveWorkflowObservation,
): boolean {
  return selector.repository === observation.receipt.repository &&
    selector.workflowId === observation.receipt.workflowId &&
    workflowObservationMatchesOutcome(observation, selector.outcome);
}

export function workflowObservationMatchesOutcome(
  observation: AdaptiveWorkflowObservation,
  outcome: "success" | "failure",
): boolean {
  const [run] = observation.receipt.runs;
  return observation.receipt.runs.length === 1 && run?.status === "completed" &&
    run.conclusion === outcome && run.repositoryId !== undefined &&
    createHash("sha256").update(JSON.stringify(observation.receipt.runs))
        .digest("hex") === observation.receipt.resultSha256;
}

export function taskWorkerSources(
  task: Pick<AdaptiveTask, "reviewedFrom" | "plannerRound">,
): readonly AdaptiveWorkerSource[] {
  return task.plannerRound?.workerSources ?? (task.reviewedFrom
    ? [{
      taskId: task.reviewedFrom,
      kind: task.plannerRound
        ? task.plannerRound.sourceKind ?? "worker_result"
        : "model_review",
    }]
    : []);
}

/** Exclude connector-backed reviewer text from generic history and planner inputs. */
function protectedReviewSql(task: "t" | "task") {
  return `(
    EXISTS (
      SELECT 1 FROM json_each(${task}.plannerRound, '$.sourceEvidence') AS source
      WHERE json_type(source.value, '$.executionEvidenceId') = 'text'
    ) OR EXISTS (
      SELECT 1 FROM json_each(${task}.prerequisites) AS prerequisite
      JOIN adaptive_tasks AS upstream ON upstream.id = prerequisite.value
        AND upstream.revision = ${task}.revision
      JOIN json_each(upstream.plannerRound, '$.sourceEvidence') AS source
      WHERE json_type(source.value, '$.executionEvidenceId') = 'text'
        AND (
          EXISTS (
            SELECT 1 FROM json_each(${task}.plannerRound, '$.workerSources') AS citation
            WHERE json_extract(citation.value, '$.taskId') = upstream.id
              AND json_extract(citation.value, '$.kind') = 'model_review'
          ) OR (
            json_type(${task}.plannerRound, '$.workerSources') IS NULL
            AND ${task}.reviewedFrom = upstream.id
            AND (${task}.plannerRound IS NULL
              OR json_extract(${task}.plannerRound, '$.sourceKind') = 'model_review')
          )
        )
    )
  )`;
}

/** A single trace can only stand in for work whose cited evidence it covers. */
export function canReuseCommittedTrace(
  task: Pick<AdaptiveTask, "plannerRound" | "reviewedFrom">,
  sourceTaskId: string,
): boolean {
  const round = task.plannerRound;
  return !(
    round?.futureWorkflowOutcome || round?.recheckFindingId ||
    round?.passingRecheckId ||
    round?.passingRecheckForFindingId || round?.graphFactOnly ||
    round?.peerFindingCitations?.length ||
    round?.priorAssignedTargetCitations?.length ||
    round?.carriedAssignedTargetCitations?.length ||
    round?.upstreamCheckId || round?.upstreamCitations?.length ||
    round?.committedObservation || round?.githubWorkflowCitation ||
    round?.graphFactId
  ) && taskWorkerSources(task).every(({ kind, taskId }) =>
    kind === "worker_result" && taskId === sourceTaskId
  );
}

export function taskUpstreamCitations(
  task: Pick<AdaptiveTask, "plannerRound" | "evidenceIds">,
): readonly AdaptiveUpstreamCitation[] {
  const round = task.plannerRound;
  if (round?.upstreamCitations) return round.upstreamCitations;
  const checkId = round?.upstreamCheckId;
  return checkId
    ? task.evidenceIds.filter((id) => id.startsWith("case-alert:"))
      .map((alertId) => ({ alertId, checkId }))
    : [];
}

export function roundWithUpstreamCitations(
  round: AdaptivePlannerRound,
  citations: readonly AdaptiveUpstreamCitation[],
): AdaptivePlannerRound {
  const check = citations[0]?.checkId;
  return {
    ...round,
    upstreamCheckId: citations.every(({ checkId }) => check === checkId)
      ? check
      : undefined,
    upstreamCitations: citations.length ? citations : undefined,
  };
}

export interface AdaptiveDependencyApprovalReceipt {
  readonly _classification: "INTERNAL";
  readonly proposalId: string;
  readonly planningIdentity: string | null;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly adaptiveRevision: string;
  readonly changes: readonly {
    readonly taskId: string;
    readonly before: readonly string[];
    readonly after: readonly string[];
  }[];
  readonly affected: readonly {
    readonly taskId: string;
    readonly prerequisites: readonly string[];
  }[];
}

/** Older applied events stored a plain-text reason. */
function dependencyApprovalNote(event: string, note: string | null) {
  if (
    event !== "dependency_change_applied" || !note?.startsWith("{") ||
    note.length <= MAX_DEPENDENCY_REASON_CHARS ||
    note.length > MAX_SENTINEL_DEPENDENCY_CONFIRMATION_CHARS
  ) return { note };
  try {
    const { note: reason, dependencyApproval } = JSON.parse(note);
    const approval = dependencyApproval as
      | AdaptiveDependencyApprovalReceipt
      | undefined;
    if (
      typeof reason === "string" &&
      reason.length <= MAX_DEPENDENCY_REASON_CHARS &&
      approval?._classification === "INTERNAL" &&
      typeof approval.proposalId === "string" &&
      (approval.planningIdentity === null ||
        typeof approval.planningIdentity === "string") &&
      typeof approval.runId === "string" &&
      Number.isSafeInteger(approval.evidenceRevision) &&
      approval.evidenceRevision > 0 &&
      revisionKey(approval.adaptiveRevision) &&
      Array.isArray(approval.changes) && approval.changes.length > 0 &&
      Array.isArray(approval.affected)
    ) {
      const validPrerequisites = (ids: unknown) =>
        Array.isArray(ids) && ids.every((id) => Boolean(taskId(id)));
      if (
        approval.changes.every((change) =>
          change && taskId(change.taskId) &&
          validPrerequisites(change.before) && validPrerequisites(change.after)
        ) &&
        approval.affected.every((task) =>
          task && taskId(task.taskId) && validPrerequisites(task.prerequisites)
        )
      ) {
        return {
          note: reason,
          dependencyApproval: {
            _classification: approval._classification,
            proposalId: approval.proposalId,
            planningIdentity: approval.planningIdentity,
            runId: approval.runId,
            evidenceRevision: approval.evidenceRevision,
            adaptiveRevision: approval.adaptiveRevision,
            changes: approval.changes.map(({ taskId, before, after }) => ({
              taskId,
              before,
              after,
            })),
            affected: approval.affected.map(({ taskId, prerequisites }) => ({
              taskId,
              prerequisites,
            })),
          },
        };
      }
    }
    return {
      note: typeof reason === "string" &&
          reason.length <= MAX_DEPENDENCY_REASON_CHARS
        ? reason
        : null,
    };
  } catch {
    return { note: null };
  }
}

export interface AdaptiveTaskEvent {
  readonly revision: string;
  readonly taskId: string;
  readonly event: string;
  readonly attempt: number;
  readonly at: string;
  readonly note: string | null;
  readonly removedEvidenceIds?: readonly string[];
  readonly dependencyApproval?: AdaptiveDependencyApprovalReceipt;
}

export interface AdaptiveTaskNote {
  readonly steps?: readonly SentinelReviewStep[];
  readonly revision: string;
  readonly taskId: string | null;
  readonly note: string;
  readonly at: string;
}

type RelationshipTaskIdentity = Pick<
  AdaptivePlannerRound,
  | "sourceEvidence"
  | "peerWorkerReview"
  | "workerNarrativeId"
  | "repositoryVisibility"
  | "graphFactOnly"
  | "graphFactId"
  | "graphRelationship"
  | "recheckFindingId"
  | "passingRecheckId"
  | "passingRecheckForFindingId"
  | "requiredWorkflowOutcome"
  | "futureWorkflowOutcome"
  | "committedObservation"
>;
type TaskIdentity =
  & Pick<AdaptiveTaskRequest, "kind" | "nodeId" | "depth" | "evidenceIds">
  & RelationshipTaskIdentity
  & { plannerRound?: Partial<AdaptivePlannerRound> };
type Row = NonNullable<ReturnType<ReturnType<DatabaseSync["prepare"]>["get"]>>;

function revisionKey(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z\d._:-]{1,224}$/.test(value)) {
    throw new Error("Invalid Sentinel adaptive evidence revision");
  }
  return value;
}

function boundedText(value: unknown, field: string, maxLength: number): string {
  if (
    typeof value !== "string" || !value.trim() || value.length > maxLength ||
    value.includes("\x00")
  ) {
    throw new Error(`Invalid Sentinel adaptive ${field}`);
  }
  return value;
}

function optionalText(value: unknown, field: string, maxLength: number) {
  return value === undefined ? undefined : boundedText(value, field, maxLength);
}

const MAX_PLANNER_READS = 32;

function normalizePlannerRead(read: AdaptivePlannerRead): AdaptivePlannerRead {
  if (
    !read || typeof read.tool !== "string" ||
    !/^sentinel_[a-z0-9_]{1,63}$/.test(read.tool) ||
    (read.outcome !== "returned" && read.outcome !== "error")
  ) throw new Error("Invalid Sentinel planner read");
  if (read.outcome === "error") return { tool: read.tool, outcome: "error" };
  if (
    read.resultSha256 !== undefined &&
    (typeof read.resultSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(read.resultSha256))
  ) throw new Error("Invalid Sentinel planner read digest");
  const target = optionalText(read.target, "planner read target", 4096);
  const peerWorkerReview = parseSentinelPeerWorkerReview(read.peerWorkerReview);
  if (
    read.peerWorkerReview !== undefined && (
      read.tool !== "sentinel_shared_worker_review" || !peerWorkerReview ||
      !read.resultSha256
    )
  ) throw new Error("Invalid scoped planner worker review read");
  if (
    read.sourceSnapshots !== undefined &&
    (!Array.isArray(read.sourceSnapshots) || read.sourceSnapshots.length > 32)
  ) throw new Error("Invalid Sentinel planner read sources");
  const sourceSnapshots = read.sourceSnapshots?.map((source) => {
    if (
      !source || typeof source.caseId !== "string" ||
      !isSentinelCaseId(source.caseId) ||
      typeof source.snapshotDigest !== "string" ||
      !/^[a-f0-9]{64}$/.test(source.snapshotDigest)
    ) throw new Error("Invalid Sentinel planner read source");
    const assetId = optionalText(source.assetId, "planner source asset", 4096);
    return {
      caseId: source.caseId,
      snapshotDigest: source.snapshotDigest,
      ...(assetId !== undefined && { assetId }),
    };
  });
  const inventory = read.plannerCoverageResult;
  const inventoryPage = inventory && read.tool === "sentinel_case_inventory" &&
    readSentinelPlannerInventoryResult(inventory.args, inventory.text);
  if (
    inventory &&
    (!inventoryPage ||
      createHash("sha256").update(inventory.text).digest("hex") !==
        inventory.sha256)
  ) {
    throw new Error("Invalid Sentinel planner inventory result");
  }
  const digestResult = read.plannerDigestResult;
  const digestArgs = digestResult && typeof digestResult.text === "string"
    ? readSentinelPlannerDigestResult(
      read.tool,
      digestResult.args,
      digestResult.text,
    )
    : undefined;
  if (
    digestResult &&
    (!digestArgs ||
      createHash("sha256").update(digestResult.text).digest("hex") !==
        digestResult.sha256)
  ) {
    throw new Error("Invalid Sentinel planner evidence digest result");
  }
  const linkedTrafficPayload = sentinelLinkedTrafficPayloadReference(
    read.linkedTrafficPayload,
  );
  if (
    read.linkedTrafficPayload !== undefined &&
    (read.tool !== SENTINEL_TRAFFIC_LINKS || !linkedTrafficPayload ||
      read.trafficLinks !== undefined)
  ) throw new Error("Invalid Sentinel planner linked traffic payload");
  const trafficLinks = sentinelTrafficLinkPageReference(read.trafficLinks);
  if (
    read.trafficLinks !== undefined &&
    (read.tool !== SENTINEL_TRAFFIC_LINKS || !trafficLinks)
  ) {
    throw new Error("Invalid Sentinel planner traffic link page");
  }
  const traffic = read.trafficRead;
  const trafficArgs = traffic && sentinelTrafficReadArgs({
    revision: traffic.revision,
    evidenceId: traffic.evidenceId,
    digest: traffic.digest,
  });
  const search = read.trafficSearch;
  const searchArgs = search && sentinelTrafficSearchArgs(search.args);
  const trafficPage = sentinelTrafficPageReference(read.trafficSearchPage);
  if (
    (traffic && (read.tool !== SENTINEL_TRAFFIC_READ || !trafficArgs ||
      !/^(?:har|dns):evidence:[a-f0-9]{64}$/.test(trafficArgs.evidenceId) ||
      !/^[a-f0-9]{64}$/.test(traffic.sha256))) ||
    ((search || read.trafficSearchPage !== undefined) &&
      (read.tool !== SENTINEL_TRAFFIC_SEARCH || !search || !searchArgs ||
        !trafficPage || trafficPage.sha256 !== search.sha256 ||
        trafficPage.revision !== searchArgs.revision ||
        redactCredentialText(JSON.stringify(searchArgs)) !==
          JSON.stringify(searchArgs)))
  ) throw new Error("Invalid Sentinel planner traffic receipt");
  const receipt = read.goalReceiptRead;
  const args = receipt &&
    sentinelGoalReceiptReadArguments(read.tool, receipt.args);
  const provenanceSearchPage = readSentinelProvenanceSearchReference(
    read.provenanceSearchPage,
  );
  const provenanceNodePage = readSentinelProvenanceNodeReference(
    read.provenanceNodePage,
  );
  if (
    (read.provenanceSearchPage !== undefined &&
      (read.tool !== "sentinel_provenance_search" || !provenanceSearchPage ||
        !isDeepStrictEqual(provenanceSearchPage.args, args) ||
        provenanceSearchPage.sha256 !== receipt?.sha256)) ||
    (read.provenanceNodePage !== undefined &&
      (read.tool !== "sentinel_provenance_node" || !provenanceNodePage ||
        target !== provenanceNodePage.args.node ||
        !isDeepStrictEqual(provenanceNodePage.args, args) ||
        provenanceNodePage.sha256 !== receipt?.sha256))
  ) throw new Error("Invalid Sentinel planner provenance page");
  const provenanceSearchResult = provenanceSearchPage &&
    readSavedSentinelProvenanceSearch(
      read.provenanceSearchResult,
      provenanceSearchPage,
    );
  if (read.provenanceSearchResult !== undefined && !provenanceSearchResult) {
    throw new Error("Invalid Sentinel planner provenance search result");
  }
  const plannerProvenanceNodeResult = provenanceNodePage &&
    readSavedSentinelProvenanceNode(
      read.plannerProvenanceNodeResult,
      provenanceNodePage,
    );
  if (
    read.plannerProvenanceNodeResult !== undefined &&
    !plannerProvenanceNodeResult
  ) {
    throw new Error("Invalid Sentinel planner provenance node result");
  }
  const observationSearch = readSentinelObservationSearchReference(
    read.observationSearch,
  );
  const workerTracePage = readSentinelWorkerTracePageReference(
    read.workerTracePage,
  );
  if (
    (read.observationSearch !== undefined &&
      (read.tool !== "sentinel_worker_observation" || !observationSearch ||
        !isDeepStrictEqual(observationSearch.args, args) ||
        observationSearch.sha256 !== receipt?.sha256)) ||
    (read.workerTracePage !== undefined &&
      (read.tool !== "sentinel_worker_trace_search" || !workerTracePage ||
        !isDeepStrictEqual(workerTracePage.args, args) ||
        workerTracePage.sha256 !== receipt?.sha256))
  ) throw new Error("Invalid Sentinel planner worker search page");
  const taskObservationPage = readSentinelTaskObservationPageReference(
    read.taskObservationPage,
  );
  if (
    read.taskObservationPage !== undefined && (
      read.tool !== "sentinel_worker_observation" || !taskObservationPage ||
      taskObservationPage.task !== args?.task ||
      taskObservationPage.task !== target ||
      taskObservationPage.offset !== (args.offset ?? 0) ||
      taskObservationPage.sha256 !== receipt?.sha256
    )
  ) throw new Error("Invalid Sentinel planner task observation page");
  const goalStateProjection = readSentinelGoalStateProjection(
    read.goalStateProjection,
  );
  const first = read.caseHintFirstId;
  if (
    read.goalStateProjection !== undefined &&
    (read.tool !== "sentinel_goal_state" || !goalStateProjection || !args ||
      !receipt)
  ) throw new Error("Invalid Sentinel planner goal state");
  if (
    first !== undefined && (
      read.tool !== "sentinel_case_hints" || !args || !receipt ||
      (first !== null &&
        (typeof first !== "number" || !Number.isSafeInteger(first + 1) ||
          first < 1 || (args.before !== undefined && first >= args.before)))
    )
  ) throw new Error("Invalid Sentinel planner hint cursor");
  const containment = read.plannerDefenseContainment;
  if (
    containment !== undefined && (read.tool !== "sentinel_defense" ||
      !receipt || (containment !== null && typeof containment !== "boolean"))
  ) throw new Error("Invalid Sentinel planner defense configuration");
  const workflowPage = sentinelIntermediateWorkflowPageReference(
    read.intermediateWorkflowPage,
  );
  if (
    read.intermediateWorkflowPage !== undefined && (
      read.tool !== "sentinel_intermediate_workflow_observation" ||
      !workflowPage ||
      !receipt || !isDeepStrictEqual(workflowPage.args, args) ||
      workflowPage.sha256 !== receipt.sha256
    )
  ) throw new Error("Invalid Sentinel planner workflow observation page");
  const graphOverviewProjection = readSentinelGraphOverviewProjection(
    read.graphOverviewProjection,
    args?.revision,
  );
  if (
    read.graphOverviewProjection !== undefined && (
      read.tool !== "sentinel_graph_overview" || !receipt ||
      !graphOverviewProjection ||
      createHash("sha256").update(JSON.stringify(graphOverviewProjection))
          .digest("hex") !== receipt.sha256
    )
  ) throw new Error("Invalid Sentinel planner graph overview");
  const workflow = read.intermediateWorkflowObservation;
  if (
    workflow && (read.tool !== "sentinel_intermediate_workflow_observation" ||
      !receipt || args?.id !== workflow.observationId ||
      target !== workflow.observationId ||
      !/^workflow-observation:[a-f0-9]{64}$/.test(workflow.observationId) ||
      !/^adaptive:[a-f0-9]{64}$/.test(workflow.sourceTaskId) ||
      typeof workflow.sourceStepIndex !== "number" ||
      !Number.isSafeInteger(workflow.sourceStepIndex) ||
      workflow.sourceStepIndex < 0 ||
      workflow.sourceStepIndex >= 16 ||
      !optionalText(workflow.targetId, "workflow target", 4096) ||
      !Number.isSafeInteger(workflow.evidenceRevision) ||
      workflow.evidenceRevision < 1 ||
      !/^[a-f0-9]{64}$/.test(workflow.resultSha256))
  ) throw new Error("Invalid Sentinel planner workflow observation");
  const discoveryPage = readSentinelDiscoveryPageReference(read.discoveryPage);
  if (
    read.discoveryPage !== undefined &&
    (read.tool !== "sentinel_shared_asset_discoveries" ||
      !discoveryPage || !args || args.id !== undefined ||
      args.after !== discoveryPage.after ||
      discoveryPage.sha256 !== receipt?.sha256)
  ) throw new Error("Invalid Sentinel planner discovery page");
  const discovery = read.sharedAssetDiscovery;
  if (
    discovery && (read.tool !== "sentinel_shared_asset_discoveries" ||
      !receipt || args?.id !== discovery.id || target !== discovery.id ||
      !/^asset-discovery:[a-f0-9]{64}$/.test(discovery.id) ||
      !Number.isSafeInteger(discovery.version) ||
      (discovery.version ?? 0) < 2 ||
      !isSentinelCaseId(discovery.sourceCaseId) ||
      !/^adaptive:[a-f0-9]{64}$/.test(discovery.taskId) ||
      !Number.isSafeInteger(discovery.evidenceRevision) ||
      discovery.evidenceRevision < 1 ||
      !/^[a-f0-9]{64}$/.test(discovery.sourceDigest) ||
      !optionalText(discovery.evidenceId, "discovery evidence ID", 4096))
  ) throw new Error("Invalid Sentinel planner discovery receipt");
  const findingPage = readSentinelFindingPageReference(read.findingPage);
  if (
    read.findingPage !== undefined &&
    (read.tool !== "sentinel_worker_findings" || !findingPage ||
      !isDeepStrictEqual(findingPage.args, args) ||
      findingPage.sha256 !== receipt?.sha256)
  ) throw new Error("Invalid Sentinel planner finding page");
  const graphFactPage = readSentinelGraphFactPageReference(read.graphFactPage);
  if (
    read.graphFactPage !== undefined && (read.tool !== "sentinel_graph_facts" ||
      !graphFactPage || !args || args.id !== undefined ||
      graphFactPage.offset !== (args.offset ?? 0) ||
      (graphFactPage.nextCursor === undefined) !==
        (args.cursor === undefined) ||
      graphFactPage.sha256 !== receipt?.sha256)
  ) throw new Error("Invalid Sentinel planner graph fact page");
  const provenancePath = read.plannerProvenancePath;
  if (
    provenancePath !== undefined && (
      !args || !receipt || read.tool !== "sentinel_path" ||
      args.to !== target ||
      typeof provenancePath !== "string" ||
      !parseSavedPlannerProvenancePath(provenancePath, args) ||
      createHash("sha256").update(provenancePath).digest("hex") !==
        receipt.sha256
    )
  ) throw new Error("Invalid Sentinel planner provenance path");
  if (
    receipt && (!args || !/^[a-f0-9]{64}$/.test(receipt.sha256) ||
      ![
          "sentinel_shared_asset_links",
          "sentinel_shared_topology_source",
          "sentinel_shared_finding_source",
          "sentinel_case_execution_evidence",
          "sentinel_incident_alerts",
          "sentinel_graph_facts",
          "sentinel_graph_overview",
          "sentinel_worker_findings",
          SENTINEL_WORKER_NARRATIVE_READ,
          "sentinel_shared_asset_discoveries",
          "sentinel_intermediate_workflow_observation",
        ].includes(read.tool) &&
        !isSentinelArchivedInventoryRead(read.tool, args) &&
        provenancePath === undefined && !provenanceSearchPage &&
        !provenanceNodePage && !observationSearch && !workerTracePage &&
        !taskObservationPage && !goalStateProjection && first === undefined &&
        containment === undefined)
  ) throw new Error("Invalid Sentinel planner source receipt");
  const aliasMapping = read.aliasMapping;
  if (
    aliasMapping !== undefined &&
    ((read.tool !== "sentinel_shared_asset" &&
      read.tool !== "sentinel_shared_asset_links") ||
      !/^[a-f0-9]{64}$/.test(aliasMapping.proof) ||
      !validSharedMappingSources(aliasMapping.sources))
  ) throw new Error("Invalid Sentinel planner alias mapping");
  const pageText = read.sharedAssetLinksPage;
  if (pageText !== undefined) {
    const selector = args && sentinelSharedAssetLinksArgs(args);
    const page = selector && read.tool === "sentinel_shared_asset_links" &&
      typeof pageText === "string" &&
      parseSharedAssetLinkPage(pageText, undefined, selector);
    if (
      !page || !receipt || target !== selector?.asset ||
      createHash("sha256").update(pageText).digest("hex") !== receipt.sha256 ||
      !isDeepStrictEqual(page.sourceSnapshots, sourceSnapshots ?? []) ||
      page.mappingProof !== aliasMapping?.proof
    ) throw new Error("Invalid Sentinel planner asset-link page");
  }
  const recheckFindingIds = read.recheckFindingIds === undefined
    ? undefined
    : uniqueValues(read.recheckFindingIds, "recheck findings", 8, (id) => {
      if (typeof id !== "string" || !/^worker-finding:[a-f0-9]{64}$/.test(id)) {
        throw new Error("Invalid Sentinel planner recheck finding");
      }
      return id;
    });
  return {
    tool: read.tool,
    ...(recheckFindingIds?.length && { recheckFindingIds }),
    outcome: read.outcome,
    ...(target !== undefined && { target }),
    ...(read.resultSha256 !== undefined && { resultSha256: read.resultSha256 }),
    ...(sourceSnapshots?.length && { sourceSnapshots }),
    ...(graphOverviewProjection && { graphOverviewProjection }),
    ...(workflowPage && { intermediateWorkflowPage: workflowPage }),
    ...(workflow && {
      intermediateWorkflowObservation: {
        observationId: workflow.observationId,
        sourceTaskId: workflow.sourceTaskId,
        sourceStepIndex: workflow.sourceStepIndex,
        targetId: workflow.targetId,
        evidenceRevision: workflow.evidenceRevision,
        resultSha256: workflow.resultSha256,
      },
    }),
    ...(discoveryPage && { discoveryPage }),
    ...(discovery && {
      sharedAssetDiscovery: {
        id: discovery.id,
        version: discovery.version,
        sourceCaseId: discovery.sourceCaseId,
        taskId: discovery.taskId,
        evidenceRevision: discovery.evidenceRevision,
        sourceDigest: discovery.sourceDigest,
        evidenceId: discovery.evidenceId,
      },
    }),
    ...(findingPage && { findingPage }),
    ...(graphFactPage && { graphFactPage }),
    ...(inventory && inventoryPage && {
      plannerCoverageResult: {
        args: inventoryPage.args,
        text: inventory.text,
        sha256: inventory.sha256,
      },
    }),
    ...(digestResult && digestArgs && {
      plannerDigestResult: {
        args: digestArgs,
        text: digestResult.text,
        sha256: digestResult.sha256,
      },
    }),
    ...(trafficLinks && { trafficLinks }),
    ...(peerWorkerReview && { peerWorkerReview }),
    ...(linkedTrafficPayload && { linkedTrafficPayload }),
    ...(trafficArgs && traffic &&
      { trafficRead: { ...trafficArgs, sha256: traffic.sha256 } }),
    ...(searchArgs && search && trafficPage && {
      trafficSearch: { args: searchArgs, sha256: search.sha256 },
      trafficSearchPage: trafficPage,
    }),
    ...(containment !== undefined &&
      { plannerDefenseContainment: containment }),
    ...(goalStateProjection && { goalStateProjection }),
    ...(first !== undefined && { caseHintFirstId: first }),
    ...(taskObservationPage && { taskObservationPage }),
    ...(observationSearch && { observationSearch }),
    ...(workerTracePage && { workerTracePage }),
    ...(provenanceSearchPage && { provenanceSearchPage }),
    ...(provenanceSearchResult && { provenanceSearchResult }),
    ...(provenanceNodePage && { provenanceNodePage }),
    ...(plannerProvenanceNodeResult && { plannerProvenanceNodeResult }),
    ...(pageText !== undefined && { sharedAssetLinksPage: pageText }),
    ...(provenancePath !== undefined &&
      { plannerProvenancePath: provenancePath }),
    ...(args && receipt &&
      { goalReceiptRead: { args, sha256: receipt.sha256 } }),
    ...(aliasMapping && {
      aliasMapping: {
        proof: aliasMapping.proof,
        sources: aliasMapping.sources.map(({ caseId, snapshotDigest }) => ({
          caseId,
          snapshotDigest,
        })),
      },
    }),
  };
}

function manifestList<T>(
  items: readonly T[],
  limit: number,
  key: (item: T) => string,
): readonly T[] {
  if (
    !Array.isArray(items) || items.length > limit ||
    new Set(Array.from(items, key)).size !== items.length
  ) {
    throw new Error("Invalid Sentinel planning input manifest list");
  }
  return items;
}

function normalizePlannerConstraintProof(
  value: unknown,
): AdaptivePlannerConstraintProof | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const { version, digest } = value as Record<string, unknown>;
  if (
    typeof version !== "number" || !Number.isSafeInteger(version) ||
    version < 1 ||
    typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
  ) return undefined;
  return { version, digest };
}

function decodePlanningInputManifest(
  encoded: string,
): AdaptivePlannerInputManifest {
  const { operatingConstraints, ...manifest } = JSON.parse(
    encoded,
  ) as AdaptivePlannerInputManifest;
  const proof = normalizePlannerConstraintProof(operatingConstraints);
  return { ...manifest, ...(proof && { operatingConstraints: proof }) };
}

function normalizePlanningInputManifest(input: AdaptivePlannerInputManifest) {
  if (
    !input || typeof input !== "object" ||
    typeof input.promptSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.promptSha256)
  ) {
    throw new Error("Invalid Sentinel planning prompt digest");
  }
  const proof = normalizePlannerConstraintProof(input.operatingConstraints);
  if (input.operatingConstraints !== undefined && !proof) {
    throw new Error("Invalid Sentinel planning operating constraint proof");
  }
  function numericKey(id: number) {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error("Invalid Sentinel planning input record ID");
    }
    return String(id);
  }
  const workerObservations = manifestList(
    input.workerObservations,
    128,
    (worker) => {
      if (
        !worker || typeof worker.workerResult !== "boolean" ||
        typeof worker.modelReviewSummary !== "boolean"
      ) {
        throw new Error("Invalid Sentinel planning worker input");
      }
      return taskId(worker.taskId);
    },
  ).map((
    {
      taskId,
      workerResult,
      modelReviewSummary,
      modelReviewRelatedNodeIds,
      priorAssignedTargetCitations,
    },
  ) => ({
    taskId,
    workerResult,
    modelReviewSummary,
    ...(modelReviewRelatedNodeIds !== undefined && {
      modelReviewRelatedNodeIds: manifestList(
        modelReviewRelatedNodeIds,
        MAX_PLANNER_RELATED_NODE_IDS,
        (id) => boundedText(id, "planning model review evidence ID", 4096),
      ),
    }),
    ...(priorAssignedTargetCitations !== undefined && {
      priorAssignedTargetCitations: normalizeAssignedTargetCitations(
        priorAssignedTargetCitations,
      ),
    }),
  }));
  const manifest: AdaptivePlannerInputManifest = {
    promptSha256: input.promptSha256,
    ...(proof && { operatingConstraints: proof }),
    hintIds: manifestList(input.hintIds, 3, numericKey),
    findingReviewIds: manifestList(input.findingReviewIds, 12, numericKey),
    incidentReviewIds: manifestList(input.incidentReviewIds, 12, numericKey),
    incidentCandidateIds: manifestList(input.incidentCandidateIds, 12, (id) => {
      if (typeof id !== "string" || !/^incident:[0-9a-f]{64}$/.test(id)) {
        throw new Error("Invalid Sentinel planning incident ID");
      }
      return id;
    }),
    investigationIds: manifestList(input.investigationIds, 30, taskId),
    inventoryNodeIds: manifestList(input.inventoryNodeIds, 30, (id) => {
      if (typeof id !== "string" || !id.trim() || id.length > 100) {
        throw new Error("Invalid Sentinel planning inventory node ID");
      }
      return id;
    }),
    workerObservations,
    ...(input.coldDigestIds !== undefined && {
      coldDigestIds: manifestList(input.coldDigestIds, 6, (id) => {
        if (
          typeof id !== "string" || !/^sentinel-digest:[a-f0-9]{64}$/.test(id)
        ) {
          throw new Error("Invalid Sentinel evidence digest ID");
        }
        return id;
      }),
    }),
    ...(input.graphFactIds !== undefined && {
      graphFactIds: manifestList(input.graphFactIds, 5, (id) => {
        if (
          typeof id !== "string" || !/^worker-graph-fact:[a-f0-9]{64}$/.test(id)
        ) {
          throw new Error("Invalid Sentinel graph fact ID");
        }
        return id;
      }),
    }),
    ...(input.committedObservationIds !== undefined && {
      committedObservationIds: manifestList(
        input.committedObservationIds,
        4,
        (id) => {
          if (
            typeof id !== "string" ||
            !/^workflow-observation:[a-f0-9]{64}$/.test(id)
          ) {
            throw new Error("Invalid committed planning observation ID");
          }
          return id;
        },
      ),
    }),
    ...(input.findingRecheckIds !== undefined && {
      findingRecheckIds: manifestList(input.findingRecheckIds, 8, (id) => {
        if (
          typeof id !== "string" || !/^worker-recheck:[a-f0-9]{64}$/.test(id)
        ) {
          throw new Error("Invalid Sentinel finding recheck ID");
        }
        return id;
      }),
    }),
    ...(input.upstreamCheckIds !== undefined && {
      upstreamCheckIds: manifestList(
        input.upstreamCheckIds,
        128,
        (id) => boundedText(id, "planning upstream check ID", 128),
      ),
    }),
  };
  const encoded = JSON.stringify(manifest);
  if (new TextEncoder().encode(encoded).length > 32 * 1024) {
    throw new Error("Sentinel planning input manifest exceeds 32 KiB");
  }
  return encoded;
}

function normalizeIdentity(request: TaskIdentity) {
  const kind = taskKinds.find((kind) => kind === request.kind);
  if (kind === undefined) {
    throw new Error("Unsupported Sentinel adaptive task kind");
  }
  const nodeId = optionalText(request.nodeId, "node ID", 4096);
  if (scopedKinds.has(kind) && nodeId === undefined) {
    throw new Error("This Sentinel adaptive task requires an exact target ID");
  }
  const depth = request.depth;
  if (
    depth !== undefined && ((kind !== "trace" && kind !== "impact") ||
      !Number.isSafeInteger(depth) || depth < 0 || depth > 16)
  ) {
    throw new Error("Invalid Sentinel adaptive task depth");
  }
  const effectiveDepth = kind === "trace" || kind === "impact"
    ? depth ?? 2
    : undefined;
  return { kind, nodeId, depth: effectiveDepth };
}

export function sentinelAdaptiveTaskId(
  revision: string,
  request: TaskIdentity,
) {
  const { kind, nodeId, depth } = normalizeIdentity(request);
  const receipt = request.plannerRound ?? request;
  const relationship = receipt.graphFactOnly && receipt.graphRelationship;
  const requirement = !receipt.graphFactOnly ? undefined : relationship
    ? [
      relationship.from,
      relationship.relation,
      relationship.to,
      ...(relationship.requireCurrentPass ? ["current_pass"] : []),
    ]
    : receipt.graphFactId;
  const reportFinding = kind === "report_finding"
    ? request.evidenceIds?.[0]
    : undefined;
  if (
    kind === "report_finding" &&
    (request.evidenceIds?.length !== 1 || !reportFinding ||
      !/^worker-finding:[a-f0-9]{64}$/.test(reportFinding))
  ) {
    throw new Error("Sentinel report work requires an exact finding receipt");
  }
  const hash = createHash("sha256")
    .update(JSON.stringify([
      revisionKey(revision),
      kind,
      nodeId,
      depth,
      ...(requirement ? [requirement] : []),
      ...(receipt.passingRecheckId
        ? [["passing_recheck", receipt.passingRecheckId]]
        : []),
      ...(receipt.passingRecheckForFindingId
        ? [["passing_recheck_for_finding", receipt.passingRecheckForFindingId]]
        : []),
      ...(receipt.futureWorkflowOutcome
        ? [["future_workflow_outcome", receipt.futureWorkflowOutcome]]
        : []),
      ...(receipt.requiredWorkflowOutcome && receipt.committedObservation
        ? [[
          "workflow_observation",
          receipt.requiredWorkflowOutcome,
          receipt.committedObservation.observationId,
        ]]
        : []),
      ...(request.plannerRound?.stoppedRetry
        ? [[
          "stopped_retry",
          request.plannerRound.stoppedRetry.sourceTaskId,
          request.plannerRound.stoppedRetry.stopRequestId,
        ]]
        : []),
      ...(receipt.sourceEvidence
        ? [["reviewed_source_evidence", receipt.sourceEvidence]]
        : []),
      ...(request.plannerRound?.assignmentQuestion
        ? [[
          "operator_assignment_question",
          request.plannerRound.assignmentQuestion.sha256,
        ]]
        : []),
      ...(receipt.workerNarrativeId
        ? [["worker_narrative", receipt.workerNarrativeId]]
        : []),
      ...(receipt.repositoryVisibility
        ? [["repository_visibility", receipt.repositoryVisibility]]
        : []),
      ...(receipt.peerWorkerReview
        ? [["peer_worker_review", receipt.peerWorkerReview]]
        : []),
      ...(request.plannerRound?.findingFollowup
        ? [[
          "finding_followup",
          request.plannerRound.findingFollowup,
          request.plannerRound.identity,
        ]]
        : []),
      ...(receipt.recheckFindingId ? [receipt.recheckFindingId] : []),
      ...(reportFinding ? [reportFinding] : []),
    ]))
    .digest("hex");
  return `adaptive:${hash}`;
}

function taskId(value: unknown): string {
  if (typeof value !== "string" || !/^adaptive:[a-f\d]{64}$/.test(value)) {
    throw new Error("Invalid Sentinel adaptive task ID");
  }
  return value;
}

function uniqueValues(
  value: readonly string[] | undefined,
  field: string,
  max: number,
  validate: (item: unknown) => string,
): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > max) {
    throw new Error(`Invalid Sentinel adaptive ${field} list`);
  }
  return [...new Set(value.map(validate))].sort();
}

const MAX_PEER_FINDING_CITATIONS = 4;
const MAX_PEER_VERIFICATION_BATCH = 128;

function peerFindingKey(citation: AdaptivePeerFindingCitation) {
  return JSON.stringify([
    citation.localAssetId,
    citation.sourceCaseId,
    citation.sourceAssetId,
    citation.sourceFindingId,
    citation.snapshotDigest,
  ]);
}

function validSharedMappingSources(
  sources: readonly SharedAssetMappingSource[],
) {
  return Array.isArray(sources) && sources.length > 0 &&
    sources.length <= MAX_SHARED_ASSET_MAPPING_SOURCES &&
    sources.every((source) =>
      source && isSentinelCaseId(source.caseId) &&
      typeof source.snapshotDigest === "string" &&
      /^[a-f0-9]{64}$/.test(source.snapshotDigest)
    ) && new Set(sources.map(({ caseId }) => caseId)).size === sources.length;
}

function normalizePeerFindingCitation(citation: AdaptivePeerFindingCitation) {
  if (
    !citation || typeof citation.sourceCaseId !== "string" ||
    !isSentinelCaseId(citation.sourceCaseId) ||
    typeof citation.snapshotDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(citation.snapshotDigest)
  ) throw new Error("Invalid Sentinel peer finding citation source");
  const { mappingSources } = citation;
  if (
    mappingSources !== undefined &&
    (!validSharedMappingSources(mappingSources) ||
      !mappingSources.some(({ caseId, snapshotDigest }) =>
        caseId === citation.sourceCaseId &&
        snapshotDigest === citation.snapshotDigest
      ))
  ) throw new Error("Invalid Sentinel peer finding mapping sources");
  return {
    localAssetId: boundedText(citation.localAssetId, "local asset ID", 4096),
    sourceCaseId: citation.sourceCaseId,
    sourceAssetId: boundedText(
      citation.sourceAssetId,
      "source asset ID",
      4096,
    ),
    sourceFindingId: boundedText(
      citation.sourceFindingId,
      "source finding ID",
      4096,
    ),
    snapshotDigest: citation.snapshotDigest,
    ...(mappingSources && {
      mappingSources: mappingSources.map(({ caseId, snapshotDigest }) => ({
        caseId,
        snapshotDigest,
      })),
    }),
  };
}

function normalizePeerFindingCitations(
  values: readonly AdaptivePeerFindingCitation[],
) {
  if (
    !Array.isArray(values) || !values.length ||
    values.length > MAX_PEER_FINDING_CITATIONS
  ) throw new Error("Invalid Sentinel peer finding citations");
  const citations = Array.from(values, normalizePeerFindingCitation);
  if (new Set(citations.map(peerFindingKey)).size !== citations.length) {
    throw new Error("Duplicate Sentinel peer finding citation");
  }
  return citations;
}

function assignedTargetCitationKey(
  citation: AdaptivePriorAssignedTargetCitation,
) {
  return JSON.stringify([
    citation.sourceTaskId,
    citation.evidenceRevision,
    citation.targetId,
    citation.stepIndex,
  ]);
}

function normalizeAssignedTargetCitations(
  citations: readonly AdaptivePriorAssignedTargetCitation[],
) {
  return manifestList(citations, 4, (citation) => {
    if (
      !citation || !Number.isSafeInteger(citation.evidenceRevision) ||
      citation.evidenceRevision < 1 ||
      !Number.isSafeInteger(citation.stepIndex) ||
      citation.stepIndex < 0 || citation.stepIndex >= 16
    ) throw new Error("Invalid Sentinel prior assigned target citation");
    taskId(citation.sourceTaskId);
    boundedText(citation.targetId, "prior assigned target evidence ID", 4096);
    return assignedTargetCitationKey(citation);
  }).map(({ sourceTaskId, evidenceRevision, targetId, stepIndex }) => ({
    sourceTaskId,
    evidenceRevision,
    targetId,
    stepIndex,
  }));
}

function carriedAssignedTargetKey(
  entry: AdaptiveCarriedAssignedTargetCitation,
) {
  return JSON.stringify([
    entry.carrierTaskId,
    assignedTargetCitationKey(entry.citation),
  ]);
}

function normalizeCarriedAssignedTargets(
  entries: readonly AdaptiveCarriedAssignedTargetCitation[],
) {
  if (!Array.isArray(entries) || !entries.length || entries.length > 4) {
    throw new Error("Invalid Sentinel carried assigned target citations");
  }
  const normalized = Array.from(entries, (entry) => ({
    carrierTaskId: taskId(entry?.carrierTaskId),
    citation: normalizeAssignedTargetCitations([entry?.citation])[0],
  }));
  return manifestList(normalized, 4, carriedAssignedTargetKey);
}

function normalizePlannerRound(round: AdaptivePlannerRound | undefined) {
  if (!round) return undefined;
  const {
    identity,
    attempt,
    hintId,
    sourceKind,
    upstreamCheckId,
    upstreamCitations,
    workerSources,
    recheckFindingId,
    recheckNote,
    recheckBaseline,
    passingRecheckId,
    passingRecheckForFindingId,
    graphFactId,
    graphFactOnly,
    graphRelationship,
    committedObservation,
    requiredWorkflowOutcome,
    futureWorkflowOutcome,
    githubWorkflowCitation,
    peerFindingCitations,
    priorAssignedTargetCitations,
    carriedAssignedTargetCitations,
    findingFollowup,
    peerWorkerReview,
    workerNarrativeId,
    repositoryVisibility,
    sourceEvidence,
    assignmentQuestion,
    cancelledTaskRequestId,
    stoppedRetry,
  } = round;
  if (
    recheckNote !== undefined && (!recheckFindingId ||
      typeof identity !== "string" || !identity.startsWith("operator:") ||
      normalizeSentinelRecheckNote(recheckNote) !== recheckNote)
  ) {
    throw new Error("Invalid Sentinel recheck guidance");
  }
  if (
    recheckBaseline !== undefined && (
      !recheckFindingId || !identity.startsWith("operator:") ||
      !recheckBaseline || Object.keys(recheckBaseline).length !== 3 ||
      !Number.isSafeInteger(recheckBaseline.reportVersion) ||
      recheckBaseline.reportVersion < 1 ||
      !/^[a-f0-9]{64}$/.test(recheckBaseline.evidenceVersion) ||
      (recheckBaseline.constraintsDigest !== null &&
        !/^[a-f0-9]{64}$/.test(recheckBaseline.constraintsDigest))
    )
  ) throw new Error("Invalid Sentinel recheck baseline");
  if (
    stoppedRetry !== undefined && (
      !/^operator:[a-f0-9-]{36}$/.test(identity) || attempt !== 1 ||
      !stoppedRetry ||
      !/^adaptive:[a-f0-9]{64}$/.test(stoppedRetry.sourceTaskId) ||
      !operatorAssignmentRequestId(stoppedRetry.stopRequestId) ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "stoppedRetry"].includes(key)
      )
    )
  ) throw new Error("Invalid stopped Sentinel worker retry");
  if (
    assignmentQuestion !== undefined && (
      !/^operator:[a-f0-9-]{36}$/.test(identity) || attempt !== 1 ||
      !assignmentQuestion ||
      typeof assignmentQuestion.requestId !== "string" ||
      typeof assignmentQuestion.sha256 !== "string" ||
      operatorAssignmentRequestId(assignmentQuestion.requestId) !==
        assignmentQuestion.requestId ||
      !/^[a-f0-9]{64}$/.test(assignmentQuestion.sha256) ||
      Object.keys(assignmentQuestion).length !== 2 ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "sourceEvidence", "assignmentQuestion"]
          .includes(key)
      )
    )
  ) throw new Error("Invalid reviewed Sentinel assignment question");
  if (
    sourceEvidence !== undefined && (
      (!/^operator:[a-f0-9-]{36}$/.test(identity) &&
        !/^[a-f0-9]{64}(?::|$)/.test(identity)) ||
      (identity.startsWith("operator:") && attempt !== 1) ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "sourceEvidence", "assignmentQuestion"]
          .includes(key)
      ) ||
      !Array.isArray(sourceEvidence) || sourceEvidence.length < 2 ||
      sourceEvidence.length > 4 ||
      new Set(sourceEvidence.map(({ id }) => id)).size !==
        sourceEvidence.length ||
      !sourceEvidence.some(({ id }) =>
        /^worker-(?:graph-fact|finding):[a-f0-9]{64}$/.test(id)
      ) ||
      sourceEvidence.some((entry) =>
        Object.keys(entry).some((key) =>
          ![
            "id",
            "taskId",
            "analyst",
            "evidenceRevision",
            "digest",
            "sourceStepIndex",
            "executionEvidenceId",
            "contextOnly",
          ]
            .includes(key)
        ) ||
        !/^worker-(?:graph-fact|finding|narrative):[a-f0-9]{64}$/.test(
          entry.id,
        ) ||
        (isWorkerNarrativeId(entry.id)
          ? entry.contextOnly !== true || !!entry.analyst ||
            entry.executionEvidenceId !== undefined
          : entry.contextOnly !== undefined) ||
        (!identity.startsWith("operator:") &&
          entry.executionEvidenceId !== undefined) ||
        ((entry.id.startsWith("worker-graph-fact:") ||
          isWorkerNarrativeId(entry.id)) !==
          (entry.sourceStepIndex !== undefined)) ||
        (entry.executionEvidenceId !== undefined &&
          (!entry.id.startsWith("worker-finding:") ||
            !/^(?:execution-evidence|native-workflow-evidence):[a-f0-9]{64}$/
              .test(entry.executionEvidenceId))) ||
        (entry.analyst === undefined
          ? typeof entry.taskId !== "string" ||
            !/^adaptive:[a-f0-9]{64}$/.test(entry.taskId)
          : entry.taskId !== undefined ||
            entry.executionEvidenceId !== undefined ||
            !entry.id.startsWith("worker-finding:") ||
            !isDeepStrictEqual(
              readSentinelFindingAnalyst(entry.analyst),
              entry.analyst,
            )) ||
        !Number.isSafeInteger(entry.evidenceRevision) ||
        entry.evidenceRevision < 1 ||
        !/^[a-f0-9]{64}$/.test(entry.digest) ||
        (entry.sourceStepIndex !== undefined &&
          (!Number.isSafeInteger(entry.sourceStepIndex) ||
            entry.sourceStepIndex < 0 || entry.sourceStepIndex >= 16))
      )
    )
  ) throw new Error("Invalid Sentinel reviewed assignment sources");
  if (
    repositoryVisibility !== undefined &&
    (!repositoryVisibilityReference(repositoryVisibility) ||
      !/^[a-f0-9]{64}(?::|$)/.test(identity) ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "repositoryVisibility"].includes(key)
      ))
  ) throw new Error("Invalid Sentinel repository visibility citation");
  if (
    workerNarrativeId !== undefined && (
      !isWorkerNarrativeId(workerNarrativeId) ||
      !/^[a-f0-9]{64}(?::|$)/.test(identity) ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "workerNarrativeId"].includes(key)
      )
    )
  ) throw new Error("Invalid Sentinel narrative review binding");
  if (
    peerWorkerReview !== undefined && (
      !/^[a-f0-9]{64}(?::|$)/.test(identity) ||
      !parseSentinelPeerWorkerReview(peerWorkerReview) ||
      Object.keys(round).some((key) =>
        !["identity", "attempt", "peerWorkerReview"].includes(key)
      )
    )
  ) throw new Error("Invalid reviewed peer worker result");
  if (
    findingFollowup !== undefined && (
      !/^operator:[a-f0-9-]{36}$/.test(identity) ||
      !/^worker-finding:[a-f0-9]{64}$/.test(findingFollowup.findingId) ||
      (findingFollowup.sourceTaskId === undefined
        ? typeof findingFollowup.sourceAnalystSha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(findingFollowup.sourceAnalystSha256)
        : !/^adaptive:[a-f0-9]{64}$/.test(findingFollowup.sourceTaskId) ||
          findingFollowup.sourceAnalystSha256 !== undefined) ||
      !Number.isSafeInteger(findingFollowup.sourceRevision) ||
      findingFollowup.sourceRevision < 1 ||
      !Number.isSafeInteger(findingFollowup.assignedRevision) ||
      findingFollowup.assignedRevision < findingFollowup.sourceRevision ||
      !/^[a-f0-9]{64}$/.test(findingFollowup.snapshotDigest) ||
      !Number.isSafeInteger(findingFollowup.reportVersion) ||
      findingFollowup.reportVersion < 1 ||
      !findingFollowup.evidenceId || findingFollowup.evidenceId.length > 256 ||
      (findingFollowup.nativeRepositoryVisibility !== undefined &&
        !repositoryVisibilityRecheckBinding(
          findingFollowup.nativeRepositoryVisibility,
        )) ||
      (findingFollowup.completedAssessmentSha256 !== undefined &&
        (!/^[a-f0-9]{64}$/.test(findingFollowup.completedAssessmentSha256) ||
          findingFollowup.nativeRepositoryVisibility !== undefined)) ||
      !findingFollowup.note?.trim() || findingFollowup.note.length > 1000 ||
      /[\p{Cc}\p{Cf}]/u.test(findingFollowup.note) ||
      redactCredentialText(findingFollowup.note) !== findingFollowup.note
    )
  ) throw new Error("Invalid Sentinel finding follow-up scope");
  if (
    (passingRecheckId !== undefined &&
      (typeof passingRecheckId !== "string" ||
        !/^worker-recheck:[a-f0-9]{64}$/.test(passingRecheckId))) ||
    (passingRecheckForFindingId !== undefined &&
      (typeof passingRecheckForFindingId !== "string" ||
        !/^worker-finding:[a-f0-9]{64}$/.test(passingRecheckForFindingId) ||
        passingRecheckId !== undefined)) ||
    ((passingRecheckId !== undefined ||
      passingRecheckForFindingId !== undefined) &&
      (graphFactOnly || graphFactId || graphRelationship || recheckFindingId))
  ) throw new Error("Invalid Sentinel passing recheck requirement");
  const future = parseSentinelFutureWorkflowOutcome(futureWorkflowOutcome);
  if (
    futureWorkflowOutcome !== undefined &&
    (!future || committedObservation || requiredWorkflowOutcome ||
      passingRecheckId || passingRecheckForFindingId || recheckFindingId ||
      graphFactOnly || graphFactId || graphRelationship ||
      githubWorkflowCitation || peerFindingCitations?.length ||
      workerSources?.length || upstreamCheckId || upstreamCitations?.length ||
      priorAssignedTargetCitations?.length ||
      carriedAssignedTargetCitations?.length || sourceKind)
  ) throw new Error("Invalid Sentinel future workflow prerequisite");
  if (
    requiredWorkflowOutcome !== undefined && (
      (requiredWorkflowOutcome !== "success" &&
        requiredWorkflowOutcome !== "failure") ||
      !committedObservation || passingRecheckId || passingRecheckForFindingId ||
      recheckFindingId || graphFactOnly || graphFactId || graphRelationship ||
      githubWorkflowCitation || peerFindingCitations?.length ||
      workerSources?.length ||
      upstreamCheckId || upstreamCitations?.length ||
      priorAssignedTargetCitations?.length ||
      carriedAssignedTargetCitations?.length || sourceKind
    )
  ) {
    throw new Error(
      "Workflow receipt prerequisites require just their exact outcome",
    );
  }
  const requiredRelationship = graphRelationship && (
    parseSentinelGraphFactRequirement(
      graphRelationship,
      graphRelationship.from ?? graphRelationship.to,
    )
  );
  if (
    graphRelationship &&
    (!requiredRelationship || graphFactOnly !== true || graphFactId)
  ) {
    throw new Error("Invalid Sentinel relationship requirement");
  }
  if (
    !Number.isSafeInteger(attempt) || attempt < 1 ||
    (upstreamCheckId !== undefined &&
      (typeof upstreamCheckId !== "string" ||
        !/^[a-z_]{1,80}$/.test(upstreamCheckId))) ||
    (sourceKind !== undefined && sourceKind !== "worker_result" &&
      sourceKind !== "model_review") ||
    (hintId !== undefined && (!Number.isSafeInteger(hintId) || hintId < 1))
  ) {
    throw new Error("Invalid Sentinel assignment planner round");
  }
  if (
    graphFactId !== undefined &&
    !/^worker-graph-fact:[a-f0-9]{64}$/.test(graphFactId)
  ) {
    throw new Error("Invalid Sentinel graph fact citation");
  }
  if (
    githubWorkflowCitation &&
    !/^[a-f0-9]{64}$/.test(githubWorkflowCitation.resultSha256)
  ) {
    throw new Error("Invalid Sentinel workflow result citation");
  }
  if (
    upstreamCitations !== undefined &&
    (!Array.isArray(upstreamCitations) || !upstreamCitations.length ||
      upstreamCitations.length > 12 ||
      upstreamCitations.some((citation) =>
        !citation || typeof citation.alertId !== "string" ||
        !/^case-alert:[a-f0-9]{64}$/.test(citation.alertId) ||
        typeof citation.checkId !== "string" ||
        !/^[a-z_]{1,80}$/.test(citation.checkId)
      ))
  ) throw new Error("Invalid Sentinel upstream citations");
  if (
    workerSources !== undefined && (
      !Array.isArray(workerSources) ||
      !workerSources.length ||
      workerSources.length > 4 || workerSources.some((source) =>
        !source ||
        (source.kind !== "worker_result" && source.kind !== "model_review") ||
        taskId(source.taskId) !== source.taskId
      ) || new Set(workerSources.map(({ taskId }) =>
          taskId
        )).size !== workerSources.length
    )
  ) throw new Error("Invalid Sentinel worker sources");
  if (
    recheckFindingId !== undefined &&
    !/^worker-finding:[a-f0-9]{64}$/.test(recheckFindingId)
  ) {
    throw new Error("Invalid Sentinel recheck finding");
  }
  if (
    committedObservation && (
      !/^workflow-observation:[a-f0-9]{64}$/.test(
        committedObservation.observationId,
      ) ||
      !/^[a-f0-9]{64}$/.test(committedObservation.resultSha256) ||
      !Number.isSafeInteger(committedObservation.evidenceRevision) ||
      committedObservation.evidenceRevision < 1 ||
      committedObservation.sourceStepIndex === undefined ||
      !Number.isSafeInteger(committedObservation.sourceStepIndex) ||
      committedObservation.sourceStepIndex < 0 ||
      committedObservation.sourceStepIndex >= 16
    )
  ) throw new Error("Invalid committed observation citation");
  return {
    identity: revisionKey(identity),
    ...(cancelledTaskRequestId !== undefined && {
      cancelledTaskRequestId: operatorAssignmentRequestId(
        cancelledTaskRequestId,
      ),
    }),
    ...(stoppedRetry &&
      {
        stoppedRetry: {
          sourceTaskId: stoppedRetry.sourceTaskId,
          stopRequestId: stoppedRetry.stopRequestId,
        },
      }),
    ...(sourceEvidence && { sourceEvidence }),
    ...(peerWorkerReview &&
      { peerWorkerReview: parseSentinelPeerWorkerReview(peerWorkerReview) }),
    ...(workerNarrativeId && { workerNarrativeId }),
    ...(repositoryVisibility &&
      {
        repositoryVisibility: repositoryVisibilityReference(
          repositoryVisibility,
        ),
      }),
    ...(assignmentQuestion && { assignmentQuestion }),
    ...(findingFollowup && {
      findingFollowup: {
        findingId: findingFollowup.findingId,
        ...(findingFollowup.sourceTaskId &&
          { sourceTaskId: findingFollowup.sourceTaskId }),
        ...(findingFollowup.sourceAnalystSha256 && {
          sourceAnalystSha256: findingFollowup.sourceAnalystSha256,
        }),
        evidenceId: findingFollowup.evidenceId,
        sourceRevision: findingFollowup.sourceRevision,
        assignedRevision: findingFollowup.assignedRevision,
        snapshotDigest: findingFollowup.snapshotDigest,
        reportVersion: findingFollowup.reportVersion,
        note: findingFollowup.note,
        ...(findingFollowup.completedAssessmentSha256 && {
          completedAssessmentSha256: findingFollowup.completedAssessmentSha256,
        }),
        ...(findingFollowup.nativeRepositoryVisibility && {
          nativeRepositoryVisibility: repositoryVisibilityRecheckBinding(
            findingFollowup.nativeRepositoryVisibility,
          ),
        }),
      },
    }),
    ...(passingRecheckId && { passingRecheckId }),
    ...(passingRecheckForFindingId && { passingRecheckForFindingId }),
    ...(recheckFindingId && { recheckFindingId }),
    ...(recheckNote && { recheckNote }),
    ...(recheckBaseline && {
      recheckBaseline: {
        reportVersion: recheckBaseline.reportVersion,
        evidenceVersion: recheckBaseline.evidenceVersion,
        constraintsDigest: recheckBaseline.constraintsDigest,
      },
    }),
    ...(graphFactId && { graphFactId }),
    ...(graphFactOnly === true && (graphFactId || requiredRelationship) &&
      { graphFactOnly }),
    ...(requiredRelationship && { graphRelationship: requiredRelationship }),
    ...(requiredWorkflowOutcome && { requiredWorkflowOutcome }),
    ...(future && { futureWorkflowOutcome: future }),
    ...(committedObservation && {
      committedObservation: {
        observationId: committedObservation.observationId,
        sourceTaskId: taskId(committedObservation.sourceTaskId),
        sourceStepIndex: committedObservation.sourceStepIndex,
        targetId: boundedText(
          committedObservation.targetId,
          "workflow observation target",
          4096,
        ),
        evidenceRevision: committedObservation.evidenceRevision,
        resultSha256: committedObservation.resultSha256,
      },
    }),
    ...(githubWorkflowCitation && {
      githubWorkflowCitation: {
        sourceTaskId: taskId(githubWorkflowCitation.sourceTaskId),
        resultSha256: githubWorkflowCitation.resultSha256,
      },
    }),
    attempt,
    ...(hintId !== undefined && { hintId }),
    ...(sourceKind !== undefined && { sourceKind }),
    ...(workerSources && { workerSources }),
    ...(upstreamCheckId !== undefined && { upstreamCheckId }),
    ...(upstreamCitations && { upstreamCitations }),
    ...(peerFindingCitations !== undefined && {
      peerFindingCitations: normalizePeerFindingCitations(peerFindingCitations),
    }),
    ...(priorAssignedTargetCitations !== undefined && {
      priorAssignedTargetCitations: normalizeAssignedTargetCitations(
        priorAssignedTargetCitations,
      ),
    }),
    ...(carriedAssignedTargetCitations !== undefined && {
      carriedAssignedTargetCitations: normalizeCarriedAssignedTargets(
        carriedAssignedTargetCitations,
      ),
    }),
  };
}

function normalizeTask(revision: string, request: AdaptiveTaskRequest) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new Error("Expected a Sentinel adaptive task proposal");
  }
  const identity = normalizeIdentity(request);
  const plannerRound = normalizePlannerRound(request.plannerRound);
  if (
    plannerRound?.stoppedRetry && (
      (identity.kind !== "trace" && identity.kind !== "impact") ||
      request.evidenceIds?.length || request.carriedFrom ||
      request.reviewedFrom ||
      request.reuseObservation || request.carriedAssignedTargetCitations?.length
    )
  ) {
    throw new Error(
      "Stopped worker retry requires independent read-only graph work",
    );
  }
  if (
    plannerRound?.assignmentQuestion &&
    identity.kind !== "trace" && identity.kind !== "impact"
  ) {
    throw new Error("Reviewed assignment questions require exact asset work");
  }
  if (
    plannerRound?.sourceEvidence &&
    (identity.kind !== "trace" || identity.depth !== 1)
  ) throw new Error("Reviewed assignment evidence requires a one-hop trace");
  if (
    plannerRound?.repositoryVisibility &&
    (identity.kind !== "trace" || identity.depth !== 1 ||
      request.prerequisites?.length)
  ) {
    throw new Error(
      "Repository visibility requires an independent local trace",
    );
  }
  if (
    plannerRound?.workerNarrativeId &&
    (identity.kind !== "trace" || identity.depth !== 1 ||
      request.prerequisites?.length)
  ) throw new Error("Worker narrative requires an independent local trace");
  if (
    plannerRound?.peerWorkerReview &&
    (identity.kind !== "trace" || identity.depth !== 1 ||
      plannerRound.peerWorkerReview.asset !== identity.nodeId ||
      request.prerequisites?.length)
  ) {
    throw new Error(
      "Peer worker review requires independent exact local trace",
    );
  }
  if (
    plannerRound?.findingFollowup &&
    (identity.kind !== "trace" || identity.depth !== 1 ||
      request.evidenceIds?.length !== 1 ||
      request.evidenceIds[0] !== plannerRound.findingFollowup.findingId)
  ) {
    throw new Error(
      "Finding follow-up requires an exact one-hop finding trace",
    );
  }
  if (
    plannerRound?.futureWorkflowOutcome &&
    (identity.kind !== "trace" || identity.depth !== 1 ||
      request.carriedFrom || request.reviewedFrom ||
      request.evidenceIds?.length ||
      request.carriedAssignedTargetCitations?.length ||
      request.prerequisites?.length)
  ) {
    throw new Error(
      "Future workflow prerequisites require an independent depth-one asset trace",
    );
  }
  if (
    plannerRound?.requiredWorkflowOutcome && (
      identity.kind !== "trace" || identity.depth !== 1 ||
      request.carriedFrom ||
      request.reviewedFrom || request.evidenceIds?.length ||
      request.carriedAssignedTargetCitations?.length ||
      request.prerequisites?.length !== 1 ||
      request.prerequisites[0] !==
        plannerRound.committedObservation?.sourceTaskId
    )
  ) {
    throw new Error(
      "Workflow receipt prerequisites require an exact, depth-one asset trace",
    );
  }
  if (
    (request.passingRecheckId !== undefined &&
      request.passingRecheckId !== plannerRound?.passingRecheckId) ||
    (request.passingRecheckForFindingId !== undefined &&
      request.passingRecheckForFindingId !==
        plannerRound?.passingRecheckForFindingId) ||
    ((plannerRound?.passingRecheckId ||
      plannerRound?.passingRecheckForFindingId) &&
      (identity.kind !== "trace" || identity.depth !== 1))
  ) throw new Error("Passing recheck prerequisites require a depth-one trace");
  if (
    request.recheckFindingId !== undefined &&
    request.recheckFindingId !== plannerRound?.recheckFindingId
  ) {
    throw new Error(
      "Sentinel recheck finding must be retained in its planner round",
    );
  }
  if (
    plannerRound?.recheckFindingId && (identity.kind !== "review_evidence" ||
      !/^(?:execution-evidence|native-workflow-evidence):[a-f0-9]{64}$/.test(
        identity.nodeId ?? "",
      ))
  ) {
    throw new Error(
      "Sentinel receipt-backed rechecks require an exact evidence review",
    );
  }
  const carriedAssignedTargetCitations =
    request.carriedAssignedTargetCitations === undefined
      ? undefined
      : normalizeCarriedAssignedTargets(request.carriedAssignedTargetCitations);
  if (
    carriedAssignedTargetCitations && (
      !plannerRound || request.carriedFrom ||
      carriedAssignedTargetCitations.some(({ citation }) =>
        citation.targetId !== identity.nodeId
      )
    )
  ) {
    throw new Error(
      "Carried assigned target citations require their exact planner assignment",
    );
  }
  const revalidatedAssignedTargetCitations =
    request.revalidatedAssignedTargetCitations === undefined
      ? undefined
      : normalizeAssignedTargetCitations(
        request.revalidatedAssignedTargetCitations,
      );
  if (
    revalidatedAssignedTargetCitations && (
      !revalidatedAssignedTargetCitations.length || !request.carriedFrom ||
      !plannerRound || revalidatedAssignedTargetCitations.some(({ targetId }) =>
        targetId !== identity.nodeId
      )
    )
  ) {
    throw new Error(
      "Revalidated assigned target citations require an exact Sentinel carryover task",
    );
  }
  const revalidatedPeerFindingCitations =
    request.revalidatedPeerFindingCitations === undefined
      ? undefined
      : normalizePeerFindingCitations(request.revalidatedPeerFindingCitations);
  if (
    revalidatedPeerFindingCitations && (!request.carriedFrom || !plannerRound)
  ) {
    throw new Error(
      "Revalidated peer finding citations require a Sentinel carryover planner round",
    );
  }
  const peerFindings = revalidatedPeerFindingCitations ??
    plannerRound?.peerFindingCitations;
  if (
    peerFindings &&
    ((identity.kind !== "impact" && identity.kind !== "trace") ||
      peerFindings.some(({ localAssetId }) => localAssetId !== identity.nodeId))
  ) {
    throw new Error(
      "Sentinel peer finding citation requires its exact asset task",
    );
  }
  return {
    ...identity,
    id: sentinelAdaptiveTaskId(revision, request),
    reason: optionalText(request.reason, "reason", 1000),
    plannerRound: plannerRound && ({
      ...plannerRound,
      ...(request.carriedFrom && { peerFindingCitations: undefined }),
      priorAssignedTargetCitations: undefined,
      carriedAssignedTargetCitations: undefined,
    } satisfies AdaptivePlannerRound) as AdaptivePlannerRound,
    revalidatedPeerFindingCitations,
    revalidatedAssignedTargetCitations,
    carriedAssignedTargetCitations,
    carriedFrom: request.carriedFrom === undefined
      ? undefined
      : taskId(request.carriedFrom),
    reviewedFrom: request.reviewedFrom === undefined
      ? undefined
      : taskId(request.reviewedFrom),
    reopened: request.reopened === true,
    reuseObservation: request.reuseObservation === true,
    removedEvidenceIds: uniqueValues(
      request.removedEvidenceIds,
      "removed evidence",
      12,
      (id) => boundedText(id, "removed evidence ID", 4096),
    ),
    prerequisites: uniqueValues(
      request.prerequisites,
      "prerequisite",
      32,
      taskId,
    ),
    evidenceIds: uniqueValues(
      request.evidenceIds,
      "evidence ID",
      64,
      (id) => boundedText(id, "evidence ID", 4096),
    ),
  };
}

function openPrivateDatabase(path: string, readOnly = false): DatabaseSync {
  const resolved = resolve(path);
  if (!readOnly) {
    try {
      Deno.openSync(resolved, { write: true, createNew: true, mode: 0o600 })
        .close();
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
  }
  const info = Deno.lstatSync(resolved);
  if (
    !info.isFile || info.isSymlink || (info.nlink ?? 1) !== 1 ||
    (info.mode !== null && (info.mode & 0o077) !== 0)
  ) {
    throw new Error(
      "Adaptive database must be a regular file accessible only to its owner",
    );
  }
  return new DatabaseSync(resolved, { readOnly });
}

/** Read settlement separately from a result committed during a recheck worker turn. */
export function readSentinelDedicatedRecheckSettlements(
  path: string,
  runId: string,
  evidenceRevision: number,
): ReadonlyMap<
  string,
  { findingId: string; evidenceId: string; completed: boolean }
> {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return new Map();
    throw error;
  }
  try {
    return readDedicatedRecheckSettlements(db, runId, evidenceRevision);
  } finally {
    db.close();
  }
}

function readDedicatedRecheckSettlements(
  db: DatabaseSync,
  runId: string,
  evidenceRevision: number,
) {
  if (
    !db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_evidence_revisions'",
    ).get()
  ) return new Map();
  return new Map(
    db.prepare(`
      SELECT task.id,
        CASE WHEN json_extract(task.plannerRound, '$.findingFollowup.nativeRepositoryVisibility') IS NOT NULL
          THEN 'repository-visibility:' || substr(task.id, 10)
          ELSE task.nodeId END AS evidenceId,
        COALESCE(json_extract(task.plannerRound, '$.recheckFindingId'),
          json_extract(task.plannerRound, '$.findingFollowup.findingId')) AS findingId,
        (
          SELECT event FROM adaptive_events AS settlement
          WHERE settlement.revision = task.revision AND settlement.taskId = task.id
            AND settlement.event IN ('model_review_completed', 'model_review_failed',
              'model_review_interrupted', 'model_review_lease_expired', 'model_review_stopped',
              'model_review_paused', 'model_review_authorization_wait')
          ORDER BY settlement.rowid DESC LIMIT 1
        ) AS settlement
      FROM adaptive_tasks AS task
      JOIN adaptive_evidence_revisions AS evidence ON evidence.revision = task.revision
      WHERE evidence.goalId = ? AND evidence.evidenceNumber = ?
        AND ((task.kind = 'review_evidence' AND
          json_extract(task.plannerRound, '$.recheckFindingId') IS NOT NULL)
          OR (task.kind = 'trace' AND
          json_extract(task.plannerRound, '$.findingFollowup.nativeRepositoryVisibility') IS NOT NULL))
    `).all(runId, evidenceRevision).map((row) =>
      [
        String(row.id),
        {
          findingId: String(row.findingId),
          evidenceId: String(row.evidenceId),
          completed: row.settlement === "model_review_completed",
        },
      ] as const
    ),
  );
}

function passingRecheckSettled(
  settlements: ReturnType<typeof readDedicatedRecheckSettlements>,
  receipt: SentinelWorkerFindingRecheckRecord,
) {
  const assignment = settlements.get(receipt.taskId);
  return !assignment || (assignment.completed &&
    assignment.findingId === receipt.findingId &&
    assignment.evidenceId === receipt.evidenceId);
}

/** Read through a separate read-only connection during checkpoint reconciliation. */
export function readAdaptiveOperatorTrafficHint(
  path: string,
  id: number,
  revision: number,
  runId: string,
  assetId: string,
  selected: SentinelHintTrafficReference,
) {
  const db = openPrivateDatabase(path, true);
  try {
    if (
      !db.prepare("PRAGMA table_info(adaptive_case_hints)").all().some((
        { name },
      ) => name === "trafficReference")
    ) return;
    const row = db.prepare(`
      SELECT hint.assetIds, hint.trafficReference
      FROM adaptive_case_hints AS hint
      JOIN adaptive_operator_case_hint_requests AS request ON request.hintId = hint.id
      WHERE hint.id = ? AND hint.evidenceRevision = ? AND request.runId = ?
        AND request.operatorScope = 'owner'
    `).get(id, revision, runId);
    if (
      !row || typeof row.assetIds !== "string" ||
      typeof row.trafficReference !== "string"
    ) return;
    const assets = normalizeSentinelHintAssets(JSON.parse(row.assetIds));
    const ref: unknown = JSON.parse(row.trafficReference);
    if (
      !isDeepStrictEqual(assets, [assetId]) ||
      !isSentinelHintTrafficSelection(ref)
    ) return;
    return sentinelHintTrafficReferences(ref).find(({ evidenceId, digest }) =>
      evidenceId === selected.evidenceId && digest === selected.digest
    );
  } finally {
    db.close();
  }
}

function openWorkerNarrativeJournal(db: DatabaseSync) {
  return createAssignmentObservationJournal(
    db,
    "adaptive_worker_narratives",
    "adaptive_tasks",
    "worker-narrative",
    readWorkerNarrativeReceipt,
    "source_step",
  );
}

export type WorkerNarrativeRecoverySelector =
  | { readonly resultSha256: string }
  | {
    readonly stepIndex: number;
    readonly sourceSha256: string;
    readonly argsDigest: string;
  };

export function readAdaptiveWorkerNarrative(
  path: string,
  runId: string,
  evidenceRevision: number,
  select:
    | { id: string }
    | ({ taskId: string } & WorkerNarrativeRecoverySelector),
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  try {
    if (!hasAdaptiveObservationSchema(db)) return;
    const map = db.prepare(
      "SELECT revision, goalId FROM adaptive_evidence_revisions WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1",
    ).get(evidenceRevision);
    if (map?.goalId !== runId || typeof map.revision !== "string") return;
    const journal = openWorkerNarrativeJournal(db);
    if ("id" in select) return journal.readById(map.revision, select.id);
    const records = journal.listByAssignment(
      map.revision,
      select.taskId,
      evidenceRevision,
    );
    if ("resultSha256" in select) {
      return records.find((record) =>
        createHash("sha256")
          .update(JSON.stringify({ _classification: "INTERNAL", ...record }))
          .digest("hex") === select.resultSha256
      );
    }
    const occupied = records.find(({ stepIndex }) =>
      stepIndex === select.stepIndex
    );
    return (occupied ? [occupied] : records).find(({ stepIndex, receipt }) => {
      return stepIndex <= select.stepIndex &&
        receipt.sourceSha256 === select.sourceSha256 &&
        createHash("sha256").update(JSON.stringify(
            workerNarrativeArguments(receipt),
          )).digest("hex") === select.argsDigest;
    });
  } finally {
    db.close();
  }
}

/** Select an exact typed result, then reauthorize its source before use. */
export function readAdaptiveRepositoryVisibility(
  path: string,
  runId: string,
  evidenceRevision: number,
  taskId: string,
  assetId: string,
  committedOnly = false,
) {
  const db = openPrivateDatabase(path, true);
  try {
    if (
      !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_repository_visibility_results'",
      ).get()
    ) return;
    const row = db.prepare(`SELECT result.receipt, result.sourceStepIndex
      FROM adaptive_repository_visibility_results AS result
      JOIN adaptive_tasks AS task ON task.id = result.taskId AND task.revision = result.revision
      JOIN adaptive_evidence_revisions AS mapping ON mapping.revision = result.revision
      WHERE mapping.goalId = ? AND mapping.evidenceNumber = ?
      AND result.evidenceRevision = ? AND task.id = ? AND task.nodeId = ?
      AND (? = 0 OR result.sourceStepIndex IS NOT NULL)`)
      .get(
        runId,
        evidenceRevision,
        evidenceRevision,
        taskId,
        assetId,
        Number(committedOnly),
      );
    if (typeof row?.receipt !== "string") return;
    const receipt = repositoryVisibilityReceipt(JSON.parse(row.receipt));
    if (!receipt || receipt.evidenceRevision !== evidenceRevision) return;
    const projection = projectRepositoryVisibility(receipt, taskId, assetId);
    return {
      receipt,
      projection,
      ...(typeof row.sourceStepIndex === "number" &&
        {
          reference: repositoryVisibilityReference({
            taskId,
            sourceStepIndex: row.sourceStepIndex,
            resultSha256: createHash("sha256").update(
              JSON.stringify(projection),
            ).digest("hex"),
          }),
        }),
    };
  } finally {
    db.close();
  }
}

export function readAdaptivePeerWorkerReview(
  path: string,
  id: string,
  target: string,
  revisions: readonly string[],
) {
  const db = openPrivateDatabase(path, true);
  try {
    const task = db.prepare(
      "SELECT revision, plannerRound FROM adaptive_tasks WHERE id = ? AND nodeId = ? AND status = 'completed'",
    ).get(taskId(id), target);
    if (
      typeof task?.revision !== "string" ||
      !revisions.includes(task.revision) ||
      typeof task.plannerRound !== "string"
    ) return;
    return parseSentinelPeerWorkerReview(
      JSON.parse(task.plannerRound).peerWorkerReview,
    );
  } finally {
    db.close();
  }
}

export function readAdaptiveSourceSnapshotReferences(path: string) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  try {
    const tables = db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
    );
    const available = [
      { table: "adaptive_note_steps", column: "steps" },
      { table: "adaptive_model_reads", column: "plannerReads" },
      { table: "adaptive_worker_progress", column: "steps" },
    ].filter(({ table }) => tables.get(table));
    const selects = available.map(({ table, column }) => `
      SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
        json_extract(source.value, '$.snapshotDigest') AS digest
      FROM ${table} AS trace,
        json_each(trace.${column}) AS step,
        json_each(json_array(
          json_extract(step.value, '$.sourceSnapshots'),
          json_extract(step.value, '$.aliasMapping.sources'),
          json_extract(step.value, '$.peerFinding.mappingSources')
        )) AS citations,
        json_each(citations.value) AS source
      WHERE json_type(source.value, '$.snapshotDigest') = 'text'
    `);
    if (
      db.prepare(
        "SELECT 1 FROM pragma_table_info('adaptive_tasks') WHERE name = 'plannerRound'",
      ).get()
    ) {
      selects.push(
        `
        SELECT DISTINCT json_extract(citation.value, '$.sourceCaseId') AS caseId,
          json_extract(citation.value, '$.snapshotDigest') AS digest
        FROM adaptive_tasks AS task,
          json_each(task.plannerRound, '$.peerFindingCitations') AS citation
        WHERE json_type(citation.value, '$.snapshotDigest') = 'text'
      `,
        `
        SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
          json_extract(source.value, '$.snapshotDigest') AS digest
        FROM adaptive_tasks AS task,
          json_each(task.plannerRound, '$.peerFindingCitations') AS citation,
          json_each(citation.value, '$.mappingSources') AS source
      `,
      );
    }
    if (tables.get("adaptive_alias_read_proofs")) {
      selects.push(`
        SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
          json_extract(source.value, '$.snapshotDigest') AS digest
        FROM adaptive_alias_read_proofs AS proof, json_each(proof.sources) AS source
      `);
    }
    return selects.length ? db.prepare(selects.join(" UNION ")).all() : [];
  } finally {
    db.close();
  }
}

/** Find committed model reviews that consulted an exact shared asset snapshot. */
export function readAdaptiveAssetSnapshotCitations(
  path: string,
  source: { caseId: string; digest: string; asset: string },
  limit: number,
  offset = 0,
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
  try {
    const tables = db.prepare(`SELECT count(*) AS count FROM sqlite_schema
      WHERE type = 'table' AND name IN ('adaptive_note_steps', 'adaptive_evidence_revisions')`)
      .get();
    if (tables?.count !== 2) return [];
    return db.prepare(`
      SELECT DISTINCT mapping.evidenceNumber AS revision, review.taskId
      FROM adaptive_model_reviews review
      JOIN adaptive_note_steps trace ON trace.note_id = review.noteId
      JOIN adaptive_tasks task ON task.id = review.taskId
      JOIN adaptive_evidence_revisions mapping ON mapping.revision = task.revision,
        json_each(trace.steps) AS step,
        json_each(step.value, '$.sourceSnapshots') AS citation
      WHERE task.status = 'completed'
        AND mapping.rowid = (
          SELECT MAX(rowid) FROM adaptive_evidence_revisions
          WHERE evidenceNumber = mapping.evidenceNumber
        )
        AND json_extract(step.value, '$.outcome') = 'returned'
        AND json_extract(citation.value, '$.caseId') = ?
        AND json_extract(citation.value, '$.snapshotDigest') = ?
        AND json_extract(citation.value, '$.assetId') = ?
      ORDER BY revision DESC, review.taskId
      LIMIT ? OFFSET ?
    `).all(source.caseId, source.digest, source.asset, limit, offset).map((
      row,
    ) => ({
      revision: Number(row.revision),
      focusId: `observation:adaptive:review:${row.taskId}`,
    }));
  } finally {
    db.close();
  }
}

function decodeWorkflowObservation(row: Row): AdaptiveWorkflowObservation {
  const evidenceRevision = Number(row.evidenceRevision);
  const receipt = readSentinelGitHubWorkflowReadReceipt(
    JSON.parse(String(row.receipt)),
    evidenceRevision,
  );
  if (!receipt) {
    throw new Error("Invalid committed Sentinel workflow observation");
  }
  return {
    id: String(row.id),
    taskId: String(row.taskId),
    targetId: String(row.targetId),
    evidenceRevision,
    stepIndex: Number(row.stepIndex),
    receipt,
  };
}

/** Reopen a committed peer publication under the caller's already-validated scope. */
export function readCommittedSentinelPeerWorkflowObservation(
  path: string,
  scope: {
    runId: string;
    taskId: string;
    evidenceRevision: number;
    targetId: string;
  },
  id: string,
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (
      !hasAdaptiveObservationSchema(db) || !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_workflow_observations'",
      ).get()
    ) return;
    const row = db.prepare(`
      SELECT observation.* FROM adaptive_workflow_observations AS observation
      JOIN adaptive_active AS active ON active.revision = observation.revision AND active.singleton = 1
      JOIN (
        SELECT revision, goalId FROM adaptive_evidence_revisions
        WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
      ) AS evidence ON evidence.revision = observation.revision
      WHERE evidence.goalId = ? AND observation.id = ? AND observation.targetId = ?
        AND observation.evidenceRevision = ? AND observation.taskId != ?
    `).get(
      scope.evidenceRevision,
      scope.runId,
      id,
      scope.targetId,
      scope.evidenceRevision,
      scope.taskId,
    );
    return row ? decodeWorkflowObservation(row) : undefined;
  } finally {
    db.close();
  }
}

/** Read one goal-proof candidate from the current, identity-bound task revision. */
export function readSentinelCompletedGoalTask(
  path: string,
  scope: AdaptiveEvidenceRevision & {
    readonly revisions: readonly [string, string];
  },
  id: string,
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (!hasAdaptiveObservationSchema(db)) return;
    const row = db.prepare(`
      SELECT task.* FROM adaptive_tasks AS task
      JOIN adaptive_active AS active ON active.revision = task.revision AND active.singleton = 1
      JOIN (
        SELECT revision, goalId, goalLabel FROM adaptive_evidence_revisions
        WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
      ) AS evidence ON evidence.revision = task.revision
      WHERE task.id = ? AND task.status = 'completed' AND task.observation IS NOT NULL
        AND evidence.goalId = ? AND evidence.goalLabel = ?
        AND task.revision IN (?, ?)
    `).get(
      scope.number,
      taskId(id),
      scope.goal.id,
      scope.goal.label,
      ...scope.revisions,
    );
    const task = row && decodeTask(row);
    return task?.factSatisfaction?.protectedRepositoryVerdict ||
        task?.plannerRound?.workerNarrativeId ||
        task?.plannerRound?.repositoryVisibility ||
        task?.plannerRound?.sourceEvidence?.some(({ contextOnly }) =>
          contextOnly
        )
      ? undefined
      : task;
  } finally {
    db.close();
  }
}

function hasAdaptiveObservationSchema(db: DatabaseSync): boolean {
  return db.prepare("PRAGMA application_id").get()?.application_id ===
      APPLICATION_ID &&
    db.prepare("PRAGMA user_version").get()?.user_version === VERSION &&
    !!db.prepare(`SELECT 1 FROM sqlite_schema
      WHERE type = 'table' AND name = 'adaptive_evidence_revisions'`).get();
}

/** Read recipient identity during reconciliation without starting a writer. */
export function readSentinelEvidenceTaskRecipients(
  path: string,
  revision: number,
  runId: string,
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return;
    throw error;
  }
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (!hasAdaptiveObservationSchema(db)) return;
    const rows = db.prepare(`
      SELECT task.id, task.kind, task.nodeId FROM (
        SELECT revision, goalId FROM adaptive_evidence_revisions
        WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
      ) AS mapping LEFT JOIN adaptive_tasks AS task ON task.revision = mapping.revision
      WHERE mapping.goalId = ? ORDER BY task.rowid
    `).all(revision, runId);
    if (!rows.length) return;
    return rows.flatMap(({ id, kind, nodeId }) =>
      typeof id === "string" && typeof kind === "string"
        ? [{
          id,
          kind,
          nodeId: typeof nodeId === "string" ? nodeId : undefined,
        }]
        : []
    );
  } finally {
    db.close();
  }
}

/** Page only authorized task activity. The cursor indexes visible events. */
export function readScopedSentinelWorkerActivity(
  path: string,
  evidenceRevision: number,
  runId: string,
  taskIds: readonly string[],
  before?: number,
) {
  const empty = { history: [], historyCursor: null };
  if (!taskIds.length) return empty;
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return empty;
    throw error;
  }
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (!hasAdaptiveObservationSchema(db)) return empty;
    const rows = db.prepare(`
      WITH mapping AS (
        SELECT revision, goalId FROM adaptive_evidence_revisions
        WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
      ), visible AS (
        SELECT row_number() OVER (ORDER BY activity.rowid) AS cursor,
          activity.revision, activity.taskId, activity.event, activity.attempt,
          activity.at, task.kind, task.nodeId
        FROM adaptive_events AS activity
        JOIN mapping ON activity.revision = mapping.revision
        JOIN adaptive_tasks AS task ON task.id = activity.taskId AND task.revision = mapping.revision
        WHERE mapping.goalId = ? AND task.id IN (SELECT value FROM json_each(?))
      )
      SELECT * FROM visible WHERE (? IS NULL OR cursor < ?)
      ORDER BY cursor DESC LIMIT 101
    `).all(
      evidenceRevision,
      runId,
      JSON.stringify(taskIds),
      before ?? null,
      before ?? null,
    );
    return {
      history: rows.slice(0, 100).map((row) => ({
        cursor: Number(row.cursor),
        revision: String(row.revision),
        taskId: String(row.taskId),
        event: String(row.event),
        attempt: Number(row.attempt),
        at: new Date(Number(row.at)).toISOString(),
        kind: typeof row.kind === "string" ? row.kind : undefined,
        nodeId: typeof row.nodeId === "string" ? row.nodeId : undefined,
        note: null,
      })),
      historyCursor: rows.length > 100 ? Number(rows[99].cursor) : null,
    };
  } finally {
    db.close();
  }
}

/** Read committed results from the exact archived evidence revision without opening a writer. */
export function querySentinelWorkerObservations(
  path: string,
  revision: number,
  request:
    | { readonly task: string; readonly runId?: string }
    | {
      readonly query: string;
      readonly offset: number;
      readonly allowedTaskIds?: readonly string[];
      readonly metadataOnly?: boolean;
      readonly saved?: { runId: string; ids: readonly string[] };
    },
) {
  let db: DatabaseSync;
  try {
    db = openPrivateDatabase(path, true);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
  try {
    db.exec("PRAGMA busy_timeout = 250");
    if (!hasAdaptiveObservationSchema(db)) return undefined;
    if ("task" in request && request.runId !== undefined) {
      const row = db.prepare(`
        SELECT task.observation FROM adaptive_tasks AS task
        JOIN (
          SELECT revision, goalId FROM adaptive_evidence_revisions
          WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
        ) AS evidence ON evidence.revision = task.revision
        WHERE task.status = 'completed' AND task.id = ? AND evidence.goalId = ?
      `).get(revision, taskId(request.task), request.runId);
      return typeof row?.observation === "string" ? row.observation : undefined;
    }
    const lookup = `FROM adaptive_tasks WHERE status = 'completed'
      AND observation IS NOT NULL AND revision = (
        SELECT revision FROM adaptive_evidence_revisions WHERE evidenceNumber = ?
        ORDER BY rowid DESC LIMIT 1
      )`;
    if ("task" in request) {
      const row = db.prepare(
        `SELECT observation ${lookup} AND id = ?`,
      ).get(revision, taskId(request.task));
      return typeof row?.observation === "string" ? row.observation : undefined;
    }
    const scopedFilter = request.allowedTaskIds === undefined
      ? ""
      : " AND id IN (SELECT value FROM json_each(?))";
    const scope = request.allowedTaskIds === undefined
      ? []
      : [JSON.stringify(request.allowedTaskIds)];
    if (request.saved) {
      const mapping = db.prepare(`SELECT goalId FROM adaptive_evidence_revisions
        WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1`).get(revision);
      if (mapping?.goalId !== request.saved.runId) return;
      const row = db.prepare(`SELECT id, kind, substr(nodeId, 1, 100) AS nodeId,
        substr(json_extract(observation, '$.summary'), 1, 96) AS summary
        ${lookup}${scopedFilter} AND id = ? AND (instr(lower(observation), lower(?)) > 0
          OR instr(lower(COALESCE(nodeId, '')), lower(?)) > 0)`);
      const observations = request.saved.ids.flatMap((id) => {
        const retained = row.get(
          revision,
          ...scope,
          taskId(id),
          request.query,
          request.query,
        );
        return retained ? [retained] : [];
      });
      if (observations.length !== request.saved.ids.length) return;
      return { observations, nextOffset: null };
    }
    // Operator metadata search cannot infer raw observation contents through a match or cursor.
    const searchable = request.metadataOnly
      ? "id || ' ' || kind"
      : "observation";
    const rows = db.prepare(`SELECT id, kind, substr(nodeId, 1, 100) AS nodeId,
      substr(json_extract(observation, '$.summary'), 1, 96) AS summary
      ${lookup}${scopedFilter} AND (instr(lower(${searchable}), lower(?)) > 0
        OR instr(lower(COALESCE(nodeId, '')), lower(?)) > 0)
      ORDER BY rowid DESC LIMIT 6 OFFSET ?`)
      .all(revision, ...scope, request.query, request.query, request.offset);
    return {
      observations: rows.slice(0, 5),
      nextOffset: rows.length > 5 ? request.offset + 5 : null,
    };
  } finally {
    db.close();
  }
}

export function readSentinelQueuedCancellations(
  path: string,
  evidenceRevision: number,
) {
  try {
    const db = openPrivateDatabase(path, true);
    try {
      return db.prepare(`
        SELECT activity.note, task.nodeId FROM adaptive_events AS activity
        JOIN adaptive_tasks AS task ON task.id = activity.taskId AND task.revision = activity.revision
        WHERE activity.event = 'operator_task_cancellation'
          AND json_extract(CASE WHEN json_valid(activity.note) THEN activity.note END, '$.evidenceRevision') = ?
        ORDER BY activity.rowid DESC LIMIT 3
      `).all(evidenceRevision).map((row) => ({
        ...JSON.parse(String(row.note)) as SentinelQueuedCancellationReceipt,
        ...(typeof row.nodeId === "string" && { nodeId: row.nodeId }),
      }));
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return [];
    throw error;
  }
}

function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function initialize(db: DatabaseSync): void {
  db.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF",
  );
  transaction(db, () => {
    const applicationId = db.prepare("PRAGMA application_id").get()
      ?.application_id;
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (applicationId === APPLICATION_ID && version === VERSION) {
      db.exec(
        "CREATE INDEX IF NOT EXISTS adaptive_events_by_task ON adaptive_events(revision, taskId)",
      );
      if (
        !db.prepare("PRAGMA table_info(adaptive_events)").all().some(
          ({ name }) => name === "removedEvidenceIds",
        )
      ) {
        db.exec(
          "ALTER TABLE adaptive_events ADD COLUMN removedEvidenceIds TEXT",
        );
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "reviewedFrom",
        )
      ) {
        db.exec("ALTER TABLE adaptive_tasks ADD COLUMN reviewedFrom TEXT");
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "plannerRound",
        )
      ) {
        db.exec("ALTER TABLE adaptive_tasks ADD COLUMN plannerRound TEXT");
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "plannerPriority",
        )
      ) {
        db.exec(
          "ALTER TABLE adaptive_tasks ADD COLUMN plannerPriority INTEGER",
        );
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "operatorPriority",
        )
      ) {
        db.exec(
          "ALTER TABLE adaptive_tasks ADD COLUMN operatorPriority INTEGER",
        );
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "retirementReason",
        )
      ) {
        db.exec("ALTER TABLE adaptive_tasks ADD COLUMN retirementReason TEXT");
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "dependencyRecommendation",
        )
      ) {
        db.exec(
          "ALTER TABLE adaptive_tasks ADD COLUMN dependencyRecommendation TEXT",
        );
      }
      if (
        !db.prepare("PRAGMA table_info(adaptive_tasks)").all().some(
          ({ name }) => name === "factSatisfaction",
        )
      ) db.exec("ALTER TABLE adaptive_tasks ADD COLUMN factSatisfaction TEXT");
      return;
    }
    if (
      applicationId !== 0 || version !== 0 ||
      db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()
    ) {
      throw new Error("Invalid Sentinel adaptive database or version");
    }
    db.exec(`
      CREATE TABLE adaptive_revisions (
        revision TEXT PRIMARY KEY,
        openedAt INTEGER NOT NULL
      );
      CREATE TABLE adaptive_active (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        revision TEXT NOT NULL REFERENCES adaptive_revisions(revision)
      );
      CREATE TABLE adaptive_tasks (
        id TEXT PRIMARY KEY,
        revision TEXT NOT NULL REFERENCES adaptive_revisions(revision),
        kind TEXT NOT NULL,
        nodeId TEXT,
        depth INTEGER,
        reason TEXT,
        evidenceIds TEXT NOT NULL,
        prerequisites TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','superseded')),
        attempts INTEGER NOT NULL DEFAULT 0,
        leaseToken TEXT,
        leaseExpiresAt INTEGER,
        observation TEXT,
        reviewedFrom TEXT,
        plannerRound TEXT,
        plannerPriority INTEGER,
        operatorPriority INTEGER,
        retirementReason TEXT,
        dependencyRecommendation TEXT,
        factSatisfaction TEXT
      );
      CREATE INDEX adaptive_tasks_by_revision ON adaptive_tasks(revision, status);
      CREATE TABLE adaptive_dependencies (
        taskId TEXT NOT NULL REFERENCES adaptive_tasks(id),
        dependencyId TEXT NOT NULL REFERENCES adaptive_tasks(id),
        PRIMARY KEY(taskId, dependencyId)
      );
      CREATE TABLE adaptive_events (
        revision TEXT NOT NULL REFERENCES adaptive_revisions(revision),
        taskId TEXT NOT NULL REFERENCES adaptive_tasks(id),
        event TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        at INTEGER NOT NULL,
        note TEXT,
        removedEvidenceIds TEXT
      );
      CREATE INDEX adaptive_events_by_revision ON adaptive_events(revision);
      CREATE INDEX adaptive_events_by_task ON adaptive_events(revision, taskId);
      CREATE TABLE adaptive_notes (
        revision TEXT NOT NULL REFERENCES adaptive_revisions(revision),
        taskId TEXT REFERENCES adaptive_tasks(id),
        note TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX adaptive_notes_by_revision ON adaptive_notes(revision);
      PRAGMA application_id = ${APPLICATION_ID};
      PRAGMA user_version = ${VERSION};
    `);
  });
}

function decodeTask(row: Row): AdaptiveTask {
  const { id, revision, kind, nodeId, depth, reason, observation } = row;
  return {
    id: String(id),
    revision: String(revision),
    kind: kind as AdaptiveTaskKind,
    ...(typeof nodeId === "string" && { nodeId }),
    ...(depth !== null && { depth: Number(depth) }),
    ...(typeof reason === "string" && { reason }),
    ...(typeof row.plannerRound === "string" && {
      plannerRound: normalizePlannerRound(JSON.parse(row.plannerRound)),
    }),
    ...(typeof row.factSatisfaction === "string" && {
      factSatisfaction: JSON.parse(
        row.factSatisfaction,
      ) as AdaptiveFactSatisfaction,
    }),
    status: row.cancelled ? "cancelled" : row.status as AdaptiveTaskStatus,
    attempts: Number(row.attempts),
    ...(row.prioritized && { prioritized: true }),
    ...(typeof row.operatorPriority === "number" && {
      operatorPriority: row.operatorPriority,
    }),
    ...(row.status === "queued" && typeof row.plannerPriority === "number" && {
      plannerPriority: row.plannerPriority,
    }),
    ...(typeof row.reviewedFrom === "string" &&
      { reviewedFrom: row.reviewedFrom }),
    ...(row.status === "queued" && typeof row.retirementReason === "string" && {
      retirementReason: row.retirementReason,
    }),
    ...(row.status === "queued" &&
      typeof row.dependencyRecommendation === "string" && {
      dependencyRecommendation: JSON.parse(row.dependencyRecommendation),
    }),
    evidenceIds: JSON.parse(String(row.evidenceIds)),
    prerequisites: JSON.parse(String(row.prerequisites)),
    ...(typeof observation === "string" &&
      { observation: JSON.parse(observation) }),
    ...(row.leaseExpiresAt !== null && {
      leaseExpiresAt: new Date(Number(row.leaseExpiresAt)).toISOString(),
    }),
  };
}

function observationJson(value: unknown) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Sentinel adaptive observation must be a JSON object");
  }
  const encoded = JSON.stringify(value);
  const bytes = encoded?.length <= MAX_OBSERVATION_BYTES
    ? new TextEncoder().encode(encoded).length
    : Infinity;
  if (!encoded?.startsWith("{") || bytes > MAX_OBSERVATION_BYTES) {
    throw new Error("Invalid or oversized Sentinel adaptive observation");
  }
  return { encoded, bytes };
}

function reportLimit(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 1000) {
    throw new Error("Sentinel adaptive report limit must be 1–1000");
  }
  return value;
}

export interface AdaptiveIncidentImpactSource {
  readonly targetId: string;
  readonly sourceId: string;
}

export interface AdaptiveVerificationReviewSource {
  readonly targetId: string;
  readonly sourceId: string;
  readonly evidenceId: string;
}

export interface AdaptiveVerificationReviewCandidate
  extends AdaptiveVerificationReviewSource {
  readonly sourceObservationDigest: string;
}

export interface AdaptiveEvidenceRevision {
  readonly number: number;
  readonly unavailableAssignments?: readonly string[];
  readonly goal: { readonly id: string; readonly label: string };
}

/** Trusted operator assignment input already validated against the current graph. */
export interface AdaptiveOperatorAssignmentIntentInput {
  readonly requestId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly adaptiveRevision: string;
  readonly task: AdaptiveTaskRequest;
  readonly reason: string;
  readonly question?: string;
  readonly takeOverQueued?: boolean;
  readonly prioritize?: true;
  readonly priorityRank?: number;
}

export interface AdaptiveOperatorAssignmentIntentReceipt {
  readonly requestId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly adaptiveRevision: string;
  readonly taskId: string;
  readonly kind: AdaptiveTaskKind;
  readonly nodeId?: string;
  readonly depth?: number;
  readonly recheckFindingId?: string;
  readonly recheckNote?: string;
  readonly recheckBaseline?: AdaptiveRecheckBaseline;
  readonly passingRecheckForFindingId?: string;
  readonly sourceEvidence?: readonly AdaptiveReviewedAssignmentSource[];
  readonly question?: string;
  readonly findingFollowup?: AdaptiveFindingFollowup;
  readonly graphRelationship?: SentinelGraphFactRequirement;
  readonly prioritizeNext?: true;
  readonly priorityRank?: number;
  readonly disposition: "enqueued" | "adopted" | "existing";
  readonly recordedAt: string;
}

export interface AdaptiveGraphAssignment {
  readonly kind: "trace" | "impact";
  readonly nodeId: string;
  readonly sourceEvidence?: readonly AdaptiveReviewedAssignmentSource[];
  readonly question?: string;
  readonly prioritizeNext?: true;
  readonly priorityRank?: number;
}

export interface AdaptiveGraphAssignmentBatch {
  readonly requestId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly adaptiveRevision: string;
  readonly assignments: readonly AdaptiveGraphAssignment[];
}

export interface AdaptiveGraphAssignmentBatchReceipt
  extends AdaptiveGraphAssignmentBatch {
  readonly receipts: readonly AdaptiveOperatorAssignmentIntentReceipt[];
}

export function normalizeSentinelAssignmentQuestion(
  value: unknown,
): string | undefined {
  return typeof value === "string" && !!value.trim() && value.length <= 600 &&
      !/[\p{Cc}\p{Cf}]/u.test(value) && redactCredentialText(value) === value
    ? value.trim()
    : undefined;
}

export function sentinelAssignmentQuestionDigest(question: string): string {
  return createHash("sha256").update(question).digest("hex");
}

function operatorAssignmentRequestId(value: unknown): string | undefined {
  return typeof value === "string" &&
      /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
    ? value.toLowerCase()
    : undefined;
}

/** A staged queue plan must be rebuilt from the newly committed task state. */
export class SentinelAdaptiveQueueChanged extends Error {
  constructor() {
    super("Sentinel adaptive queue changed during evidence rollover");
  }
}

interface LeaseRequest {
  readonly taskId: string;
  readonly leaseToken: string;
}

/** Open a local task store. Each public mutation is one SQLite transaction. */
export function openSentinelAdaptiveStore(path: string, now = Date.now) {
  const db = openPrivateDatabase(path);
  const observationJournal = createAssignmentObservationJournal(
    db,
    "adaptive_workflow_observations",
    "adaptive_tasks",
    "workflow-observation",
    readSentinelGitHubWorkflowReadReceipt,
  );
  const narrativeJournal = openWorkerNarrativeJournal(db);
  const settleEvidenceTask = createEvidenceTaskSettler(
    db,
    "adaptive_tasks",
    MAX_REVISION_OBSERVATION_BYTES,
  );
  const assignmentControls = createAssignmentControlJournal(
    db,
    "adaptive_worker_controls",
    "adaptive_tasks",
  );
  const assignmentLeases = createAssignmentLeaseJournal(
    db,
    "adaptive_model_reviews",
    "adaptive_tasks",
  );
  const checkpoints = createAssignmentCheckpointJournal(
    db,
    "adaptive_worker_checkpoints",
    "adaptive_tasks",
    now,
  );
  try {
    initialize(db);
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_reviews (
      taskId TEXT PRIMARY KEY REFERENCES adaptive_tasks(id),
      attempts INTEGER NOT NULL,
      token TEXT,
      availableAt INTEGER NOT NULL,
      noteId INTEGER,
      operatorRetry INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS adaptive_alias_read_proofs (
      proof TEXT PRIMARY KEY,
      sources TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS adaptive_worker_progress (
      taskId TEXT PRIMARY KEY REFERENCES adaptive_tasks(id),
      revision TEXT NOT NULL,
      steps TEXT NOT NULL,
      controlClaimSha256 TEXT
    );`);
    assignmentControls.initialize();
    const hasProgressAuthority = () =>
      db.prepare("PRAGMA table_info(adaptive_worker_progress)").all()
        .some(({ name }) => name === "controlClaimSha256");
    if (!hasProgressAuthority()) {
      transaction(db, () => {
        if (!hasProgressAuthority()) {
          db.exec(
            "ALTER TABLE adaptive_worker_progress ADD COLUMN controlClaimSha256 TEXT",
          );
        }
      });
    }
    const hasWorkflowAuthority = () =>
      db.prepare("PRAGMA table_info(adaptive_live_workflow_results)").all()
        .some(({ name }) => name === "controlClaimSha256");
    if (
      db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_live_workflow_results'",
      ).get() &&
      !hasWorkflowAuthority()
    ) {
      transaction(db, () => {
        if (!hasWorkflowAuthority()) {
          db.exec(
            "ALTER TABLE adaptive_live_workflow_results ADD COLUMN controlClaimSha256 TEXT",
          );
        }
      });
    }
    const hasReviewColumn = (column: string) =>
      db.prepare("PRAGMA table_info(adaptive_model_reviews)").all()
        .some(({ name }) => name === column);
    for (
      const [column, definition] of [
        ["noteId", "noteId INTEGER"],
        ["operatorRetry", "operatorRetry INTEGER NOT NULL DEFAULT 0"],
      ]
    ) {
      if (!hasReviewColumn(column)) {
        transaction(db, () => {
          if (!hasReviewColumn(column)) {
            db.exec(
              `ALTER TABLE adaptive_model_reviews ADD COLUMN ${definition}`,
            );
          }
        });
      }
    }
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_usage (
      evidenceRevision INTEGER PRIMARY KEY,
      calls INTEGER NOT NULL,
      inputTokens INTEGER NOT NULL,
      outputTokens INTEGER NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_worker_settings (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      workerLimit INTEGER NOT NULL CHECK (workerLimit > 0)
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_language (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      language TEXT NOT NULL
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_case_hints (
      id INTEGER PRIMARY KEY,
      evidenceRevision INTEGER NOT NULL,
      at INTEGER NOT NULL,
      text TEXT NOT NULL,
      assetIds TEXT
    )`);
    if (
      !db.prepare("PRAGMA table_info(adaptive_case_hints)").all().some((
        { name },
      ) => name === "assetIds")
    ) {
      db.exec("ALTER TABLE adaptive_case_hints ADD COLUMN assetIds TEXT");
    }
    if (
      !db.prepare("PRAGMA table_info(adaptive_case_hints)").all().some((
        { name },
      ) => name === "trafficReference")
    ) {
      db.exec(
        "ALTER TABLE adaptive_case_hints ADD COLUMN trafficReference TEXT",
      );
    }
    if (
      !db.prepare("PRAGMA table_info(adaptive_case_hints)").all().some((
        { name },
      ) => name === "analystObservation")
    ) {
      db.exec(
        "ALTER TABLE adaptive_case_hints ADD COLUMN analystObservation TEXT",
      );
    }
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_operator_case_hint_requests (
      requestId TEXT PRIMARY KEY,
      operatorScope TEXT NOT NULL,
      runId TEXT NOT NULL,
      hintId INTEGER NOT NULL REFERENCES adaptive_case_hints(id)
    )`);
    db.exec(`CREATE TABLE IF NOT EXISTS adaptive_verification_sources (
      revision TEXT NOT NULL REFERENCES adaptive_revisions(revision),
      targetId TEXT NOT NULL REFERENCES adaptive_tasks(id),
      sourceId TEXT NOT NULL REFERENCES adaptive_tasks(id),
      evidenceId TEXT NOT NULL,
      PRIMARY KEY (revision, targetId, sourceId)
    )`);
  } catch (error) {
    db.close();
    throw error;
  }

  const lookup = db.prepare("SELECT * FROM adaptive_tasks WHERE id = ?");
  const getActive = db.prepare(
    "SELECT revision FROM adaptive_active WHERE singleton = 1",
  );
  const priorityOrder = `COALESCE((
    SELECT CASE WHEN activity.event = 'prioritized' THEN activity.rowid ELSE 0 END
    FROM adaptive_events AS activity
    WHERE activity.revision = task.revision AND activity.taskId = task.id
      AND activity.event IN ('prioritized', 'priority_withdrawn', 'claimed')
    ORDER BY activity.rowid DESC LIMIT 1
  ), 0)`;
  const getRevisionTasks = db.prepare(
    `SELECT task.*, EXISTS (
      SELECT 1 FROM adaptive_events AS activity
      WHERE activity.revision = task.revision AND activity.taskId = task.id
        AND activity.event = 'cancelled'
    ) AS cancelled, (task.status = 'queued' AND ${priorityOrder} > 0) AS prioritized
    FROM adaptive_tasks AS task WHERE task.revision = ? ORDER BY task.rowid`,
  );
  const event = db.prepare(
    "INSERT INTO adaptive_events (revision, taskId, event, attempt, at, note) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const updateStatus = db.prepare(
    "UPDATE adaptive_tasks SET status = ?, leaseToken = NULL, leaseExpiresAt = NULL WHERE id = ?",
  );
  const revisions = db.prepare(
    "SELECT 1 FROM adaptive_revisions WHERE revision = ?",
  );

  const activeRevision = (): string | null => {
    const active = getActive.get()?.revision;
    return typeof active === "string" ? active : null;
  };
  function hintAssets(
    row: { assetIds?: unknown },
  ): { assetIds?: readonly string[] } {
    if (row.assetIds == null) return {};
    const assetIds = normalizeSentinelHintAssets(
      JSON.parse(String(row.assetIds)),
    );
    if (!assetIds) {
      throw new Error("Invalid saved Sentinel hint asset references");
    }
    return { assetIds };
  }

  function hintTraffic(row: { trafficReference?: unknown }) {
    if (row.trafficReference == null) return {};
    const trafficReference: unknown = JSON.parse(String(row.trafficReference));
    if (!isSentinelHintTrafficSelection(trafficReference)) {
      throw new Error("Invalid saved Sentinel hint traffic reference");
    }
    return { trafficReference };
  }

  function hintObservation(row: { analystObservation?: unknown }) {
    if (row.analystObservation == null) return {};
    const analystObservation = readAnalystObservation(
      JSON.parse(String(row.analystObservation)),
    );
    if (!analystObservation) {
      throw new Error("Invalid retained analyst observation");
    }
    return { analystObservation };
  }

  function readOperatorCaseHint(
    hint: string,
    revision: number,
    requestId: string,
    operatorScope: string,
    runId: string,
    anchors?: readonly string[],
    trafficReference?: SentinelHintTrafficSelection,
    analystObservation?: AdaptiveAnalystObservation,
  ) {
    const existing = db.prepare(`
      SELECT hint.id, hint.evidenceRevision, hint.at, hint.text, hint.assetIds, hint.trafficReference, hint.analystObservation, request.runId, request.operatorScope
      FROM adaptive_operator_case_hint_requests AS request
      JOIN adaptive_case_hints AS hint ON hint.id = request.hintId
      WHERE request.requestId = ?
    `).get(requestId);
    if (existing) {
      if (
        existing.evidenceRevision !== revision || existing.text !== hint ||
        existing.runId !== runId ||
        existing.operatorScope !== operatorScope ||
        !isDeepStrictEqual(hintAssets(existing).assetIds, anchors) ||
        !isDeepStrictEqual(
          hintTraffic(existing).trafficReference,
          trafficReference,
        ) ||
        !isDeepStrictEqual(
          hintObservation(existing).analystObservation,
          analystObservation,
        )
      ) return null;
      return {
        id: Number(existing.id),
        revision,
        at: new Date(Number(existing.at)).toISOString(),
        text: hint,
        ...(anchors && { assetIds: anchors }),
        ...hintTraffic(existing),
        ...hintObservation(existing),
      };
    }
  }

  function operatorHintBatchDigest(
    { runId, revision, hints }: AdaptiveOperatorHintBatch,
  ) {
    return createHash("sha256").update(JSON.stringify([runId, revision, hints]))
      .digest("hex");
  }

  function readOperatorHintBatch(
    batch: AdaptiveOperatorHintBatch,
  ): AdaptiveOperatorHintBatchReceipt | null | undefined {
    if (
      !db.prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'adaptive_operator_case_hint_batches'",
      ).get()
    ) return;
    const row = db.prepare(
      "SELECT digest, hintIds FROM adaptive_operator_case_hint_batches WHERE requestId = ?",
    ).get(batch.requestId);
    if (!row) return;
    if (row.digest !== operatorHintBatchDigest(batch)) return null;
    const hintIds: unknown = JSON.parse(String(row.hintIds));
    const { requestId, runId, revision, hints } = batch;
    if (
      !Array.isArray(hintIds) || hintIds.length !== hints.length ||
      !hints.every(
        ({ note, assetIds, trafficReference, analystObservation }, index) => {
          const hint = readOperatorCaseHint(
            note,
            revision,
            `${requestId}:${index}`,
            "owner",
            runId,
            assetIds,
            trafficReference,
            analystObservation,
          );
          return !!hint && hint.id === hintIds[index];
        },
      )
    ) return null;
    return { requestId, runId, revision, hintIds };
  }

  function appendCaseHint(
    hint: string,
    evidenceRevision: number,
    time: number,
    assetIds?: readonly string[],
    trafficReference?: SentinelHintTrafficSelection,
    analystObservation?: AdaptiveAnalystObservation,
  ) {
    const result = db.prepare(
      "INSERT INTO adaptive_case_hints (evidenceRevision, at, text, assetIds, trafficReference, analystObservation) VALUES (?, ?, ?, ?, ?, ?)",
    ).run(
      evidenceRevision,
      time,
      hint,
      assetIds ? JSON.stringify(assetIds) : null,
      trafficReference ? JSON.stringify(trafficReference) : null,
      analystObservation ? JSON.stringify(analystObservation) : null,
    );
    const revision = activeRevision();
    if (revision) {
      const affected = db.prepare(`SELECT id, attempts FROM adaptive_tasks
        WHERE revision = ? AND status = 'queued' AND dependencyRecommendation IS NOT NULL`)
        .all(revision);
      db.prepare(`UPDATE adaptive_tasks SET dependencyRecommendation = NULL
        WHERE revision = ? AND status = 'queued' AND dependencyRecommendation IS NOT NULL`)
        .run(revision);
      for (const task of affected) {
        event.run(
          revision,
          task.id,
          "plan_proposal_superseded",
          task.attempts,
          time,
          `Case hint #${result.lastInsertRowid} superseded the pending plan proposal.`,
        );
      }
    }
    return result;
  }
  const taskQueueWatermark = () =>
    Number(
      db.prepare(
        "SELECT COALESCE(MAX(rowid), 0) AS cursor FROM adaptive_events",
      ).get()?.cursor,
    );

  function setActive(revision: string, time: number) {
    const previous = activeRevision();
    if (previous === revision) return;
    checkpoints.retainRevision(revision);
    for (const table of workerBatchReadTables) {
      if (hasWorkerBatchReadTable(table)) {
        db.prepare(`DELETE FROM ${table} WHERE revision <> ?`).run(revision);
      }
    }
    if (hasGitHubWorkflowResultTable()) {
      db.prepare(
        "DELETE FROM adaptive_live_workflow_results WHERE revision <> ?",
      )
        .run(revision);
    }
    for (
      const row of db.prepare(
        "SELECT * FROM adaptive_tasks WHERE status IN ('queued','running') AND revision = ?",
      ).all(previous)
    ) {
      updateStatus.run("superseded", row.id);
      event.run(previous, row.id, "superseded", row.attempts, time, null);
    }
    db.prepare("INSERT OR IGNORE INTO adaptive_revisions VALUES (?, ?)").run(
      revision,
      time,
    );
    db.prepare(
      `INSERT INTO adaptive_active VALUES (1, ?)
      ON CONFLICT(singleton) DO UPDATE SET revision = excluded.revision`,
    ).run(revision);
    for (
      const row of db.prepare(
        `SELECT * FROM adaptive_tasks AS task
         WHERE status = 'superseded' AND revision = ?
           AND NOT EXISTS (
             SELECT 1 FROM adaptive_events AS activity
             WHERE activity.revision = task.revision AND activity.taskId = task.id
               AND activity.event = 'cancelled'
           )`,
      ).all(revision)
    ) {
      const recoverable = Number(row.attempts) < MAX_ADAPTIVE_TASK_ATTEMPTS;
      updateStatus.run(recoverable ? "queued" : "failed", row.id);
      event.run(
        revision,
        row.id,
        recoverable ? "requeued" : "failed",
        row.attempts,
        time,
        null,
      );
    }
  }

  const futureWorkflowEvents = db.prepare(`
    SELECT evidence.note, evidence.taskId FROM adaptive_events AS evidence
    JOIN adaptive_tasks AS source ON source.id = evidence.taskId
    JOIN adaptive_events AS gate ON gate.revision = evidence.revision
      AND gate.taskId = ? AND gate.event = 'queued'
    WHERE evidence.revision = ? AND source.nodeId = ?
      AND evidence.event = 'workflow_observation_committed'
      AND evidence.rowid > gate.rowid
    ORDER BY evidence.rowid DESC
  `);

  function futureWorkflowProofs(revision: string, task: AdaptiveTask) {
    const selector = task.plannerRound?.futureWorkflowOutcome;
    if (
      !selector || !task.nodeId || task.status !== "queued" || task.attempts ||
      task.prerequisites.length
    ) {
      return [];
    }
    const evidenceRevision = recordedEvidenceNumber(revision);
    return futureWorkflowEvents.all(task.id, revision, task.nodeId)
      .flatMap(({ note, taskId }) => {
        const proof = observationJournal.readById(revision, String(note));
        return proof && proof.taskId === taskId &&
            proof.targetId === task.nodeId &&
            proof.evidenceRevision === evidenceRevision &&
            futureWorkflowOutcomeMatches(selector, proof)
          ? [proof]
          : [];
      });
  }

  function validCommittedObservationCitation(
    revision: string,
    task: Pick<AdaptiveTask, "nodeId" | "prerequisites" | "plannerRound">,
  ) {
    const citation = task.plannerRound?.committedObservation;
    if (!citation) return true;
    const observation = observationJournal.readById(
      revision,
      citation.observationId,
    );
    return !!observation && task.nodeId === citation.targetId &&
      task.prerequisites.includes(citation.sourceTaskId) &&
      observation.taskId === citation.sourceTaskId &&
      observation.targetId === citation.targetId &&
      observation.evidenceRevision === citation.evidenceRevision &&
      observation.stepIndex === citation.sourceStepIndex &&
      observation.receipt.resultSha256 === citation.resultSha256;
  }

  function enqueue(
    revision: string,
    task: ReturnType<typeof normalizeTask>,
    time: number,
    destinationEvidence?: AdaptiveEvidenceRevision,
    settlingWorkflowGate = false,
  ) {
    if (task.plannerRound?.requiredWorkflowOutcome && !settlingWorkflowGate) {
      return false;
    }
    if (!validCommittedObservationCitation(revision, task)) return false;
    const carriedFrom = task.carriedFrom;
    const prior = carriedFrom ? lookup.get(carriedFrom) : undefined;
    if (carriedFrom) {
      if (
        typeof prior?.revision !== "string" || prior.revision === revision ||
        sentinelAdaptiveTaskId(prior.revision, task) !== task.carriedFrom
      ) {
        throw new Error(
          "Sentinel carryover must reference the same investigation in a prior plan.",
        );
      }
      if (task.revalidatedPeerFindingCitations && task.plannerRound) {
        const priorKeys = new Set(
          (decodeTask(prior).plannerRound?.peerFindingCitations ?? []).map(
            peerFindingKey,
          ),
        );
        if (
          !task.revalidatedPeerFindingCitations.every((citation) =>
            priorKeys.has(peerFindingKey(citation))
          )
        ) {
          throw new Error(
            "Sentinel revalidated peer finding must match an exact prior citation",
          );
        }
        task = {
          ...task,
          plannerRound: {
            ...task.plannerRound,
            peerFindingCitations: task.revalidatedPeerFindingCitations,
          },
        };
      }
      if (task.revalidatedAssignedTargetCitations && task.plannerRound) {
        const candidateKeys = new Set(
          destinationEvidence
            ? priorAssignedTargetCitationCandidates(
              carriedFrom,
              destinationEvidence.number,
              destinationEvidence.goal,
            ).map(({ citation }) => assignedTargetCitationKey(citation))
            : [],
        );
        if (
          !task.revalidatedAssignedTargetCitations.every((citation) =>
            candidateKeys.has(assignedTargetCitationKey(citation))
          )
        ) {
          throw new Error(
            "Sentinel historical assigned target citation has no exact prior saved receipt",
          );
        }
        task = {
          ...task,
          plannerRound: {
            ...task.plannerRound,
            priorAssignedTargetCitations:
              task.revalidatedAssignedTargetCitations,
          },
        };
      }
    }
    const existing = lookup.get(task.id);
    const dependencies = JSON.stringify(task.prerequisites);
    if (existing) {
      if (existing.prerequisites !== dependencies) {
        throw new Error(
          "Cannot change prerequisites on an existing Sentinel adaptive task",
        );
      }
      return;
    }
    if (task.carriedAssignedTargetCitations && task.plannerRound) {
      if (
        !validCarriedAssignedTargets(task, revision, (id) => {
          const row = lookup.get(id);
          return row ? decodeTask(row) : undefined;
        })
      ) {
        throw new Error(
          "Sentinel carried assigned target requires an exact completed carrier prerequisite",
        );
      }
      task = {
        ...task,
        plannerRound: {
          ...task.plannerRound,
          carriedAssignedTargetCitations: task.carriedAssignedTargetCitations,
          priorAssignedTargetCitations: uniqueAssignedTargetCitations(
            [],
            task.carriedAssignedTargetCitations,
          ),
        },
      };
    }
    for (const prerequisite of task.prerequisites) {
      if (lookup.get(prerequisite)?.revision !== revision) {
        throw new Error(
          "Sentinel adaptive prerequisites must be existing tasks in the same evidence revision",
        );
      }
    }
    if (
      task.reviewedFrom &&
      (!task.prerequisites.includes(task.reviewedFrom) ||
        lookup.get(task.reviewedFrom)?.status !== "completed")
    ) {
      throw new Error(
        "Sentinel review follow-up requires its completed source task",
      );
    }
    if (
      task.plannerRound?.sourceKind === "model_review" &&
      (!task.reviewedFrom || !hasCitedModelReview(task.reviewedFrom))
    ) {
      throw new Error(
        "Sentinel planner citation requires a saved model review",
      );
    }
    // Carryover candidates are persisted only when the current prerequisite
    // actually reused the same committed bytes. A queued or rerun source
    // remains a dependency and can be cited by a later planning round.
    if (prior && task.plannerRound?.workerSources) {
      const reused = db.prepare(`SELECT 1 FROM adaptive_events
        WHERE revision = ? AND taskId = ? AND event = 'result_reused'`);
      const original = new Map(
        taskWorkerSources(decodeTask(prior)).flatMap(({ taskId, kind }) => {
          const oldSource = lookup.get(taskId);
          return kind === "worker_result" &&
              oldSource?.revision === prior.revision &&
              oldSource.status === "completed" &&
              typeof oldSource.observation === "string"
            ? [
              [
                sentinelAdaptiveTaskId(revision, decodeTask(oldSource)),
                oldSource.observation,
              ] as const,
            ]
            : [];
        }),
      );
      const workerSources = task.plannerRound.workerSources.filter(
        ({ taskId, kind }) => {
          const source = lookup.get(taskId);
          return kind === "worker_result" &&
            typeof source?.observation === "string" &&
            source.observation === original.get(taskId) &&
            !!reused.get(revision, taskId);
        },
      );
      task = {
        ...task,
        plannerRound: {
          ...task.plannerRound,
          workerSources: workerSources.length ? workerSources : undefined,
        },
      };
    }
    if (
      !validWorkerSources(task, (id) => lookup.get(id)?.status === "completed")
    ) {
      throw new Error("Sentinel assignment requires completed cited sources");
    }
    let reusedObservation: string | null = null;
    if (
      task.reuseObservation && !task.reopened &&
      prior?.status === "completed" &&
      typeof prior.observation === "string" &&
      task.prerequisites.every((id) => lookup.get(id)?.status === "completed")
    ) {
      const budget = db.prepare(`
        SELECT COALESCE(SUM(length(CAST(observation AS BLOB))), 0) AS bytes
        FROM adaptive_tasks WHERE revision = ?
      `).get(revision);
      const bytes = new TextEncoder().encode(prior.observation).length;
      if (Number(budget?.bytes) + bytes <= MAX_REVISION_OBSERVATION_BYTES) {
        reusedObservation = prior.observation;
      }
    }
    db.prepare(`
      INSERT INTO adaptive_tasks
        (id, revision, kind, nodeId, depth, reason, evidenceIds, prerequisites, status, observation, reviewedFrom, plannerRound)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      task.id,
      revision,
      task.kind,
      task.nodeId ?? null,
      task.depth ?? null,
      task.reason ?? null,
      JSON.stringify(task.evidenceIds),
      dependencies,
      reusedObservation === null ? "queued" : "completed",
      reusedObservation,
      task.reviewedFrom ?? null,
      task.plannerRound ? JSON.stringify(task.plannerRound) : null,
    );
    for (const prerequisite of task.prerequisites) {
      const dependency = lookup.get(prerequisite);
      if (dependency?.status === "queued" && dependency.retirementReason) {
        db.prepare(
          "UPDATE adaptive_tasks SET retirementReason = NULL WHERE id = ?",
        )
          .run(prerequisite);
        event.run(
          revision,
          prerequisite,
          "retirement_withdrawn",
          dependency.attempts,
          time,
          "A new investigation needs this prerequisite.",
        );
      }
      if (
        dependency?.status === "queued" && dependency.dependencyRecommendation
      ) {
        dismissDependencyGroup(
          revision,
          String(prerequisite),
          "A new investigation needs this prerequisite.",
        );
      }
      db.prepare("INSERT INTO adaptive_dependencies VALUES (?, ?)").run(
        task.id,
        prerequisite,
      );
    }
    if (reusedObservation === null) {
      event.run(revision, task.id, "queued", 0, time, task.reason ?? null);
    }
    if (task.carriedFrom) {
      event.run(
        revision,
        task.id,
        reusedObservation !== null
          ? "result_reused"
          : task.reopened
          ? "reopened"
          : "carried_forward",
        0,
        time,
        reusedObservation !== null
          ? `Reused the verified result of completed task ${task.carriedFrom}.`
          : task.reopened
          ? `Updated evidence prompted a review of completed task ${task.carriedFrom}.`
          : `Revalidated assignment from task ${task.carriedFrom}.`,
      );
      if (task.reopened && task.removedEvidenceIds.length) {
        db.prepare(
          "UPDATE adaptive_events SET removedEvidenceIds = ? WHERE rowid = last_insert_rowid()",
        )
          .run(
            JSON.stringify(task.removedEvidenceIds),
          );
      }
    }
    return true;
  }

  function recover(revision: string, time: number) {
    for (
      const row of db.prepare(
        "SELECT id, attempts FROM adaptive_tasks WHERE revision = ? AND status = 'running' AND leaseExpiresAt <= ?",
      ).all(revision, time)
    ) {
      updateStatus.run(
        Number(row.attempts) < MAX_ADAPTIVE_TASK_ATTEMPTS ? "queued" : "failed",
        row.id,
      );
      event.run(revision, row.id, "lease_expired", row.attempts, time, null);
    }
  }

  const completedControlRequirements = db.prepare(`
    SELECT task.* FROM adaptive_tasks AS task
    WHERE task.revision = ? AND task.status = 'completed'
      AND (json_extract(task.plannerRound, '$.graphRelationship.requireCurrentPass') = 1
        OR json_extract(task.plannerRound, '$.passingRecheckId') IS NOT NULL
        OR json_extract(task.plannerRound, '$.passingRecheckForFindingId') IS NOT NULL)
  `);
  const controlDependents = db.prepare(`
    WITH RECURSIVE blocked(id) AS (
      SELECT value FROM json_each(?)
      UNION
      SELECT dependency.taskId FROM adaptive_dependencies AS dependency
      JOIN blocked ON blocked.id = dependency.dependencyId
      JOIN adaptive_tasks AS task ON task.id = dependency.taskId AND task.revision = ?
    )
    SELECT id FROM blocked
  `);

  const recordedControlRenewal = db.prepare(`
    SELECT 1 FROM adaptive_events
    WHERE revision = ? AND taskId = ? AND event = 'control_prerequisite_renewed'
      AND json_extract(note, '$.graphFactId') = ?
  `);

  const claimControlAncestors = db.prepare(`
    WITH RECURSIVE ancestors(id) AS (
      SELECT dependencyId FROM adaptive_dependencies WHERE taskId = ?
      UNION
      SELECT dependency.dependencyId FROM adaptive_dependencies AS dependency
      JOIN ancestors ON ancestors.id = dependency.taskId
      JOIN adaptive_tasks AS task ON task.id = dependency.dependencyId AND task.revision = ?
    )
    SELECT id FROM ancestors ORDER BY id
  `);

  type ControlClaimProof =
    & {
      sourceTaskId: string;
      sourceObservationSha256: string;
      evidenceRevision: number;
    }
    & (
      | { initialGraphFactId: string; graphFactId: string }
      | {
        findingId: string;
        findingRecheckId: string;
        protectedRepositoryVerdict?: SentinelRepositoryVisibilityReference;
      }
    );

  function controlProofsForTask(
    revision: string,
    id: string,
    checked: ReadonlyMap<string, ControlClaimProof>,
  ) {
    return checked.size
      ? claimControlAncestors.all(id, revision).flatMap(({ id }) => {
        const requirementTaskId = String(id);
        const proof = checked.get(requirementTaskId);
        return proof ? [{ requirementTaskId, ...proof }] : [];
      })
      : [];
  }

  function controlClaimNote(
    revision: string,
    id: string,
    time: number,
    checked: ReadonlyMap<string, ControlClaimProof>,
  ) {
    const controlPrerequisites = controlProofsForTask(revision, id, checked);
    for (const { requirementTaskId, ...proof } of controlPrerequisites) {
      if (
        "initialGraphFactId" in proof &&
        proof.initialGraphFactId !== proof.graphFactId &&
        !recordedControlRenewal.get(
          revision,
          requirementTaskId,
          proof.graphFactId,
        )
      ) {
        event.run(
          revision,
          requirementTaskId,
          "control_prerequisite_renewed",
          0,
          time,
          JSON.stringify(proof),
        );
      }
    }
    return controlPrerequisites.length
      ? JSON.stringify({ controlPrerequisites })
      : null;
  }

  function readProtectedReceipt(
    revision: string,
    task: AdaptiveTask,
    verdict: SentinelRepositoryVisibilityReference,
    digest: string,
    caseId: string,
    runId: string,
    evidenceRevision: number,
    time: number,
  ) {
    const exact = repositoryVisibilityReference(verdict);
    if (!exact?.verdictId || !task.nodeId) return;
    const { verdictId, ...source } = exact;
    const snapshotPath = join(dirname(path), "sentinel.json");
    const receipt = readSentinelCaseFindingReceipts(snapshotPath, [verdictId])
      .get(verdictId);
    if (
      receipt?.kind !== "recheck" || receipt.outcome !== "pass" ||
      receipt.caseId !== caseId || receipt.runId !== runId ||
      receipt.evidenceRevision !== evidenceRevision ||
      receipt.targetId !== task.nodeId || receipt.taskId === task.id ||
      lookup.get(receipt.taskId)?.revision !== revision ||
      Date.parse(receipt.validUntil) <= time ||
      !isDeepStrictEqual(receipt.nativeRepositoryVisibility, source) ||
      createHash("sha256").update(JSON.stringify(receipt)).digest("hex") !==
        digest
    ) return;
    const saved = readAdaptiveRepositoryVisibility(
      path,
      runId,
      evidenceRevision,
      source.taskId,
      task.nodeId,
      true,
    );
    return isDeepStrictEqual(saved?.reference, source) ? receipt : undefined;
  }

  /** Reopen the exact saved prerequisite before leasing any dependent. */
  function controlBlockedTasks(
    revision: string,
    time: number,
    checked?: Map<string, ControlClaimProof>,
    blockedRoots?: Set<string>,
    protectedRechecks?: ReadonlyMap<string, string> | "claimed",
  ): ReadonlySet<string> {
    const completed = completedControlRequirements.all(revision);
    if (!completed.length) return new Set();
    const snapshotPath = join(dirname(path), "sentinel.json");
    const caseId = locateSentinelCase(snapshotPath)?.caseId;
    const mapping = db.prepare(`
      SELECT evidenceNumber, goalId FROM adaptive_evidence_revisions
      WHERE revision = ? ORDER BY rowid DESC LIMIT 1
    `).get(revision);
    const evidenceRevision = Number(mapping?.evidenceNumber);
    const runId = mapping?.goalId;
    let saved: ReturnType<typeof readSentinelAssessmentRevision> | undefined;
    let scopedGraphFacts:
      | ReturnType<typeof sentinelGraphFactScopeFilter>
      | undefined;
    let constraints:
      | ReturnType<typeof readSentinelOperatingConstraints>
      | undefined;
    let recheckSettlements:
      | ReturnType<typeof readDedicatedRecheckSettlements>
      | undefined;
    const expired = completed.flatMap((row) => {
      const task = decodeTask(row);
      const requirement = task.plannerRound?.graphRelationship;
      const binding = task.factSatisfaction;
      const round = task.plannerRound;
      if (round?.passingRecheckId || round?.passingRecheckForFindingId) {
        if (
          !caseId || typeof runId !== "string" || !task.nodeId ||
          !binding?.findingRecheckId ||
          binding.evidenceRevision !== evidenceRevision
        ) return [task.id];
        try {
          saved ??= readSentinelAssessmentRevision(
            snapshotPath,
            evidenceRevision,
          );
          const snapshot = saved?.result.sharedGraph.snapshot;
          constraints ??= readSentinelOperatingConstraints(snapshotPath, runId);
          if (
            !snapshot || !sentinelOperatingConstraintsAllow(
              constraints?.constraints,
              { kind: "review_evidence", nodeId: task.nodeId },
              snapshot,
            )
          ) return [task.id];
          const protectedVerdict = binding.protectedRepositoryVerdict;
          const receipt = protectedVerdict
            ? ((protectedRechecks === "claimed" ||
              protectedRechecks?.get(task.id) ===
                binding.sourceObservationSha256) &&
              readProtectedReceipt(
                revision,
                task,
                protectedVerdict,
                binding.sourceObservationSha256,
                caseId,
                runId,
                evidenceRevision,
                time,
              )) || undefined
            : readVerifiedPassingFindingRecheck(
              snapshotPath,
              snapshot,
              {
                caseId,
                runId,
                targetId: task.nodeId,
                evidenceRevision,
                evaluatedAt: new Date(time).toISOString(),
              },
              binding.findingRecheckId,
            );
          if (
            receipt && receipt.taskId === binding.sourceTaskId &&
            passingRecheckSettled(
              recheckSettlements ??= readDedicatedRecheckSettlements(
                db,
                runId,
                evidenceRevision,
              ),
              receipt,
            ) &&
            (round.passingRecheckId
              ? round.passingRecheckId === receipt.id
              : round.passingRecheckForFindingId === receipt.findingId) &&
            createHash("sha256").update(JSON.stringify(receipt)).digest(
                "hex",
              ) ===
              binding.sourceObservationSha256
          ) {
            checked?.set(task.id, {
              findingId: receipt.findingId,
              ...(protectedVerdict &&
                { protectedRepositoryVerdict: protectedVerdict }),
              findingRecheckId: receipt.id,
              sourceTaskId: receipt.taskId,
              sourceObservationSha256: binding.sourceObservationSha256,
              evidenceRevision,
            });
            return [];
          }
        } catch {
          // A missing or unreadable recheck cannot authorize dependent work.
        }
        return [task.id];
      }
      if (
        !caseId || typeof runId !== "string" || !task.nodeId || !requirement ||
        !binding?.graphFactId || !binding.checkedAt
      ) return [task.id];
      const scope = { caseId, runId, evidenceRevision, targetId: task.nodeId };
      const accept = (fact: SentinelWorkerGraphFact): [] => {
        checked?.set(task.id, {
          initialGraphFactId: binding.graphFactId!,
          graphFactId: fact.id,
          sourceTaskId: fact.taskId,
          sourceObservationSha256: fact.resultSha256,
          evidenceRevision,
        });
        return [];
      };
      try {
        const original = readSentinelWorkerGraphFact(
          snapshotPath,
          scope,
          binding.graphFactId,
        );
        if (
          !original || original.taskId !== binding.sourceTaskId ||
          original.resultSha256 !== binding.sourceObservationSha256 ||
          !satisfiesSentinelGraphFactRequirement(
            requirement,
            original,
            Date.parse(binding.checkedAt),
          )
        ) return [task.id];
        saved ??= readSentinelAssessmentRevision(
          snapshotPath,
          evidenceRevision,
        );
        const snapshot = saved?.result.sharedGraph.snapshot;
        if (!snapshot) return [task.id];
        if (!scopedGraphFacts) {
          constraints ??= readSentinelOperatingConstraints(snapshotPath, runId);
          scopedGraphFacts = sentinelGraphFactScopeFilter(
            snapshot,
            (nodeId) =>
              sentinelOperatingConstraintsAllow(
                constraints?.constraints,
                { kind: "review_evidence", nodeId },
                snapshot,
              ),
          );
        }
        if (!scopedGraphFacts(original)) return [task.id];
        const latest = latestAssignedControlCheck(
          snapshot,
          task.nodeId,
          requirement.to,
          time,
        );
        if (!latest || latest.controlVerification.outcome !== "pass") {
          return [task.id];
        }
        if (latest.relationship.from === original.relationship.from) {
          return satisfiesSentinelGraphFactRequirement(
              requirement,
              original,
              time,
            )
            ? accept(original)
            : [task.id];
        }
        if (requirement.from !== undefined) return [task.id];
        const renewal = readSentinelWorkerGraphRelationship(
          snapshotPath,
          scope,
          latest.relationship,
        );
        const producer = renewal && lookup.get(renewal.taskId);
        if (
          renewal && producer?.revision === revision &&
          producer.status === "completed" &&
          producer.nodeId === task.nodeId &&
          producer.retirementReason === null &&
          scopedGraphFacts(renewal) &&
          isDeepStrictEqual(
            renewal.controlVerification,
            latest.controlVerification,
          ) &&
          satisfiesSentinelGraphFactRequirement(requirement, renewal, time)
        ) return accept(renewal);
      } catch {
        // Missing or unreadable prerequisites cannot authorize a lease.
      }
      return [task.id];
    });
    if (blockedRoots) { for (const id of expired) blockedRoots.add(id); }
    return new Set(
      expired.length
        ? controlDependents.all(JSON.stringify(expired), revision).map((
          { id },
        ) => String(id))
        : [],
    );
  }

  const modelClaimProof = db.prepare(`
    SELECT note FROM adaptive_events
    WHERE revision = ? AND taskId = ? AND attempt = ? AND event = 'model_review_claimed'
    ORDER BY rowid DESC LIMIT 1
  `);

  function modelClaimControlsCurrent(
    revision: string,
    id: string,
    attempt: number,
    time: number,
  ): boolean {
    const checked = new Map<string, ControlClaimProof>();
    if (
      controlBlockedTasks(revision, time, checked, undefined, "claimed").has(id)
    ) return false;
    const controlPrerequisites = controlProofsForTask(revision, id, checked);
    const saved = modelClaimProof.get(revision, id, attempt)?.note ?? null;
    if (
      saved ===
        (controlPrerequisites.length
          ? JSON.stringify({ controlPrerequisites })
          : null)
    ) return true;
    // Older claims recorded only graph proof. Rechecks still have to pass the
    // exact current validation above before an older claim can resume.
    const graphProofs = controlPrerequisites.filter((proof) =>
      "graphFactId" in proof
    );
    return !controlPrerequisites.some((proof) =>
      "protectedRepositoryVerdict" in proof
    ) &&
      graphProofs.length !== controlPrerequisites.length &&
      saved ===
        (graphProofs.length
          ? JSON.stringify({ controlPrerequisites: graphProofs })
          : null);
  }

  function nextClaimableTask(
    revision: string,
    excludedTaskIds: ReadonlySet<string>,
    time: number,
    checked?: Map<string, ControlClaimProof>,
    protectedRechecks?: ReadonlyMap<string, string>,
  ) {
    const blocked = controlBlockedTasks(
      revision,
      time,
      checked,
      undefined,
      protectedRechecks,
    );
    const filter = excludedTaskIds.size || blocked.size;
    const ready = db.prepare(`
      SELECT task.* FROM adaptive_tasks AS task
      WHERE task.revision = ? AND task.status = 'queued'
      AND task.retirementReason IS NULL AND task.dependencyRecommendation IS NULL
      AND json_extract(task.plannerRound, '$.requiredWorkflowOutcome') IS NULL
      AND json_extract(task.plannerRound, '$.futureWorkflowOutcome') IS NULL
      ${
      checked
        ? `AND json_extract(task.plannerRound, '$.graphFactOnly') IS NULL
           AND json_extract(task.plannerRound, '$.passingRecheckId') IS NULL
           AND json_extract(task.plannerRound, '$.passingRecheckForFindingId') IS NULL`
        : ""
    }
      AND NOT EXISTS (
        SELECT 1 FROM adaptive_dependencies AS dependency
        JOIN adaptive_tasks AS required ON required.id = dependency.dependencyId
        WHERE dependency.taskId = task.id
          AND (required.status != 'completed' OR required.revision != task.revision)
      ) ORDER BY ${priorityOrder} DESC, COALESCE(task.operatorPriority, 5) DESC, task.plannerPriority NULLS LAST, task.rowid
      ${filter ? "" : "LIMIT 1"}
    `);
    return filter
      ? ready.all(revision).find(({ id }) =>
        !excludedTaskIds.has(String(id)) && !blocked.has(String(id))
      )
      : ready.get(revision);
  }

  function assertLease(request: LeaseRequest, time: number): Row {
    const task = lookup.get(taskId(request.taskId));
    if (
      !task || task.revision !== activeRevision() ||
      task.status !== "running" ||
      task.leaseToken !== request.leaseToken ||
      Number(task.leaseExpiresAt) <= time
    ) {
      throw new Error("Sentinel adaptive task lease is unavailable or expired");
    }
    return task;
  }

  const pendingMutation = db.prepare(`
    SELECT rowid, event, note FROM adaptive_events
    WHERE revision = ? AND taskId = ?
      AND event IN ('model_mutation_pending', 'model_mutation_settled')
    ORDER BY rowid DESC LIMIT 1
  `);

  function mutationPending(revision: string, id: string): boolean {
    return pendingMutation.get(revision, id)?.event ===
      "model_mutation_pending";
  }

  const lastWorkerHold = db.prepare(`
    SELECT event, note, at FROM adaptive_events
    WHERE revision = ? AND taskId = ?
      AND event IN ('model_review_paused', 'model_review_resumed')
    ORDER BY rowid DESC LIMIT 1
  `);

  const nextModelReview = db.prepare(`
    SELECT task.*, COALESCE(review.attempts, 0) AS reviewAttempts
    FROM adaptive_tasks AS task
    LEFT JOIN adaptive_model_reviews AS review ON review.taskId = task.id
    WHERE task.revision = ? AND (task.reason = ? OR task.kind = 'review_incident'
      OR json_type(task.plannerRound, '$.findingFollowup') = 'object'
      OR (task.kind = 'trace'
        AND json_extract(task.plannerRound, '$.identity') GLOB 'operator:*'
        AND json_type(task.plannerRound, '$.sourceEvidence') = 'array')
      OR json_type(task.plannerRound, '$.assignmentQuestion') = 'object'
      OR json_type(task.plannerRound, '$.stoppedRetry') = 'object'
      OR (task.kind = 'review_evidence'
        AND json_extract(task.plannerRound, '$.identity') GLOB 'operator:*'
        AND json_type(task.plannerRound, '$.recheckFindingId') = 'text'))
      AND task.status = 'completed' AND task.factSatisfaction IS NULL AND review.noteId IS NULL
      AND (COALESCE(review.attempts, 0) < 2 + COALESCE(review.operatorRetry, 0)
        OR (task.kind = 'report_finding' AND EXISTS (
          SELECT 1 FROM adaptive_events AS recovered
          WHERE recovered.revision = task.revision AND recovered.taskId = task.id
            AND recovered.event = 'model_mutation_settled'
            AND recovered.note GLOB 'worker-finding-amendment:*'
        ))
        OR EXISTS (
          SELECT 1 FROM adaptive_events AS recovered
          WHERE recovered.revision = task.revision AND recovered.taskId = task.id
            AND recovered.event = 'model_mutation_settled'
            AND recovered.note GLOB 'traffic-finding-replay:*'
            AND NOT EXISTS (SELECT 1 FROM adaptive_events AS newer
              WHERE newer.revision = task.revision AND newer.taskId = task.id
                AND newer.rowid > recovered.rowid
                AND newer.event IN ('model_review_failed', 'model_mutation_pending', 'model_mutation_settled'))
        ))
      AND COALESCE(review.availableAt, 0) <= ?
      AND COALESCE((SELECT activity.event FROM adaptive_events AS activity
        WHERE activity.revision = task.revision AND activity.taskId = task.id
          AND activity.event IN ('model_mutation_pending', 'model_mutation_settled')
        ORDER BY activity.rowid DESC LIMIT 1), '') != 'model_mutation_pending'

      AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
        WHERE control.revision = task.revision AND control.taskId = task.id AND control.action = 'stop')
      AND COALESCE((SELECT hold.event FROM adaptive_events AS hold
        WHERE hold.revision = task.revision AND hold.taskId = task.id
          AND hold.event IN ('model_review_paused', 'model_review_resumed')
        ORDER BY hold.rowid DESC LIMIT 1), '') != 'model_review_paused'
      AND NOT EXISTS (SELECT 1 FROM adaptive_events AS activity
        WHERE activity.revision = task.revision AND activity.taskId = task.id
          AND activity.event = 'model_review_completed')
    ORDER BY reviewAttempts, task.rowid
  `);

  function recordExpiredModelReviews(revision: string, time: number): void {
    for (const row of assignmentLeases.expire(revision, time)) {
      event.run(
        revision,
        row.taskId,
        "model_review_lease_expired",
        row.attempts,
        time,
        null,
      );
    }
  }

  function insertNote(
    revision: string,
    id: string | null,
    note: string,
    steps: readonly SentinelReviewStep[],
    time: number,
  ): AdaptiveTaskNote {
    db.prepare("INSERT INTO adaptive_notes VALUES (?, ?, ?, ?)").run(
      revision,
      id,
      note,
      time,
    );
    const retained = steps.slice(0, 16);
    if (
      retained.some((step) =>
        step.githubWorkflowRead !== undefined ||
        step.workerProvenanceNodeResult !== undefined ||
        step.provenanceSearchResult !== undefined
      )
    ) {
      const evidenceRevision = recordedEvidenceNumber(revision);
      for (const [index, step] of retained.entries()) {
        retained[index] = normalizeSentinelWorkflowReviewStep(
          step,
          evidenceRevision,
        );
      }
    }
    if (retained.length) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS adaptive_note_steps (note_id INTEGER PRIMARY KEY, steps TEXT NOT NULL)",
      );
      db.prepare(
        "INSERT INTO adaptive_note_steps VALUES (last_insert_rowid(), ?)",
      ).run(JSON.stringify(retained));
    }
    return {
      revision,
      taskId: id,
      note,
      at: new Date(time).toISOString(),
      ...(retained.length && { steps: retained }),
    };
  }

  function writeOperatorAssignmentIntent(
    input: AdaptiveOperatorAssignmentIntentInput,
    evidenceMapping: (
      revision: number,
    ) => { revision: string; goal: AdaptiveEvidenceRevision["goal"] } | null,
  ): AdaptiveOperatorAssignmentIntentReceipt | undefined {
    const requestId = operatorAssignmentRequestId(input.requestId);
    const rank = input.priorityRank;
    if (
      rank !== undefined &&
      (!Number.isSafeInteger(rank) || rank < 1 || rank > 10 ||
        input.prioritize)
    ) return;
    if (
      !requestId || !Number.isSafeInteger(input.evidenceRevision) ||
      input.evidenceRevision < 1
    ) return undefined;
    const adaptiveRevision = revisionKey(input.adaptiveRevision);
    const runId = boundedText(input.runId, "operator assignment run", 128);
    const reason = boundedText(input.reason, "assignment reason", 300);
    const task = normalizeTask(adaptiveRevision, { ...input.task, reason });
    const question = input.question;
    const binding = task.plannerRound?.assignmentQuestion;
    if (
      (question === undefined) !== (binding === undefined) ||
      (question !== undefined && (
        normalizeSentinelAssignmentQuestion(question) !== question ||
        binding?.requestId !== requestId ||
        binding.sha256 !== sentinelAssignmentQuestionDigest(question)
      ))
    ) return;
    const prior = readOperatorAssignmentIntent(requestId);
    if (prior) {
      return prior.runId === runId &&
          prior.evidenceRevision === input.evidenceRevision &&
          prior.adaptiveRevision === adaptiveRevision &&
          prior.taskId === task.id &&
          prior.question === question &&
          prior.recheckNote === task.plannerRound?.recheckNote &&
          isDeepStrictEqual(
            prior.recheckBaseline,
            task.plannerRound?.recheckBaseline,
          ) &&
          prior.prioritizeNext === input.prioritize &&
          prior.priorityRank === rank
        ? prior
        : undefined;
    }
    const mapping = evidenceMapping(input.evidenceRevision);
    if (
      activeRevision() !== adaptiveRevision ||
      mapping?.revision !== adaptiveRevision || mapping.goal.id !== runId
    ) {
      return undefined;
    }
    const existing = lookup.get(task.id);
    const followup = task.plannerRound?.findingFollowup;
    // From a completed case, the exact retained finding is the initial
    // observation. Record it with the authorization and queue entry so only
    // the model review of this assignment remains after a restart.
    const retainedFinding = followup?.completedAssessmentSha256
      ? observationJson({
        findingId: followup.findingId,
        evidenceId: followup.evidenceId,
        sourceRevision: followup.sourceRevision,
        reportVersion: followup.reportVersion,
      })
      : undefined;
    if (retainedFinding) {
      if (
        existing || input.takeOverQueued || input.prioritize ||
        rank !== undefined
      ) {
        return;
      }
      const stored = db.prepare(
        "SELECT COALESCE(SUM(length(CAST(observation AS BLOB))), 0) AS bytes FROM adaptive_tasks WHERE revision = ?",
      ).get(adaptiveRevision);
      if (
        Number(stored?.bytes) + retainedFinding.bytes >
          MAX_REVISION_OBSERVATION_BYTES
      ) {
        return;
      }
    }
    if (
      existing && (existing.revision !== adaptiveRevision ||
        (task.plannerRound?.recheckFindingId !== undefined &&
          (decodeTask(existing).plannerRound?.recheckNote !==
              task.plannerRound.recheckNote ||
            !isDeepStrictEqual(
              decodeTask(existing).plannerRound?.recheckBaseline,
              task.plannerRound.recheckBaseline,
            ))))
    ) {
      return undefined;
    }

    if ((input.prioritize || rank !== undefined) && existing) {
      const queued = decodeTask(existing);
      if (
        queued.status !== "queued" || queued.plannerRound ||
        queued.retirementReason || queued.dependencyRecommendation
      ) return undefined;
    }
    const time = now();
    let disposition: AdaptiveOperatorAssignmentIntentReceipt["disposition"] =
      "existing";
    if (input.takeOverQueued) {
      if (
        existing?.status !== "queued" ||
        !adoptQueuedAssignment(adaptiveRevision, task.id, reason, time)
      ) return undefined;
      if (existing.reason !== reason) disposition = "adopted";
    } else if (!existing) {
      const count = db.prepare(
        "SELECT COUNT(*) AS count FROM adaptive_tasks WHERE revision = ?",
      ).get(adaptiveRevision)?.count;
      if (Number(count) >= MAX_ADAPTIVE_TASKS) return undefined;
      if (
        !enqueue(adaptiveRevision, task, time, {
          number: input.evidenceRevision,
          goal: mapping.goal,
        })
      ) return undefined;
      insertNote(
        adaptiveRevision,
        task.id,
        "Operator assigned this investigation.",
        [],
        time,
      );
      if (retainedFinding) {
        updateStatus.run("completed", task.id);
        db.prepare("UPDATE adaptive_tasks SET observation = ? WHERE id = ?")
          .run(retainedFinding.encoded, task.id);
        event.run(
          adaptiveRevision,
          task.id,
          "completed",
          0,
          time,
          "Retained the exact finding for assignment-only review.",
        );
      }
      disposition = "enqueued";
    }
    if (input.prioritize) {
      event.run(
        adaptiveRevision,
        task.id,
        "prioritized",
        Number(existing?.attempts ?? 0),
        time,
        "Operator approved the next eligible investigation.",
      );
    }

    if (rank !== undefined) {
      db.prepare(
        "UPDATE adaptive_tasks SET operatorPriority = ? WHERE id = ?",
      )
        .run(rank, task.id);
    }
    const receipt: AdaptiveOperatorAssignmentIntentReceipt = {
      requestId,
      runId,
      evidenceRevision: input.evidenceRevision,
      adaptiveRevision,
      taskId: task.id,
      kind: task.kind,
      ...(task.nodeId !== undefined && { nodeId: task.nodeId }),
      ...(task.depth !== undefined && { depth: task.depth }),
      ...(question && { question }),
      ...(task.plannerRound?.sourceEvidence &&
        { sourceEvidence: task.plannerRound.sourceEvidence }),
      ...(task.plannerRound?.findingFollowup &&
        { findingFollowup: task.plannerRound.findingFollowup }),
      ...(task.plannerRound?.graphRelationship && {
        graphRelationship: task.plannerRound.graphRelationship,
      }),
      ...(task.plannerRound?.recheckFindingId &&
        { recheckFindingId: task.plannerRound.recheckFindingId }),
      ...(task.plannerRound?.recheckNote &&
        { recheckNote: task.plannerRound.recheckNote }),
      ...(task.plannerRound?.recheckBaseline &&
        { recheckBaseline: task.plannerRound.recheckBaseline }),
      ...(task.plannerRound?.passingRecheckForFindingId && {
        passingRecheckForFindingId:
          task.plannerRound.passingRecheckForFindingId,
      }),
      ...(input.prioritize && { prioritizeNext: true as const }),
      ...(rank !== undefined && { priorityRank: rank }),
      disposition,
      recordedAt: new Date(time).toISOString(),
    };
    db.exec(
      `CREATE TABLE IF NOT EXISTS adaptive_operator_assignment_intents (
        requestId TEXT PRIMARY KEY,
        receipt TEXT NOT NULL
      ) STRICT`,
    );
    db.prepare(
      "INSERT INTO adaptive_operator_assignment_intents VALUES (?, ?)",
    )
      .run(requestId, JSON.stringify(receipt));
    return receipt;
  }

  function readOperatorAssignmentBatch(
    requestId: string,
  ): AdaptiveGraphAssignmentBatchReceipt | undefined {
    if (
      !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_operator_assignment_batches'",
      ).get()
    ) return;
    const row = db.prepare(
      "SELECT receipt FROM adaptive_operator_assignment_batches WHERE requestId = ?",
    ).get(requestId);
    return row &&
      JSON.parse(String(row.receipt)) as AdaptiveGraphAssignmentBatchReceipt;
  }

  function adoptQueuedAssignment(
    revision: string,
    id: string,
    reason: string,
    time: number,
  ): boolean {
    const task = lookup.get(id);
    if (
      activeRevision() !== revision || task?.revision !== revision ||
      task.status !== "queued"
    ) return false;
    if (task.reason === reason) return true;
    db.prepare("UPDATE adaptive_tasks SET reason = ? WHERE id = ?").run(
      reason,
      id,
    );
    insertNote(
      revision,
      id,
      "Operator explicitly assigned the queued review. Previous assignment reason: " +
        String(task.reason ?? "No reason recorded."),
      [],
      time,
    );
    event.run(revision, id, "operator_assigned", task.attempts, time, null);
    return true;
  }

  function readOperatorAssignmentIntent(requestId: string) {
    const canonical = operatorAssignmentRequestId(requestId);
    if (
      !canonical || !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_operator_assignment_intents'",
      ).get()
    ) return undefined;
    const row = db.prepare(
      "SELECT receipt FROM adaptive_operator_assignment_intents WHERE requestId = ?",
    ).get(canonical);
    return typeof row?.receipt === "string"
      ? JSON.parse(row.receipt) as AdaptiveOperatorAssignmentIntentReceipt
      : undefined;
  }

  type DependencyChange = {
    id: string;
    prerequisites: readonly string[];
    reason: string;
  };

  function recordedEvidenceNumber(revision: string): number {
    if (
      !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_evidence_revisions'",
      ).get()
    ) return NaN;
    return Number(
      db.prepare(`
      SELECT evidenceNumber FROM adaptive_evidence_revisions
      WHERE revision = ?
      ORDER BY evidenceNumber DESC, rowid DESC LIMIT 1
    `).get(revision)?.evidenceNumber,
    );
  }

  function hasGitHubWorkflowResultTable() {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_live_workflow_results'",
    ).get();
  }

  const assignmentPublication = observationJournal.readByAssignment;

  function validWorkflowObservationPage(offset: number, limit: number) {
    return Number.isSafeInteger(offset) && offset >= 0 &&
      offset <= MAX_ADAPTIVE_TASKS && Number.isSafeInteger(limit) &&
      limit > 0 && limit <= 30;
  }

  const workerBatchReadTables = [
    "adaptive_assigned_target_batch_receipts",
    "adaptive_recheck_context_batch_receipts",
    "adaptive_traffic_links_batch_receipts",
    "adaptive_observation_search_batch_receipts",
  ] as const;
  function workerBatchReadTable(tool: string) {
    return tool === ASSIGNED_TARGET_CHECKPOINT_TOOL
      ? workerBatchReadTables[0]
      : tool === SENTINEL_RECHECK_CONTEXT_TOOL
      ? workerBatchReadTables[1]
      : tool === SENTINEL_TRAFFIC_LINKS
      ? workerBatchReadTables[2]
      : (isRepeatableSentinelReceiptRead(tool) ||
          isSentinelAssignedPrerequisiteRead(tool))
      ? workerBatchReadTables[3]
      : undefined;
  }
  function hasWorkerBatchReadTable(
    table: typeof workerBatchReadTables[number],
  ) {
    return !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
    ).get(table);
  }

  function clearWorkerBatchReadReceipts(revision: string, id: string) {
    for (const table of workerBatchReadTables) {
      if (hasWorkerBatchReadTable(table)) {
        db.prepare(`DELETE FROM ${table} WHERE revision = ? AND taskId = ?`)
          .run(revision, id);
      }
    }
  }
  function validWorkflowResultLease(
    revision: string,
    id: string,
    token: string,
    evidenceRevision: number,
  ) {
    if (
      activeRevision() !== revision ||
      recordedEvidenceNumber(revision) !== evidenceRevision ||
      !Number.isSafeInteger(evidenceRevision) || evidenceRevision < 1
    ) return false;
    const canonical = db.prepare(`
      SELECT revision FROM adaptive_evidence_revisions
      WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
    `).get(evidenceRevision);
    return canonical?.revision === revision && !!db.prepare(`
      SELECT 1 FROM adaptive_tasks AS task
      JOIN adaptive_model_reviews AS review ON review.taskId = task.id
      WHERE task.revision = ? AND task.id = ? AND task.status = 'completed'
        AND review.token = ? AND review.availableAt > ? AND review.noteId IS NULL
        AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
          WHERE control.revision = task.revision AND control.taskId = task.id AND control.action = 'stop')
    `).get(revision, id, token, now());
  }

  function workerCheckpointAuthority(
    revision: string,
    id: string,
    token: string,
    evidenceRevision: number,
  ):
    | { readonly attempt: number; readonly controlClaimSha256?: string }
    | undefined {
    if (!validWorkflowResultLease(revision, id, token, evidenceRevision)) {
      return;
    }
    const row = db.prepare(
      "SELECT attempts FROM adaptive_model_reviews WHERE taskId = ? AND token = ?",
    ).get(id, token);
    if (
      !row ||
      !modelClaimControlsCurrent(revision, id, Number(row.attempts), now())
    ) return;
    const attempt = Number(row.attempts);
    const note = modelClaimProof.get(revision, id, attempt)?.note;
    return {
      attempt,
      ...(typeof note === "string" && {
        controlClaimSha256: createHash("sha256").update(note).digest("hex"),
      }),
    };
  }

  function progressForAuthority(
    revision: string,
    id: string,
    controlClaimSha256: string | undefined,
  ): SentinelReviewStep[] {
    const row = db.prepare(`
      SELECT steps FROM adaptive_worker_progress
      WHERE revision = ? AND taskId = ? AND controlClaimSha256 IS ?
    `).get(revision, id, controlClaimSha256 ?? null);
    return typeof row?.steps === "string" ? JSON.parse(row.steps) : [];
  }

  function readWorkflowResult(
    revision: string,
    id: string,
    evidenceRevision: number,
    controlClaimSha256: string | undefined,
  ) {
    const saved = db.prepare(`
      SELECT receipt FROM adaptive_live_workflow_results
      WHERE revision = ? AND taskId = ? AND evidenceRevision = ?
        AND controlClaimSha256 IS ?
    `).get(revision, id, evidenceRevision, controlClaimSha256 ?? null);
    return typeof saved?.receipt === "string"
      ? readSentinelGitHubWorkflowReadReceipt(
        JSON.parse(saved.receipt),
        evidenceRevision,
      )
      : undefined;
  }

  function latestHintId() {
    const id = db.prepare("SELECT MAX(id) AS id FROM adaptive_case_hints").get()
      ?.id;
    return id == null ? null : Number(id);
  }

  function readTaskMap(revision: string) {
    return new Map(
      getRevisionTasks.all(revision).map(decodeTask).map((
        task,
      ) => [task.id, task]),
    );
  }

  function dismissDependencyGroup(
    revision: string,
    target: string,
    reason: string,
  ) {
    const tasks = readTaskMap(revision);
    const id = tasks.get(target)?.dependencyRecommendation?.id;
    if (!id) return;
    for (const task of tasks.values()) {
      if (task.dependencyRecommendation?.id !== id) continue;
      db.prepare(
        "UPDATE adaptive_tasks SET dependencyRecommendation = NULL WHERE id = ?",
      ).run(task.id);
      event.run(
        revision,
        task.id,
        "dependency_change_dismissed",
        task.attempts,
        now(),
        reason,
      );
    }
  }

  function hasCitedModelReview(assignment: string): boolean {
    return !!db.prepare(`SELECT 1 FROM adaptive_model_reviews review
      JOIN adaptive_notes note ON note.rowid = review.noteId
      WHERE review.taskId = ?`).get(assignment);
  }

  function priorAssignedTargetCitationFromSource(
    sourceTaskId: string,
    evidenceRevision: number,
    targetId: string,
    beforeEvidenceRevision: number,
    goal: AdaptiveEvidenceRevision["goal"],
    exactIndex?: number,
  ) {
    const row = lookup.get(taskId(sourceTaskId));
    if (
      !row || row.status !== "completed" || row.kind === "review_incident" ||
      typeof row.nodeId !== "string" ||
      !Number.isSafeInteger(evidenceRevision) || evidenceRevision < 1 ||
      evidenceRevision >= beforeEvidenceRevision
    ) return;
    const mapping = db.prepare(`
      SELECT revision, goalId, goalLabel FROM adaptive_evidence_revisions
      WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1
    `).get(evidenceRevision);
    if (
      mapping?.revision !== row.revision || mapping?.goalId !== goal.id ||
      mapping?.goalLabel !== goal.label
    ) return;
    const saved = db.prepare(`
      SELECT trace.steps FROM adaptive_model_reviews review
      JOIN adaptive_notes note ON note.rowid = review.noteId
        AND note.taskId = review.taskId AND note.revision = ?
      JOIN adaptive_note_steps trace ON trace.note_id = note.rowid
      WHERE review.taskId = ?
    `).get(row.revision, sourceTaskId);
    if (typeof saved?.steps !== "string") return;
    const steps = JSON.parse(saved.steps) as SentinelReviewStep[];
    for (const [stepIndex, step] of steps.slice(0, 16).entries()) {
      if (
        (exactIndex !== undefined && exactIndex !== stepIndex) ||
        step?.tool !== "sentinel_assigned_target" ||
        step.outcome !== "returned" ||
        (step.target !== row.nodeId &&
          step.target !== row.nodeId.slice(0, 256)) ||
        !readSentinelAssignedTargetReceipt(step.assignedTarget, row.nodeId)
          ?.linkedNodeIds.includes(targetId)
      ) continue;
      return {
        citation: { sourceTaskId, evidenceRevision, targetId, stepIndex },
        sourceTargetId: row.nodeId,
      };
    }
  }

  function priorAssignedTargetCitationCandidates(
    priorTaskId: string,
    beforeEvidenceRevision: number,
    destinationGoal?: AdaptiveEvidenceRevision["goal"],
  ): {
    citation: AdaptivePriorAssignedTargetCitation;
    sourceTargetId: string;
  }[] {
    const priorRow = lookup.get(taskId(priorTaskId));
    const tables = db.prepare(
      "SELECT count(*) AS count FROM sqlite_schema WHERE type = 'table' AND name IN ('adaptive_note_steps', 'adaptive_evidence_revisions')",
    ).get();
    if (
      !priorRow || !Number.isSafeInteger(beforeEvidenceRevision) ||
      beforeEvidenceRevision < 2 || tables?.count !== 2
    ) return [];
    const prior = decodeTask(priorRow);
    const targetId = prior.nodeId;
    if (!targetId) return [];
    const scope = db.prepare(`
      SELECT evidenceNumber, goalId, goalLabel FROM adaptive_evidence_revisions AS current
      WHERE revision = ? AND evidenceNumber < ?
        AND rowid = (
          SELECT MAX(mapping.rowid) FROM adaptive_evidence_revisions mapping
          WHERE mapping.evidenceNumber = current.evidenceNumber
        )
      ORDER BY evidenceNumber DESC LIMIT 1
    `).get(prior.revision, beforeEvidenceRevision);
    if (
      !scope || typeof scope.goalId !== "string" ||
      typeof scope.goalLabel !== "string" || (destinationGoal &&
        (scope.goalId !== destinationGoal.id ||
          scope.goalLabel !== destinationGoal.label))
    ) return [];
    const goal = { id: scope.goalId, label: scope.goalLabel };
    const candidates = new Map<
      string,
      { citation: AdaptivePriorAssignedTargetCitation; sourceTargetId: string }
    >();
    function include(
      targetId: string,
      sourceTaskId: string,
      evidenceRevision: number,
      exactIndex?: number,
    ) {
      const source = priorAssignedTargetCitationFromSource(
        sourceTaskId,
        evidenceRevision,
        targetId,
        beforeEvidenceRevision,
        goal,
        exactIndex,
      );
      if (source) {
        candidates.set(assignedTargetCitationKey(source.citation), source);
      }
    }
    for (
      const citation of prior.plannerRound?.priorAssignedTargetCitations ?? []
    ) {
      if (citation.targetId === prior.nodeId) {
        include(
          targetId,
          citation.sourceTaskId,
          citation.evidenceRevision,
          citation.stepIndex,
        );
      }
    }
    for (const source of taskWorkerSources(prior)) {
      if (
        source.kind === "model_review" &&
        prior.prerequisites.includes(source.taskId) &&
        lookup.get(source.taskId)?.revision === prior.revision
      ) include(targetId, source.taskId, Number(scope.evidenceNumber));
    }
    return [...candidates.values()];
  }

  function validWorkerSources(
    task: ReturnType<typeof normalizeTask>,
    completed: (id: string) => boolean,
  ) {
    return !task.plannerRound?.workerSources || (!task.reviewedFrom &&
      taskWorkerSources(task).every(({ taskId, kind }) =>
        task.prerequisites.includes(taskId) && completed(taskId) &&
        (kind !== "model_review" || hasCitedModelReview(taskId))
      ));
  }

  function validCarriedAssignedTargets(
    task: ReturnType<typeof normalizeTask>,
    revision: string,
    get: (id: string) => AdaptiveTask | undefined,
  ) {
    return task.carriedAssignedTargetCitations?.every(
      ({ carrierTaskId, citation }) => {
        const carrier = get(carrierTaskId);
        return task.prerequisites.includes(carrierTaskId) &&
          carrier?.revision === revision && carrier.status === "completed" &&
          carrier.nodeId === citation.targetId &&
          carrier.plannerRound?.priorAssignedTargetCitations?.some((saved) =>
            assignedTargetCitationKey(saved) ===
              assignedTargetCitationKey(citation)
          );
      },
    ) ?? true;
  }

  function uniqueAssignedTargetCitations(
    existing: readonly AdaptivePriorAssignedTargetCitation[],
    carried: readonly AdaptiveCarriedAssignedTargetCitation[],
  ) {
    return [...new Map(
      [...existing, ...carried.map(({ citation }) => citation)].map((
        citation,
      ) => [assignedTargetCitationKey(citation), citation]),
    ).values()];
  }

  function includeProposedTasks(
    tasks: Map<string, AdaptiveTask>,
    revision: string,
    requests: readonly AdaptiveTaskRequest[],
  ) {
    if (
      requests.length > 8 || tasks.size + requests.length > MAX_ADAPTIVE_TASKS
    ) {
      return undefined;
    }
    const additions = requests.map((request) =>
      normalizeTask(revision, request)
    );
    for (const task of additions) {
      if (
        !task.plannerRound || tasks.has(task.id) || task.carriedFrom ||
        !validWorkerSources(
          task,
          (id) => tasks.get(id)?.status === "completed",
        ) ||
        !validCarriedAssignedTargets(task, revision, (id) => tasks.get(id)) ||
        (task.reviewedFrom &&
          (!task.prerequisites.includes(task.reviewedFrom) ||
            tasks.get(task.reviewedFrom)?.status !== "completed")) ||
        (task.plannerRound.sourceKind === "model_review" &&
          (!task.reviewedFrom || !hasCitedModelReview(task.reviewedFrom))) ||
        task.prerequisites.some((id) => {
          const prerequisite = tasks.get(id);
          return !prerequisite ||
            !["queued", "running", "completed"].includes(prerequisite.status) ||
            !!prerequisite.retirementReason ||
            !!prerequisite.dependencyRecommendation;
        })
      ) return undefined;
      tasks.set(task.id, { ...task, revision, status: "queued", attempts: 0 });
    }
    return additions;
  }

  function citationUpdates(
    tasks: ReadonlyMap<string, AdaptiveTask>,
    requests: readonly ReturnType<typeof normalizeTask>[],
    requireCompatible: boolean,
  ) {
    const updates = new Map<string, AdaptiveTask>();
    for (const request of requests) {
      const candidate = taskUpstreamCitations(request);
      const workers = taskWorkerSources(request);
      const peerFindings = request.plannerRound?.peerFindingCitations ?? [];
      const carriedTargets = request.carriedAssignedTargetCitations ?? [];
      const incoming = request.plannerRound?.committedObservation;
      const current = updates.get(request.id) ?? tasks.get(request.id);
      const previous = current?.plannerRound?.committedObservation;
      const attachObservation = incoming !== undefined &&
        previous === undefined;
      if (
        (!candidate.length && !workers.length && !peerFindings.length &&
          !carriedTargets.length && !incoming) ||
        !current?.plannerRound ||
        (incoming && (
          (previous && !isDeepStrictEqual(previous, incoming)) ||
          (attachObservation &&
            (current.status !== "queued" || current.attempts !== 0 ||
              recordedEvidenceNumber(current.revision) !==
                incoming.evidenceRevision ||
              !validCommittedObservationCitation(current.revision, request)))
        )) ||
        !validCarriedAssignedTargets(
          request,
          current.revision,
          (id) => tasks.get(id),
        ) ||
        !workers.every(({ taskId, kind }) =>
          current.prerequisites.includes(taskId) &&
          tasks.get(taskId)?.status === "completed" &&
          (kind !== "model_review" || hasCitedModelReview(taskId))
        ) ||
        (current.status !== "queued" && current.status !== "completed") ||
        !isDeepStrictEqual(current.prerequisites, request.prerequisites) ||
        !candidate.every(({ alertId }) =>
          /^case-alert:[a-f0-9]{64}$/.test(alertId)
        )
      ) {
        if (requireCompatible) return undefined;
        continue;
      }
      const original = taskUpstreamCitations(current);
      const combined = [
        ...new Map(
          [...original, ...candidate].map((
            entry,
          ) => [JSON.stringify([entry.alertId, entry.checkId]), entry]),
        ).values(),
      ];
      const evidenceIds = [
        ...new Set([
          ...current.evidenceIds,
          ...combined.map(({ alertId }) => alertId),
        ]),
      ].sort();
      const priorWorkers = taskWorkerSources(current);
      const priorCarriers =
        current.plannerRound.carriedAssignedTargetCitations ?? [];
      const combinedCarriers = [...new Map(
        [...priorCarriers, ...carriedTargets].map((
          entry,
        ) => [carriedAssignedTargetKey(entry), entry]),
      ).values()];
      const combinedTargets = uniqueAssignedTargetCitations(
        current.plannerRound.priorAssignedTargetCitations ?? [],
        combinedCarriers,
      );
      const priorPeers = current.plannerRound.peerFindingCitations ?? [];
      const combinedPeers = [
        ...new Map([...priorPeers, ...peerFindings].map((citation) => [
          peerFindingKey(citation),
          citation,
        ])).values(),
      ];
      const workerSources = new Map(
        priorWorkers.map((source) => [source.taskId, source]),
      );
      const conflicts = workers.some(({ taskId, kind }) => {
        const previous = workerSources.get(taskId);
        return previous && previous.kind !== kind;
      });
      for (const source of workers) workerSources.set(source.taskId, source);
      if (
        combined.length > 12 || evidenceIds.length > 12 ||
        workerSources.size > 4 || conflicts ||
        combinedPeers.length > MAX_PEER_FINDING_CITATIONS ||
        combinedCarriers.length > 4 || combinedTargets.length > 4
      ) {
        if (requireCompatible) return undefined;
        continue;
      }
      if (
        combined.length === original.length &&
        workerSources.size === priorWorkers.length &&
        combinedPeers.length === priorPeers.length &&
        combinedCarriers.length === priorCarriers.length &&
        !attachObservation
      ) continue;
      updates.set(request.id, {
        ...current,
        evidenceIds,
        plannerRound: roundWithUpstreamCitations({
          ...current.plannerRound,
          ...(attachObservation && { committedObservation: incoming }),
          ...(workerSources.size > priorWorkers.length &&
            { workerSources: [...workerSources.values()] }),
          ...(combinedPeers.length > priorPeers.length &&
            { peerFindingCitations: combinedPeers }),
          ...(combinedCarriers.length > priorCarriers.length && {
            carriedAssignedTargetCitations: combinedCarriers,
            priorAssignedTargetCitations: combinedTargets,
          }),
        }, combined),
      });
    }
    return [...updates.values()];
  }

  function writeCitationUpdates(
    revision: string,
    updates: readonly AdaptiveTask[],
    time: number,
  ) {
    if (!updates.length) return;
    const save = db.prepare(
      "UPDATE adaptive_tasks SET evidenceIds = ?, plannerRound = ? WHERE id = ? AND revision = ?",
    );
    for (const task of updates) {
      save.run(
        JSON.stringify(task.evidenceIds),
        JSON.stringify(task.plannerRound),
        task.id,
        revision,
      );
      event.run(
        revision,
        task.id,
        "evidence_attached",
        task.attempts,
        time,
        "Planner attached validated investigation evidence.",
      );
    }
  }

  function setPlannerPriorities(revision: string, ordered: readonly string[]) {
    db.prepare(`UPDATE adaptive_tasks SET plannerPriority = NULL
      WHERE revision = ? AND status = 'queued' AND plannerPriority IS NOT NULL`)
      .run(revision);
    const ranked = db.prepare(
      `UPDATE adaptive_tasks SET plannerPriority = ?, retirementReason = NULL
      WHERE id = ? AND revision = ? AND status = 'queued' AND plannerRound IS NOT NULL`,
    );
    let count = 0;
    for (const [index, id] of ordered.entries()) {
      const held = lookup.get(id)?.retirementReason;
      if (!ranked.run(index + 1, id, revision).changes) continue;
      if (held) {
        event.run(
          revision,
          id,
          "retirement_withdrawn",
          0,
          now(),
          "The latest model plan prioritized this investigation.",
        );
      }
      event.run(
        revision,
        id,
        "planner_prioritized",
        0,
        now(),
        "The latest model plan prioritized this queued investigation.",
      );
      count++;
    }
    return count;
  }

  function setRetirementRecommendations(
    revision: string,
    proposed: ReadonlyMap<string, string>,
  ) {
    const setReason = db.prepare(
      "UPDATE adaptive_tasks SET retirementReason = ? WHERE id = ?",
    );
    const hasDependent = db.prepare(
      `SELECT 1 FROM adaptive_dependencies AS dependency
      JOIN adaptive_tasks AS dependent ON dependent.id = dependency.taskId
      WHERE dependency.dependencyId = ? AND dependent.status IN ('queued', 'running')
      LIMIT 1`,
    );
    for (const task of getRevisionTasks.all(revision).map(decodeTask)) {
      if (task.status !== "queued" || !task.plannerRound) continue;
      const reason = task.prioritized || task.dependencyRecommendation ||
          hasDependent.get(task.id)
        ? undefined
        : proposed.get(task.id);
      if (reason === task.retirementReason) continue;
      setReason.run(reason ?? null, task.id);
      event.run(
        revision,
        task.id,
        reason ? "retirement_recommended" : "retirement_withdrawn",
        task.attempts,
        now(),
        reason ??
          "The latest model plan withdrew its retirement recommendation.",
      );
    }
  }

  function optionalQueueChangeTargets(
    tasks: ReadonlyMap<string, AdaptiveTask>,
    changes: ReadonlyMap<string, DependencyChange>,
    queueChanges: PlannerQueueChanges,
    groupId?: string,
  ) {
    const targets = new Map<string, string>();
    for (const id of queueChanges.priorities ?? []) {
      targets.set(taskId(id), "Proposed planner priority.");
    }
    for (const { id, reason } of queueChanges.retirements ?? []) {
      if (targets.has(id)) return undefined;
      targets.set(taskId(id), boundedText(reason, "retirement reason", 300));
    }
    for (const id of targets.keys()) {
      const task = tasks.get(id);
      if (
        !task?.plannerRound || task.status !== "queued" || task.prioritized ||
        task.dependencyRecommendation?.id !== groupId || changes.has(id)
      ) return undefined;
      if (
        [...tasks.values()].some((other) =>
          ["queued", "running"].includes(other.status) &&
          (changes.get(other.id)?.prerequisites ?? other.prerequisites)
            .includes(id)
        )
      ) return undefined;
    }
    return targets;
  }

  function canChangeDependencies(
    tasks: ReadonlyMap<string, AdaptiveTask>,
    changes: ReadonlyMap<string, DependencyChange>,
    groupId?: string,
  ): boolean {
    for (const change of changes.values()) {
      const target = tasks.get(change.id);
      if (
        !target?.plannerRound || target.status !== "queued" ||
        target.attempts !== 0 ||
        target.plannerRound.requiredWorkflowOutcome ||
        target.plannerRound.futureWorkflowOutcome ||
        (target.plannerRound.committedObservation &&
          !change.prerequisites.includes(
            target.plannerRound.committedObservation.sourceTaskId,
          )) ||
        target.prioritized ||
        target.retirementReason ||
        taskWorkerSources(target).some(({ taskId }) =>
          !change.prerequisites.includes(taskId)
        ) ||
        target.plannerRound.carriedAssignedTargetCitations?.some((
          { carrierTaskId },
        ) => !change.prerequisites.includes(carrierTaskId)) ||
        target.dependencyRecommendation?.id !== groupId ||
        JSON.stringify(target.prerequisites) ===
          JSON.stringify(change.prerequisites)
      ) return false;
      const pending = [...change.prerequisites];
      const visited = new Set<string>();
      while (pending.length) {
        const id = pending.pop()!;
        if (id === target.id) return false;
        if (visited.has(id)) continue;
        visited.add(id);
        const task = tasks.get(id);
        if (
          !task || !["queued", "running", "completed"].includes(task.status) ||
          task.retirementReason ||
          (task.dependencyRecommendation &&
            task.dependencyRecommendation.id !== groupId)
        ) return false;
        pending.push(...(changes.get(id)?.prerequisites ?? task.prerequisites));
      }
    }
    return true;
  }

  function affectedDependencyContext(
    tasks: ReadonlyMap<string, AdaptiveTask>,
    changes: ReadonlyMap<string, DependencyChange>,
    additions: readonly { id: string }[],
    groupId?: string,
  ) {
    const proposed = new Set(additions.map(({ id }) => id));
    const dependents = new Map<string, AdaptiveTask[]>();
    for (const task of tasks.values()) {
      if (task.status !== "queued" && task.status !== "running") continue;
      for (
        const prerequisite of changes.get(task.id)?.prerequisites ??
          task.prerequisites
      ) {
        const children = dependents.get(prerequisite) ?? [];
        children.push(task);
        dependents.set(prerequisite, children);
      }
    }
    const pending = [...changes.keys()];
    const included = new Set(pending);
    const affected = new Map<string, readonly string[]>();
    while (pending.length) {
      for (const task of dependents.get(pending.pop()!) ?? []) {
        if (included.has(task.id)) continue;
        included.add(task.id);
        pending.push(task.id);
        if (proposed.has(task.id)) return;
        if (
          task.status !== "queued" || task.attempts !== 0 ||
          task.retirementReason || task.dependencyRecommendation?.id !== groupId
        ) return;
        affected.set(task.id, task.prerequisites);
      }
    }
    return affected;
  }

  return {
    saveAliasReadProof(
      proof: string,
      sources: readonly SharedAssetMappingSource[],
    ) {
      const serialized = JSON.stringify(sources);
      db.prepare(`
        INSERT INTO adaptive_alias_read_proofs (proof, sources)
        VALUES (?, ?) ON CONFLICT(proof) DO NOTHING
      `).run(proof, serialized);
      return db.prepare(
        "SELECT sources FROM adaptive_alias_read_proofs WHERE proof = ?",
      ).get(proof)?.sources === serialized;
    },

    readAliasReadProof(
      proof: string,
    ): readonly SharedAssetMappingSource[] | undefined {
      const row = db.prepare(
        "SELECT sources FROM adaptive_alias_read_proofs WHERE proof = ?",
      ).get(proof);
      return row && JSON.parse(String(row.sources));
    },

    /** Activate an evidence revision and add topologically ordered proposals. */
    sync(
      revision: string,
      requests: readonly AdaptiveTaskRequest[],
      expectedRevision?: string | null,
      evidence?: AdaptiveEvidenceRevision,
      incidentSources: readonly AdaptiveIncidentImpactSource[] = [],
      verificationSources: readonly AdaptiveVerificationReviewCandidate[] = [],
      expectedQueueWatermark?: number,
    ): AdaptiveTask[] {
      revision = revisionKey(revision);
      if (!Array.isArray(requests) || requests.length > MAX_ADAPTIVE_TASKS) {
        throw new Error("Too many Sentinel adaptive task proposals");
      }
      const tasks = requests.map((request) => normalizeTask(revision, request));
      return transaction(db, () => {
        const time = now();
        if (
          expectedQueueWatermark !== undefined &&
          taskQueueWatermark() !== expectedQueueWatermark
        ) throw new SentinelAdaptiveQueueChanged();
        if (
          expectedRevision !== undefined &&
          activeRevision() !== expectedRevision
        ) {
          if (expectedQueueWatermark !== undefined) {
            throw new SentinelAdaptiveQueueChanged();
          }
          throw new Error("Sentinel adaptive evidence revision changed");
        }
        const previous = activeRevision();
        recordExpiredModelReviews(revision, time);
        for (const id of new Set(evidence?.unavailableAssignments)) {
          const prior = lookup.get(taskId(id));
          const pending = prior?.revision === previous &&
            (prior?.status === "queued" || prior?.status === "running");
          const completed = prior?.status === "completed" &&
            prior.revision !== revision;
          if (!prior || previous === revision || (!pending && !completed)) {
            throw new Error(
              "Unavailable Sentinel assignment must belong to an earlier plan.",
            );
          }
          if (
            completed && db.prepare(`
            SELECT 1 FROM adaptive_events WHERE revision = ? AND taskId = ?
              AND event = 'assignment_unavailable'
          `).get(prior.revision, id)
          ) continue;
          event.run(
            prior.revision,
            id,
            "assignment_unavailable",
            prior.attempts,
            time,
            `The assignment could not be revalidated against evidence revision ${
              evidence!.number
            }.`,
          );
        }
        setActive(revision, time);
        if (evidence) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_evidence_revisions (
            revision TEXT NOT NULL REFERENCES adaptive_revisions(revision),
            evidenceNumber INTEGER NOT NULL,
            goalId TEXT NOT NULL,
            goalLabel TEXT NOT NULL,
            PRIMARY KEY (evidenceNumber, revision)
          )`);
          const latest = db.prepare(
            "SELECT revision FROM adaptive_evidence_revisions WHERE evidenceNumber = ? ORDER BY rowid DESC LIMIT 1",
          ).get(evidence.number) as { revision: string } | undefined;
          if (latest?.revision !== revision) {
            db.prepare(
              "INSERT OR REPLACE INTO adaptive_evidence_revisions VALUES (?, ?, ?, ?)",
            )
              .run(
                revision,
                evidence.number,
                evidence.goal.id,
                evidence.goal.label,
              );
          }
        }

        const existing = db.prepare(
          "SELECT id FROM adaptive_tasks WHERE revision = ?",
        ).all(revision);
        const ids = new Set([
          ...existing.map((task) => String(task.id)),
          ...tasks.map((task) => task.id),
        ]);
        if (ids.size > MAX_ADAPTIVE_TASKS) {
          throw new Error("Sentinel adaptive revision exceeds 1000 tasks");
        }
        const priorities: { id: string; order: number }[] = [];
        const recentPriority = db.prepare(`
          SELECT rowid, event FROM adaptive_events
          WHERE revision = (SELECT revision FROM adaptive_tasks WHERE id = ?)
            AND taskId = ? AND event IN ('prioritized', 'priority_withdrawn', 'claimed')
          ORDER BY rowid DESC LIMIT 1
        `);
        for (const task of tasks) {
          if (!enqueue(revision, task, time, evidence) || !task.carriedFrom) {
            continue;
          }
          const carriedRank = lookup.get(task.carriedFrom)?.operatorPriority;
          if (typeof carriedRank === "number") {
            db.prepare(
              "UPDATE adaptive_tasks SET operatorPriority = ? WHERE id = ? AND status = 'queued'",
            )
              .run(carriedRank, task.id);
          }
          const prior = recentPriority.get(task.carriedFrom, task.carriedFrom);
          if (prior?.event === "prioritized") {
            priorities.push({ id: task.id, order: Number(prior.rowid) });
          }
        }
        for (const task of priorities.sort((a, b) => a.order - b.order)) {
          event.run(
            revision,
            task.id,
            "prioritized",
            0,
            time,
            "Pending operator priority carried forward from the prior plan.",
          );
        }
        const saveEvidence = db.prepare(
          "UPDATE adaptive_tasks SET evidenceIds = ? WHERE id = ?",
        );
        for (const { targetId, sourceId } of incidentSources) {
          const target = lookup.get(targetId);
          const source = lookup.get(sourceId);
          if (
            target?.revision !== revision || target.kind !== "impact" ||
            (target.status !== "queued" && target.status !== "completed") ||
            source?.revision !== revision ||
            source.kind !== "review_incident" ||
            source.status !== "completed" ||
            typeof source.observation !== "string" ||
            typeof source.nodeId !== "string" ||
            !/^incident:[a-f0-9]{64}$/.test(source.nodeId)
          ) continue;
          const observation = JSON.parse(source.observation) as
            | Record<string, unknown>
            | null;
          if (
            observation?.id !== source.nodeId ||
            (observation.asset !== target.nodeId &&
              !(Array.isArray(observation.relatedAssetIds) &&
                observation.relatedAssetIds.includes(target.nodeId)))
          ) continue;
          const evidenceIds = decodeTask(target).evidenceIds;
          if (evidenceIds.length >= 64 || evidenceIds.includes(source.nodeId)) {
            continue;
          }
          saveEvidence.run(
            JSON.stringify([...evidenceIds, source.nodeId].sort()),
            targetId,
          );
          event.run(
            revision,
            targetId,
            "evidence_attached",
            Number(target.attempts),
            time,
            "A completed incident review supplied additional impact evidence.",
          );
        }
        const saveVerificationSource = db.prepare(`
          INSERT OR IGNORE INTO adaptive_verification_sources
            (revision, targetId, sourceId, evidenceId) VALUES (?, ?, ?, ?)
        `);
        const verificationObservations = new Map<string, {
          readonly digest: string;
          readonly failures?: ReadonlySet<string>;
        }>();
        for (
          const { targetId, sourceId, evidenceId, sourceObservationDigest }
            of verificationSources
        ) {
          const target = lookup.get(targetId);
          const source = lookup.get(sourceId);
          if (
            target?.revision !== revision ||
            target.kind !== "review_evidence" ||
            target.nodeId !== evidenceId ||
            source?.revision !== revision ||
            source.kind !== "verify_control_coverage" ||
            source.status !== "completed" ||
            typeof source.observation !== "string"
          ) continue;
          let proof = verificationObservations.get(sourceId);
          if (!proof) {
            const observation = JSON.parse(source.observation);
            const controls = observation?.controlVerification?.controls;
            const digested = typeof observation?.resultDigest === "string" &&
              /^[a-f0-9]{64}$/.test(observation.resultDigest);
            proof = {
              digest: createHash("sha256").update(source.observation).digest(
                "hex",
              ),
              // The planner validates an oversized observation against the
              // pinned full result before presenting the digest citation.
              failures: Array.isArray(controls)
                ? new Set(
                  controls.flatMap((control) =>
                    control?.status === "fail" &&
                      typeof control.evidenceId === "string"
                      ? [control.evidenceId]
                      : []
                  ),
                )
                : digested
                ? undefined
                : new Set(),
            };
            verificationObservations.set(sourceId, proof);
          }
          if (
            proof.digest !== sourceObservationDigest ||
            (proof.failures && !proof.failures.has(evidenceId))
          ) continue;
          const saved = saveVerificationSource.run(
            revision,
            targetId,
            sourceId,
            evidenceId,
          );
          if (saved.changes) {
            event.run(
              revision,
              targetId,
              "evidence_attached",
              Number(target.attempts),
              time,
              "A completed control verification cited this exact failure record.",
            );
          }
        }
        if (
          db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_peer_verifications'",
          ).get()
        ) {
          if (previous !== revision) {
            db.exec("DELETE FROM adaptive_peer_verifications");
          } else {
            db.prepare(
              "DELETE FROM adaptive_peer_verifications WHERE revision = ?",
            ).run(revision);
          }
        }
        return getRevisionTasks.all(revision).map(decodeTask);
      });
    },

    peerFindingVerifications(
      revision: string,
    ): AdaptivePeerFindingVerification[] {
      revision = revisionKey(revision);
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_peer_verifications'",
        ).get()
      ) return [];
      return db.prepare(`
        SELECT citation, verified FROM adaptive_peer_verifications
        WHERE revision = ? ORDER BY citation
      `).all(revision).map(({ citation, verified }) => ({
        citation: JSON.parse(String(citation)) as AdaptivePeerFindingCitation,
        verified: verified === 1,
      }));
    },

    prunePeerFindingVerifications(
      revision: string,
      citations: readonly AdaptivePeerFindingCitation[],
    ): void {
      revision = revisionKey(revision);
      if (citations.length > MAX_ADAPTIVE_TASKS * 4) {
        throw new Error("Too many selected Sentinel peer verifications");
      }
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_peer_verifications'",
        ).get()
      ) return;
      const keys = citations.map((citation) =>
        JSON.stringify(normalizePeerFindingCitation(citation))
      );
      db.prepare(`
        DELETE FROM adaptive_peer_verifications WHERE revision = ?
        AND citation NOT IN (SELECT value FROM json_each(?))
      `).run(revision, JSON.stringify(keys));
    },

    recordPeerFindingVerifications(
      revision: string,
      entries: readonly AdaptivePeerFindingVerification[],
      includeActive = false,
    ): void {
      revision = revisionKey(revision);
      if (
        !Array.isArray(entries) || entries.length > MAX_PEER_VERIFICATION_BATCH
      ) {
        throw new Error("Too many Sentinel peer verifications in one batch");
      }
      const normalized = Array.from(entries, (entry) => {
        if (!entry || typeof entry.verified !== "boolean") {
          throw new Error("Invalid Sentinel peer verification outcome");
        }
        return {
          citation: JSON.stringify(
            normalizePeerFindingCitation(entry.citation),
          ),
          verified: Number(entry.verified),
        };
      });
      if (!normalized.length) return;
      transaction(db, () => {
        if (!includeActive && revision === activeRevision()) return;
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_peer_verifications (
          revision TEXT NOT NULL,
          citation TEXT NOT NULL,
          verified INTEGER NOT NULL CHECK (verified IN (0, 1)),
          PRIMARY KEY(revision, citation)
        )`);
        db.prepare(
          "DELETE FROM adaptive_peer_verifications WHERE revision <> ?",
        ).run(revision);
        const save = db.prepare(`
          INSERT INTO adaptive_peer_verifications VALUES (?, ?, ?)
          ON CONFLICT(revision, citation) DO UPDATE SET verified = excluded.verified
        `);
        for (const { citation, verified } of normalized) {
          save.run(revision, citation, verified);
        }
        const count = db.prepare(
          "SELECT count(*) AS count FROM adaptive_peer_verifications",
        ).get();
        if (
          Number(count?.count) > MAX_ADAPTIVE_TASKS * MAX_PEER_FINDING_CITATIONS
        ) {
          throw new Error("Sentinel peer verification cache is full");
        }
      });
    },

    modelPlanCooldownRemaining() {
      const last = db.prepare(
        "SELECT MAX(started) AS latest FROM adaptive_model_attempts",
      ).get()?.latest;
      return typeof last === "number"
        ? Math.max(1, 60_000 - (now() - last))
        : 1;
    },

    /** Derive each idle wake from the last durable round for the same planning inputs. */
    modelPlannerHeartbeat(identity: string, intervalMs: number) {
      const base = revisionKey(identity);
      const prefix = `${base}:heartbeat:`;
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_history'",
        ).get()
      ) return undefined;
      const row = db.prepare(`
        SELECT identity, attempt, outcome, finished FROM adaptive_model_history
        WHERE identity = ? OR identity GLOB ?
        ORDER BY started DESC, identity DESC, attempt DESC LIMIT 1
      `).get(base, `${prefix}*`);
      if (!row) return undefined;
      if (row.outcome === 0 || (Number(row.outcome) < 0 && row.attempt === 1)) {
        return typeof row.identity === "string" &&
            row.identity.startsWith(prefix)
          ? row.identity
          : undefined;
      }
      if (
        typeof row.finished !== "number" || now() - row.finished < intervalMs
      ) {
        return undefined;
      }
      return `${prefix}${row.finished}`;
    },

    claimModelPlan(
      identity: string,
      context?: {
        readonly evidenceRevision?: number;
        readonly hintIds?: readonly number[];
        readonly findingReviewIds?: readonly number[];
        readonly incidentReviewIds?: readonly number[];
        readonly incidentCandidateIds?: readonly string[];
        readonly findingReviewId?: number;
        readonly incidentReviewId?: number;
        readonly formalGoalSetKey?: string;
        readonly operatingConstraintKey?: string;
        readonly executionEvidenceIds?: readonly string[];
      },
    ): number | "already_claimed" | "cooldown" {
      identity = revisionKey(identity);
      return transaction(db, () => {
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_attempts (
          identity TEXT PRIMARY KEY,
          started INTEGER NOT NULL
        )`);
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_leases (
          identity TEXT PRIMARY KEY REFERENCES adaptive_model_attempts(identity),
          attempt INTEGER NOT NULL,
          completed INTEGER NOT NULL DEFAULT 0
        )`);
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_history (
          identity TEXT NOT NULL REFERENCES adaptive_model_attempts(identity),
          attempt INTEGER NOT NULL,
          started INTEGER NOT NULL,
          outcome INTEGER NOT NULL DEFAULT 0,
          finished INTEGER,
          PRIMARY KEY(identity, attempt)
        )`);
        const prior = db.prepare(`
          SELECT attempts.started, lease.attempt, lease.completed
          FROM adaptive_model_attempts AS attempts
          LEFT JOIN adaptive_model_leases AS lease USING (identity)
          WHERE attempts.identity = ?
        `).get(identity);
        if (
          prior &&
          (prior.attempt === null || Number(prior.completed) > 0 ||
            Number(prior.attempt) >= 2)
        ) {
          return "already_claimed";
        }
        const time = now();
        const last = db.prepare(
          "SELECT MAX(started) AS latest FROM adaptive_model_attempts",
        ).get()?.latest;
        const goalSet = context?.formalGoalSetKey;
        let firstGoalRound = false;
        if (!prior && goalSet && /^[a-f0-9]{64}$/.test(goalSet)) {
          db.exec(
            `CREATE TABLE IF NOT EXISTS adaptive_model_formal_goal_rounds (
            goalSet TEXT PRIMARY KEY
          )`,
          );
          firstGoalRound = Boolean(
            db.prepare(
              "INSERT OR IGNORE INTO adaptive_model_formal_goal_rounds VALUES (?)",
            )
              .run(goalSet).changes,
          );
        }
        const constraintKey = context?.operatingConstraintKey;
        let firstConstraintRound = false;
        if (!prior && constraintKey && /^[a-f0-9]{64}$/.test(constraintKey)) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_constraint_rounds (
            constraintKey TEXT PRIMARY KEY
          )`);
          firstConstraintRound = Boolean(
            db.prepare(
              "INSERT OR IGNORE INTO adaptive_model_constraint_rounds VALUES (?)",
            ).run(constraintKey).changes,
          );
        }
        let firstExecutionRound = false;
        const executionEvidenceIds = context?.executionEvidenceIds;
        if (!prior && executionEvidenceIds?.length) {
          db.exec(
            `CREATE TABLE IF NOT EXISTS adaptive_model_execution_receipt_rounds (
            evidenceId TEXT PRIMARY KEY
          )`,
          );
          const remember = db.prepare(
            "INSERT OR IGNORE INTO adaptive_model_execution_receipt_rounds VALUES (?)",
          );
          for (const id of executionEvidenceIds) {
            if (
              /^(?:execution-evidence|native-workflow-evidence):[a-f0-9]{64}$/
                .test(id) &&
              remember.run(id).changes
            ) {
              firstExecutionRound = true;
            }
          }
        }
        const evidenceRevision = context?.evidenceRevision;
        let firstEvidenceRound = false;
        if (
          !prior && typeof evidenceRevision === "number" &&
          Number.isSafeInteger(evidenceRevision) && evidenceRevision > 0
        ) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_evidence_rounds (
            evidenceRevision INTEGER PRIMARY KEY
          )`);
          firstEvidenceRound = db.prepare(
            "INSERT OR IGNORE INTO adaptive_model_evidence_rounds VALUES (?)",
          ).run(evidenceRevision).changes === 1;
        }
        if (
          !firstGoalRound && !firstConstraintRound && !firstExecutionRound &&
          !firstEvidenceRound &&
          typeof last === "number" && time - last < 60_000
        ) {
          return "cooldown";
        }
        if (prior?.attempt != null) {
          db.prepare(`INSERT OR IGNORE INTO adaptive_model_history
            (identity, attempt, started, outcome) VALUES (?, ?, ?, ?)`)
            .run(identity, prior.attempt, prior.started, prior.completed);
          db.prepare(`UPDATE adaptive_model_history
            SET outcome = -1, finished = ?
            WHERE identity = ? AND attempt = ? AND outcome = 0`)
            .run(time, identity, prior.attempt);
        }
        const attempt = Number(prior?.attempt ?? 0) + 1;
        db.prepare(`INSERT INTO adaptive_model_attempts VALUES (?, ?)
          ON CONFLICT(identity) DO UPDATE SET started = excluded.started`).run(
          identity,
          time,
        );
        db.prepare(`INSERT INTO adaptive_model_leases VALUES (?, ?, 0)
          ON CONFLICT(identity) DO UPDATE SET attempt = excluded.attempt, completed = 0`)
          .run(
            identity,
            attempt,
          );
        db.prepare(`INSERT INTO adaptive_model_history
          (identity, attempt, started) VALUES (?, ?, ?)`).run(
          identity,
          attempt,
          time,
        );
        if (context?.findingReviewId || context?.incidentReviewId) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_decision_context (
            identity TEXT PRIMARY KEY REFERENCES adaptive_model_attempts(identity),
            findingReviewId INTEGER,
            incidentReviewId INTEGER
          )`);
          db.prepare(
            "INSERT OR IGNORE INTO adaptive_model_decision_context VALUES (?, ?, ?)",
          )
            .run(
              identity,
              context.findingReviewId ?? null,
              context.incidentReviewId ?? null,
            );
        }
        if (context?.hintIds !== undefined) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_hint_context (
            identity TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            hintIds TEXT NOT NULL,
            PRIMARY KEY(identity, attempt),
            FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_history(identity, attempt)
          )`);
          db.prepare("INSERT INTO adaptive_model_hint_context VALUES (?, ?, ?)")
            .run(identity, attempt, JSON.stringify(context.hintIds));
        }
        if (context?.findingReviewIds || context?.incidentReviewIds) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_decision_inputs (
            identity TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            findingReviewIds TEXT NOT NULL,
            incidentReviewIds TEXT NOT NULL,
            PRIMARY KEY(identity, attempt),
            FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_history(identity, attempt)
          )`);
          db.prepare(
            "INSERT INTO adaptive_model_decision_inputs VALUES (?, ?, ?, ?)",
          )
            .run(
              identity,
              attempt,
              JSON.stringify(context.findingReviewIds ?? []),
              JSON.stringify(context.incidentReviewIds ?? []),
            );
        }
        if (context?.incidentCandidateIds !== undefined) {
          const ids = context.incidentCandidateIds;
          if (
            ids.length > 12 || new Set(ids).size !== ids.length ||
            ids.some((id) => !/^incident:[a-f0-9]{64}$/.test(id))
          ) {
            throw new Error("Invalid Sentinel incident planning inputs");
          }
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_incident_inputs (
            identity TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            incidentCandidateIds TEXT NOT NULL,
            PRIMARY KEY(identity, attempt),
            FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_history(identity, attempt)
          )`);
          db.prepare(
            "INSERT INTO adaptive_model_incident_inputs VALUES (?, ?, ?)",
          )
            .run(identity, attempt, JSON.stringify(ids));
        }
        return attempt;
      });
    },

    /** Bind an immutable post-budget input receipt to the active attempt. */
    recordModelPlanInputManifest(
      identity: string,
      attempt: number,
      input: AdaptivePlannerInputManifest,
    ): boolean {
      identity = revisionKey(identity);
      if (!Number.isSafeInteger(attempt) || attempt < 1) {
        throw new Error("Invalid Sentinel planning attempt");
      }
      const manifest = normalizePlanningInputManifest(input);
      return transaction(db, () => {
        if (
          !db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_leases'",
          ).get()
        ) return false;
        const lease = db.prepare(`
          SELECT started FROM adaptive_model_leases
          JOIN adaptive_model_history USING (identity, attempt)
          WHERE identity = ? AND attempt = ? AND completed = 0 AND outcome = 0
        `).get(identity, attempt);
        if (!lease || now() >= Number(lease.started) + 30_000) return false;
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_input_manifests (
          identity TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          inputManifest TEXT NOT NULL,
          PRIMARY KEY(identity, attempt),
          FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_history(identity, attempt)
        )`);
        db.prepare(
          "INSERT OR IGNORE INTO adaptive_model_input_manifests VALUES (?, ?, ?)",
        ).run(identity, attempt, manifest);
        return db.prepare(`
          SELECT inputManifest FROM adaptive_model_input_manifests
          WHERE identity = ? AND attempt = ?
        `).get(identity, attempt)?.inputManifest === manifest;
      });
    },

    modelPlanStatus(identity: string) {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_leases'",
        ).get()
      ) return null;
      const row = db.prepare(`
        SELECT started, attempt, completed
        FROM adaptive_model_attempts JOIN adaptive_model_leases USING (identity)
        WHERE identity = ?
      `).get(revisionKey(identity));
      if (!row) return null;
      const attempt = Number(row.attempt);
      const started = Number(row.started);
      const status = row.completed === 1
        ? "completed"
        : row.completed === 2
        ? "no_new_assignments"
        : row.completed === 3
        ? "proposal_rejected"
        : row.completed === -2
        ? "superseded"
        : row.completed === 0 && now() < started + 30_000
        ? "running"
        : attempt < 2
        ? "retry_pending"
        : "exhausted";
      return { attempt, status };
    },

    /** Save a bounded read receipt on its dispatched and current attempt. */
    recordModelPlanRead(
      identity: string,
      attempt: number,
      read: AdaptivePlannerRead,
      recordToolEvent = false,
    ): boolean {
      identity = revisionKey(identity);
      if (!Number.isSafeInteger(attempt) || attempt < 1) {
        throw new Error("Invalid Sentinel planning attempt");
      }
      const normalized = normalizePlannerRead(read);
      const encoded = JSON.stringify(normalized);
      if (encoded.length > 32_768) {
        throw new Error("Sentinel planner read metadata is too large");
      }
      return transaction(db, () => {
        if (
          !db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_input_manifests'",
          ).get()
        ) return false;
        const lease = db.prepare(`
          SELECT started FROM adaptive_model_leases
          JOIN adaptive_model_history USING (identity, attempt)
          JOIN adaptive_model_input_manifests USING (identity, attempt)
          WHERE identity = ? AND attempt = ? AND completed = 0 AND outcome = 0
        `).get(identity, attempt);
        const recordedAt = now();
        if (!lease || recordedAt >= Number(lease.started) + 30_000) {
          return false;
        }
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_reads (
          identity TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          plannerReads TEXT NOT NULL,
          PRIMARY KEY(identity, attempt),
          FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_input_manifests(identity, attempt)
        )`);
        const saved = db.prepare(`
          INSERT INTO adaptive_model_reads VALUES (?, ?, json_array(json(?)))
          ON CONFLICT(identity, attempt) DO UPDATE
          SET plannerReads = json_insert(plannerReads, '$[#]', json(?))
          WHERE json_array_length(plannerReads) < ?
        `).run(identity, attempt, encoded, encoded, MAX_PLANNER_READS);
        if (Number(saved.changes) !== 1) return false;
        if (recordToolEvent) {
          db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_read_events (
            identity TEXT NOT NULL,
            attempt INTEGER NOT NULL,
            ordinal INTEGER NOT NULL,
            tool TEXT NOT NULL,
            outcome TEXT NOT NULL CHECK(outcome IN ('returned', 'error')),
            recordedAt INTEGER NOT NULL,
            PRIMARY KEY(identity, attempt, ordinal),
            FOREIGN KEY(identity, attempt) REFERENCES adaptive_model_reads(identity, attempt)
          ) STRICT`);
          db.prepare(`
            INSERT INTO adaptive_model_read_events
            SELECT identity, attempt, json_array_length(plannerReads) - 1, ?, ?, ?
            FROM adaptive_model_reads WHERE identity = ? AND attempt = ?
          `).run(
            normalized.tool,
            normalized.outcome,
            recordedAt,
            identity,
            attempt,
          );
        }
        return true;
      });
    },

    recordModelPlanReadCheckpoint(
      identity: string,
      attempt: number,
      evidenceRevision: number,
      promptSha256: string,
      projection: SentinelPlannerReadCheckpoint,
    ): boolean {
      const exact = parsePlannerReadCheckpoint(projection);
      if (!exact || !/^[a-f0-9]{64}$/.test(promptSha256)) return false;
      identity = revisionKey(identity);
      return transaction(db, () => {
        if (
          !db.prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_reads'",
          ).get()
        ) return false;
        const active = db.prepare(`
          SELECT started, plannerReads FROM adaptive_model_leases
          JOIN adaptive_model_history USING (identity, attempt)
          JOIN adaptive_model_reads USING (identity, attempt)
          WHERE identity = ? AND attempt = ? AND completed = 0 AND outcome = 0
        `).get(identity, attempt);
        const reads = active?.plannerReads;
        if (
          typeof reads !== "string" ||
          now() >= Number(active?.started) + 30_000
        ) return false;
        const saved = JSON.parse(reads) as AdaptivePlannerRead[];
        if (
          !exact.exchanges.every((exchange, index) => {
            const step = saved[index];
            return step?.tool === exchange.name &&
              step.outcome === "returned" &&
              step.resultSha256 === exchange.resultSha256 &&
              (exchange.name === SENTINEL_SAVED_REPOSITORY_VISIBILITY ||
                isDeepStrictEqual(step.goalReceiptRead?.args, exchange.args));
          })
        ) return false;
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_model_read_checkpoints (
          identity TEXT PRIMARY KEY, attempt INTEGER NOT NULL, evidenceRevision INTEGER NOT NULL,
          promptSha256 TEXT NOT NULL, projection TEXT NOT NULL
        ) STRICT`);
        db.prepare(
          "DELETE FROM adaptive_model_read_checkpoints WHERE evidenceRevision < ?",
        )
          .run(evidenceRevision);
        return db.prepare(`
          INSERT INTO adaptive_model_read_checkpoints VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(identity) DO UPDATE SET attempt = excluded.attempt,
            projection = excluded.projection
          WHERE adaptive_model_read_checkpoints.attempt <= excluded.attempt
            AND adaptive_model_read_checkpoints.evidenceRevision = excluded.evidenceRevision
            AND adaptive_model_read_checkpoints.promptSha256 = excluded.promptSha256
        `).run(
          identity,
          attempt,
          evidenceRevision,
          promptSha256,
          JSON.stringify(exact),
        )
          .changes === 1;
      });
    },

    clearModelPlanReadCheckpoint(identity: string, attempt: number) {
      if (
        db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_read_checkpoints'",
        ).get()
      ) {
        db.prepare(
          "DELETE FROM adaptive_model_read_checkpoints WHERE identity = ? AND attempt <= ?",
        )
          .run(revisionKey(identity), attempt);
      }
    },

    readModelPlanReadCheckpoint(
      identity: string,
      attempt: number,
      evidenceRevision: number,
      promptSha256: string,
    ) {
      if (
        attempt < 2 || !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_read_checkpoints'",
        ).get()
      ) return;
      const time = now();
      const row = db.prepare(`
        SELECT checkpoint.projection FROM adaptive_model_read_checkpoints AS checkpoint
        JOIN adaptive_model_leases AS lease USING (identity)
        JOIN adaptive_model_history AS history ON history.identity = lease.identity
          AND history.attempt = lease.attempt
        WHERE checkpoint.identity = ? AND checkpoint.attempt = ?
          AND checkpoint.evidenceRevision = ? AND checkpoint.promptSha256 = ?
          AND lease.attempt = ?
          AND lease.completed = 0 AND history.outcome = 0 AND history.started > ?
      `).get(
        revisionKey(identity),
        attempt - 1,
        evidenceRevision,
        promptSha256,
        attempt,
        time - 30_000,
      );
      if (typeof row?.projection === "string") {
        const parsed = parsePlannerReadCheckpoint(JSON.parse(row.projection));
        if (!parsed) {
          throw new Error("Invalid Sentinel planner read checkpoint");
        }
        return parsed;
      }
    },

    modelPlanHistory(
      identity: string,
      includeSteeredRounds = false,
      referencedRounds: readonly string[] = [],
      includeReadResults = false,
    ) {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_history'",
        ).get()
      ) return [];
      const base = revisionKey(identity);
      const hasDecisionContext = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_decision_context'",
      ).get();
      const hasHintContext = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_hint_context'",
      ).get();
      const hasDecisionInputs = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_decision_inputs'",
      ).get();
      const hasIncidentInputs = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_incident_inputs'",
      ).get();
      const hasInputManifest = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_input_manifests'",
      ).get();
      const hasPlannerReads = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_reads'",
      ).get();
      return db.prepare(`SELECT identity, attempt, started, outcome, finished
        ${hasHintContext ? ", hintIds" : ""}
        ${hasIncidentInputs ? ", incidentCandidateIds" : ""}
        ${hasDecisionInputs ? ", findingReviewIds, incidentReviewIds" : ""}
        ${hasDecisionContext ? ", findingReviewId, incidentReviewId" : ""}
        ${hasInputManifest ? ", inputManifest" : ""}
        ${hasPlannerReads ? ", plannerReads" : ""}
        FROM adaptive_model_history
        ${
        hasDecisionContext
          ? "LEFT JOIN adaptive_model_decision_context USING (identity)"
          : ""
      }
        ${
        hasHintContext
          ? "LEFT JOIN adaptive_model_hint_context USING (identity, attempt)"
          : ""
      }
        ${
        hasDecisionInputs
          ? "LEFT JOIN adaptive_model_decision_inputs USING (identity, attempt)"
          : ""
      }
        ${
        hasIncidentInputs
          ? "LEFT JOIN adaptive_model_incident_inputs USING (identity, attempt)"
          : ""
      }
        ${
        hasInputManifest
          ? "LEFT JOIN adaptive_model_input_manifests USING (identity, attempt)"
          : ""
      }
        ${
        hasPlannerReads
          ? "LEFT JOIN adaptive_model_reads USING (identity, attempt)"
          : ""
      }
        WHERE identity = ? OR (? = 1 AND (
          identity GLOB ? OR identity GLOB ? OR identity GLOB ?
          OR identity GLOB ? OR identity GLOB ? OR identity GLOB ? OR identity GLOB ?
        ))
          OR identity IN (SELECT value FROM json_each(?))
        ORDER BY started, identity, attempt`)
        .all(
          base,
          Number(includeSteeredRounds),
          `${base}:hint:*`,
          `${base}:review:*`,
          `${base}:obs:*`,
          `${base}:goal:*`,
          `${base}:constraints:*`,
          `${base}:heartbeat:*`,
          `${base}:route:*`,
          JSON.stringify(referencedRounds.map(revisionKey)),
        ).map((row) => {
          const hint = /:hint:(\d+)(?:$|:review:|:goal:|:constraints:|:obs:)/
            .exec(
              String(row.identity),
            );
          const inputManifest = typeof row.inputManifest === "string"
            ? decodePlanningInputManifest(row.inputManifest)
            : undefined;
          const hintIds = inputManifest?.hintIds ??
            (typeof row.hintIds === "string"
              ? JSON.parse(row.hintIds) as number[]
              : undefined);
          const findingReviewIds = inputManifest?.findingReviewIds ??
            (typeof row.findingReviewIds === "string"
              ? JSON.parse(row.findingReviewIds) as number[]
              : undefined);
          const incidentReviewIds = inputManifest?.incidentReviewIds ??
            (typeof row.incidentReviewIds === "string"
              ? JSON.parse(row.incidentReviewIds) as number[]
              : undefined);
          const incidentCandidateIds = inputManifest?.incidentCandidateIds ??
            (typeof row.incidentCandidateIds === "string"
              ? JSON.parse(row.incidentCandidateIds) as string[]
              : undefined);
          return {
            identity: String(row.identity),
            ...(typeof row.findingReviewId === "number" &&
              { findingReviewId: row.findingReviewId }),
            ...(typeof row.incidentReviewId === "number" &&
              { incidentReviewId: row.incidentReviewId }),
            ...(findingReviewIds !== undefined && { findingReviewIds }),
            ...(incidentReviewIds !== undefined && { incidentReviewIds }),
            ...(incidentCandidateIds !== undefined && { incidentCandidateIds }),
            ...(inputManifest !== undefined && { inputManifest }),
            ...(typeof row.plannerReads === "string" && {
              reads: (JSON.parse(row.plannerReads) as AdaptivePlannerRead[])
                .map(
                  (
                    {
                      sharedAssetLinksPage,
                      plannerProvenancePath,
                      plannerProvenanceNodeResult,
                      provenanceSearchResult,
                      plannerDefenseContainment,
                      plannerDigestResult,
                      plannerCoverageResult,
                      graphOverviewProjection,
                      discoveryPage,
                      ...read
                    },
                  ): AdaptivePlannerRead =>
                    includeReadResults
                      ? {
                        ...read,
                        sharedAssetLinksPage,
                        plannerProvenancePath,
                        plannerProvenanceNodeResult,
                        provenanceSearchResult,
                        plannerDefenseContainment,
                        plannerDigestResult,
                        plannerCoverageResult,
                        graphOverviewProjection,
                        discoveryPage,
                      }
                      : read,
                ),
            }),
            attempt: Number(row.attempt),
            ...(hintIds !== undefined && { hintIds }),
            ...(hint && { hintId: Number(hint[1]) }),
            started: new Date(Number(row.started)).toISOString(),
            finished: row.finished === null
              ? null
              : new Date(Number(row.finished)).toISOString(),
            outcome: row.outcome === 1
              ? "completed"
              : row.outcome === 2
              ? "no_new_assignments"
              : row.outcome === 3
              ? "proposal_rejected"
              : row.outcome === -2
              ? "superseded"
              : row.outcome === -3
              ? "failed"
              : row.outcome === -1
              ? "interrupted"
              : now() < Number(row.started) + 30_000
              ? "running"
              : "interrupted",
          };
        });
    },

    completeModelPlan(
      identity: string,
      attempt: number,
      outcome:
        | boolean
        | "superseded"
        | "failed"
        | "no_new_assignments"
        | "proposal_rejected" = true,
    ): void {
      identity = revisionKey(identity);
      const status = outcome === "superseded"
        ? -2
        : outcome === "failed"
        ? -3
        : outcome === "proposal_rejected"
        ? 3
        : outcome === "no_new_assignments"
        ? 2
        : outcome
        ? 1
        : -1;
      transaction(db, () => {
        const updated = db.prepare(
          `UPDATE adaptive_model_leases SET completed = ?
          WHERE identity = ? AND attempt = ? AND completed = 0`,
        ).run(status, identity, attempt);
        if (updated.changes) {
          db.prepare(
            `UPDATE adaptive_model_history SET outcome = ?, finished = ?
            WHERE identity = ? AND attempt = ?`,
          ).run(status, now(), identity, attempt);
        }
      });
    },

    evidenceForTask(target: string, before: number): number | undefined {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_evidence_revisions'",
        ).get()
      ) return undefined;
      const row = db.prepare(`
        SELECT candidate.evidenceNumber FROM adaptive_evidence_revisions AS candidate
        JOIN adaptive_tasks AS task ON task.revision = candidate.revision
        WHERE task.id = ? AND candidate.evidenceNumber < ?
          AND candidate.rowid = (
            SELECT MAX(mapping.rowid) FROM adaptive_evidence_revisions AS mapping
            WHERE mapping.evidenceNumber = candidate.evidenceNumber
          )
        ORDER BY candidate.evidenceNumber DESC LIMIT 1
      `).get(taskId(target), before);
      return row ? Number(row.evidenceNumber) : undefined;
    },

    forEvidence(number: number, selection: "exact" | "earlier" = "exact") {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_evidence_revisions'",
        ).get()
      ) return null;
      const row = db.prepare(
        `SELECT revision, goalId, goalLabel FROM adaptive_evidence_revisions
        WHERE evidenceNumber ${selection === "exact" ? "=" : "<"} ?
        ORDER BY evidenceNumber DESC, rowid DESC LIMIT 1`,
      ).get(number);
      return row
        ? {
          revision: String(row.revision),
          goal: { id: String(row.goalId), label: String(row.goalLabel) },
        }
        : null;
    },

    /** Read or replace the planner checklist for the active case run and evidence. */
    plannerTodoList(
      evidenceRevision: number,
      runId: string,
      replacement?: readonly TodoItem[],
    ): TodoList | undefined {
      const mapping = this.forEvidence(evidenceRevision);
      if (
        !mapping || mapping.goal.id !== runId ||
        mapping.revision !== activeRevision()
      ) return;
      if (replacement !== undefined) {
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_planner_todos (
          evidenceRevision INTEGER NOT NULL,
          runId TEXT NOT NULL,
          todos TEXT NOT NULL,
          PRIMARY KEY(evidenceRevision, runId)
        ) STRICT`);
        db.prepare(`INSERT INTO adaptive_planner_todos VALUES (?, ?, ?)
          ON CONFLICT(evidenceRevision, runId)
          DO UPDATE SET todos = excluded.todos`)
          .run(evidenceRevision, runId, JSON.stringify(replacement));
        return { todos: replacement };
      }
      if (
        !db.prepare(`SELECT 1 FROM sqlite_schema
        WHERE type = 'table' AND name = 'adaptive_planner_todos'`).get()
      ) {
        return { todos: [] };
      }
      const row = db.prepare(`SELECT todos FROM adaptive_planner_todos
        WHERE evidenceRevision = ? AND runId = ?`).get(evidenceRevision, runId);
      return { todos: row ? JSON.parse(String(row.todos)) : [] };
    },

    latestAssignments(
      before: number,
      goal: { id: string; label: string },
      operatorReason: string,
    ) {
      if (!this.forEvidence(before, "earlier")) return [];
      return db.prepare(`
        SELECT * FROM (
          SELECT task.*, mapping.evidenceNumber,
            ROW_NUMBER() OVER (
              PARTITION BY task.kind, task.nodeId, task.depth, task.reason IS ?,
              CASE WHEN json_extract(task.plannerRound, '$.graphFactOnly') = 1
                THEN COALESCE(
                  json_extract(task.plannerRound, '$.graphRelationship'),
                  json_extract(task.plannerRound, '$.graphFactId')
                )
                ELSE COALESCE(
                  json_extract(task.plannerRound, '$.passingRecheckId'),
                  json_extract(task.plannerRound, '$.passingRecheckForFindingId')
                )
              END
              ORDER BY mapping.evidenceNumber DESC, mapping.rowid DESC
            ) AS rank
          FROM adaptive_tasks AS task
          JOIN adaptive_evidence_revisions AS mapping ON mapping.revision = task.revision
          WHERE mapping.evidenceNumber < ? AND mapping.goalId = ?
            AND mapping.goalLabel = ?
        )
        WHERE rank = 1
        ORDER BY evidenceNumber DESC, id
      `).all(operatorReason, before, goal.id, goal.label).map((row) => ({
        task: decodeTask(row),
        evidenceNumber: Number(row.evidenceNumber),
      }));
    },

    /** Test exact recorded unavailability independently of paginated history. */
    wasAssignmentUnavailable(id: string): boolean {
      return !!db.prepare(`
        SELECT 1 FROM adaptive_tasks AS task
        WHERE task.id = ?
          AND EXISTS (
            SELECT 1 FROM adaptive_events AS event
            WHERE event.revision = task.revision AND event.taskId = task.id
              AND event.event = 'assignment_unavailable'
          )
          AND NOT EXISTS (
            SELECT 1 FROM adaptive_events AS event
            WHERE event.revision = task.revision AND event.taskId = task.id
              AND event.event = 'cancelled'
          )
      `).get(taskId(id));
    },

    activeRevision,
    priorAssignedTargetCitationCandidates,

    readPriorAssignedTargetCitation(
      citation: AdaptivePriorAssignedTargetCitation,
      beforeEvidenceRevision: number,
      goal: AdaptiveEvidenceRevision["goal"],
    ) {
      if (
        !Number.isSafeInteger(beforeEvidenceRevision) ||
        !Number.isSafeInteger(citation.stepIndex) || citation.stepIndex < 0 ||
        citation.stepIndex >= 16
      ) return;
      return priorAssignedTargetCitationFromSource(
        citation.sourceTaskId,
        citation.evidenceRevision,
        citation.targetId,
        beforeEvidenceRevision,
        goal,
        citation.stepIndex,
      );
    },
    taskQueueWatermark,

    verificationReviewSources(
      revision: string,
    ): AdaptiveVerificationReviewSource[] {
      return db.prepare(`
        SELECT targetId, sourceId, evidenceId FROM adaptive_verification_sources
        WHERE revision = ? ORDER BY targetId, sourceId
      `).all(revisionKey(revision)).map((
        { targetId, sourceId, evidenceId },
      ) => ({
        targetId: String(targetId),
        sourceId: String(sourceId),
        evidenceId: String(evidenceId),
      }));
    },

    plannerObservations(revision: string, allowedTaskIds?: readonly string[]) {
      const hasTrace = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_note_steps'",
      ).get();
      const evidenceRevision = hasTrace
        ? recordedEvidenceNumber(revision)
        : NaN;
      const scope = allowedTaskIds === undefined
        ? null
        : JSON.stringify(allowedTaskIds);
      return db.prepare(`WITH saved AS (
        SELECT t.id, t.kind, t.nodeId, t.evidenceIds, t.observation, note.note AS reviewSummary,
          json_extract(t.plannerRound, '$.priorAssignedTargetCitations') AS priorAssignedTargetCitations,
          ${hasTrace ? "trace.steps AS reviewSteps," : ""}
          ROW_NUMBER() OVER (ORDER BY (SELECT MAX(a.rowid) FROM adaptive_events a
            WHERE a.revision = t.revision AND a.taskId = t.id
              AND a.event IN ('completed', 'result_reused', 'fact_satisfied')) DESC, t.id) AS position
        FROM adaptive_tasks t
        LEFT JOIN adaptive_model_reviews review ON review.taskId = t.id
        LEFT JOIN adaptive_notes note ON note.rowid = review.noteId
          AND note.taskId = t.id AND note.revision = t.revision
        ${
        hasTrace
          ? "LEFT JOIN adaptive_note_steps trace ON trace.note_id = note.rowid"
          : ""
      }
        WHERE t.revision = ? AND t.status = 'completed'
          AND NOT ${protectedReviewSql("t")}
          AND json_extract(t.factSatisfaction, '$.protectedRepositoryVerdict') IS NULL
          AND t.observation IS NOT NULL
          AND (? IS NULL OR t.id IN (SELECT value FROM json_each(?)))
      )
      SELECT id, kind, nodeId, evidenceIds, reviewSummary, priorAssignedTargetCitations,
        ${
        hasTrace
          ? `(SELECT json_group_array(json_extract(step.value, '$.assignedTarget'))
          FROM json_each(saved.reviewSteps) step
          WHERE step.type = 'object'
            AND json_extract(step.value, '$.tool') = 'sentinel_assigned_target'
            AND json_extract(step.value, '$.outcome') = 'returned'
            AND json_type(step.value, '$.assignedTarget') = 'object'
        ) AS assignedTargets,
        (SELECT json_group_array(json_extract(step.value, '$.githubWorkflowRead'))
          FROM json_each(saved.reviewSteps) step
          WHERE step.type = 'object'
            AND json_extract(step.value, '$.tool') = 'sentinel_live_workflow_status'
            AND json_extract(step.value, '$.outcome') = 'returned'
            AND json_type(step.value, '$.githubWorkflowRead') = 'object'
        ) AS githubWorkflowReads,`
          : ""
      }
        CASE WHEN position <= 4 AND length(observation) <= 12000
          THEN observation END AS observation,
        substr(json_extract(observation, '$.summary'), 1, 180) AS summary,
        CASE WHEN json_type(observation, '$.relatedNodeIds') = 'array'
          THEN json_extract(observation, '$.relatedNodeIds') END AS relatedNodeIds
      FROM saved ORDER BY position LIMIT ?`).all(
        revision,
        scope,
        scope,
        MAX_ADAPTIVE_TASKS,
      )
        .map((row) => {
          const githubWorkflowReads = savedGitHubWorkflowReads(
            row.githubWorkflowReads,
            evidenceRevision,
          );
          const modelReviewRelatedNodeIds = row.kind === "review_incident"
            ? []
            : savedAssignedTargetEvidenceIds(row.assignedTargets, row.nodeId);
          const priorAssignedTargetCitations =
            typeof row.priorAssignedTargetCitations === "string"
              ? normalizeAssignedTargetCitations(
                JSON.parse(row.priorAssignedTargetCitations),
              ).filter(({ targetId }) => targetId === row.nodeId)
              : [];
          return {
            taskId: String(row.id),
            kind: String(row.kind),
            nodeId: row.nodeId as string | null,
            evidenceIds: JSON.parse(String(row.evidenceIds)) as string[],
            relatedNodeIds: validatedPlannerObservationNodeIds(
              row.relatedNodeIds,
            ),
            ...(modelReviewRelatedNodeIds.length &&
              { modelReviewRelatedNodeIds }),
            ...(priorAssignedTargetCitations.length &&
              { priorAssignedTargetCitations }),
            ...(githubWorkflowReads.length && { githubWorkflowReads }),
            ...(typeof row.reviewSummary === "string" &&
              { reviewSummary: row.reviewSummary }),
            ...(typeof row.observation === "string"
              ? {
                observation: JSON.parse(row.observation) as Record<
                  string,
                  unknown
                >,
              }
              : {
                observation: undefined,
                summary: typeof row.summary === "string" ? row.summary : null,
              }),
          };
        });
    },

    list(revision = activeRevision()): AdaptiveTask[] {
      return revision === null
        ? []
        : getRevisionTasks.all(revisionKey(revision)).map(decodeTask);
    },

    activeModelReviewTask(revision: string, id: string, token: string) {
      if (activeRevision() !== revision) return undefined;
      const time = now();
      const row = db.prepare(`
        SELECT task.*, review.attempts AS reviewAttempts FROM adaptive_tasks AS task
        JOIN adaptive_model_reviews AS review ON review.taskId = task.id
        WHERE task.id = ? AND task.revision = ? AND task.status = 'completed'
          AND review.token = ? AND review.availableAt > ? AND review.noteId IS NULL
          AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
            WHERE control.revision = task.revision AND control.taskId = task.id AND control.action = 'stop')
      `).get(taskId(id), revisionKey(revision), token, time);
      return row &&
          modelClaimControlsCurrent(
            revision,
            id,
            Number(row.reviewAttempts),
            time,
          )
        ? decodeTask(row)
        : undefined;
    },

    runningModelReviewControlIdentity(revision: string, id: string) {
      const row = db.prepare(`
        SELECT review.attempts, review.token FROM adaptive_model_reviews AS review
        JOIN adaptive_tasks AS task ON task.id = review.taskId
        WHERE task.revision = ? AND task.id = ? AND task.status = 'completed'
          AND review.token IS NOT NULL AND review.availableAt > ? AND review.noteId IS NULL
          AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
            WHERE control.revision = ? AND control.taskId = ? AND control.action = 'stop')
      `).get(revisionKey(revision), taskId(id), now(), revision, id);
      if (!row || typeof row.token !== "string") return;
      return { attempt: Number(row.attempts), leaseToken: row.token };
    },

    requestModelReviewControl(
      revision: string,
      id: string,
      requestId: string,
      action: "steer" | "stop",
      note?: string,
      allowNew = true,
      expected?: { attempt: number; leaseToken: string },
    ): SentinelWorkerControlReceipt | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        typeof requestId !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId) ||
        (action !== "steer" && action !== "stop") ||
        (action === "stop" && note !== undefined)
      ) return;
      const instruction = action === "steer"
        ? boundedText(note, "worker steering note", 1000)
        : undefined;
      return transaction(db, () => {
        const time = now();
        const result = assignmentControls.request(
          { requestId, revision, taskId: id, action, note: instruction },
          time,
          () => {
            if (!allowNew || activeRevision() !== revision) return;
            const current = db.prepare(`
              SELECT review.attempts, review.token FROM adaptive_model_reviews AS review
              JOIN adaptive_tasks AS task ON task.id = review.taskId
              WHERE task.revision = ? AND task.id = ? AND task.status = 'completed'
                AND review.token IS NOT NULL AND review.availableAt > ? AND review.noteId IS NULL
            `).get(revision, id, time);
            const attempt = current ? Number(current.attempts) : undefined;
            return !expected ||
                (expected.attempt === attempt &&
                  expected.leaseToken === current?.token)
              ? attempt
              : undefined;
          },
        );
        if (result?.created) {
          event.run(
            revision,
            id,
            action === "stop"
              ? "model_review_stop_requested"
              : "model_review_steered",
            result.admission,
            time,
            requestId,
          );
        }
        return result?.receipt;
      });
    },

    reviewModelStopRationale(
      revision: string,
      scope: SentinelQueuedCancellation & { readonly stoppedAttempt: number },
      policyDigest: string,
      eligible: (task: AdaptiveTask) => boolean,
      expected?: string,
    ) {
      return transaction(db, () => {
        const { requestId, taskId: id, stoppedAttempt: attempt, reason } =
          scope;
        if (activeRevision() !== revision) return;
        const prior = this.readQueuedCancellation(requestId);
        if (prior) {
          return prior.adaptiveRevision === revision &&
              Object.entries(scope).every(([key, value]) =>
                prior[key as keyof SentinelQueuedCancellation] === value
              )
            ? { receipt: prior }
            : undefined;
        }
        const row = lookup.get(id);
        if (
          row?.revision !== revision || row.status !== "completed" ||
          (row.kind !== "trace" && row.kind !== "impact") ||
          !eligible(decodeTask(row)) || mutationPending(revision, id) ||
          this.modelReviewControls(revision, id).stopped
        ) return;
        const time = now();
        const review = db.prepare(
          "SELECT token, attempts, noteId FROM adaptive_model_reviews WHERE taskId = ?",
        ).get(id);
        if (!review || review.noteId !== null) return;
        const hold = lastWorkerHold.get(revision, id);
        const paused = hold?.event === "model_review_paused";
        const token = typeof review.token === "string" ? review.token : null;
        if (
          paused
            ? token !== null || Number(review.attempts) !== attempt - 1 ||
              JSON.parse(String(hold.note)).scope.attempt !== attempt
            : !token || Number(review.attempts) !== attempt ||
              !this.activeModelReviewTask(revision, id, token)
        ) return;
        const binding = createHash("sha256").update(JSON.stringify([
          scope,
          policyDigest,
          token,
          paused ? hold.note : null,
        ])).digest("hex");
        if (expected === undefined) return { preview: binding };
        if (expected !== binding) return;
        const control = assignmentControls.request(
          { requestId, revision, taskId: id, action: "stop", note: reason },
          time,
          () => attempt,
        );
        if (!control?.created) return;
        if (token) {
          if (!assignmentLeases.release(id, token, attempt, time)) {
            throw new Error("Assignment lease changed during stop");
          }
        } else {
          db.prepare(
            "UPDATE adaptive_model_reviews SET attempts = ? WHERE taskId = ?",
          )
            .run(attempt, id);
        }
        event.run(
          revision,
          id,
          "model_review_stop_requested",
          attempt,
          time,
          requestId,
        );
        event.run(revision, id, "model_review_stopped", attempt, time, null);
        const receipt: SentinelQueuedCancellationReceipt = {
          ...scope,
          adaptiveRevision: revision,
          affectedTaskIds: [id],
          at: new Date(time).toISOString(),
        };
        event.run(
          revision,
          id,
          "operator_task_cancellation",
          attempt,
          time,
          JSON.stringify(receipt),
        );
        return { receipt, applied: true as const };
      });
    },

    resumedModelHoldPolicy(revision: string, id: string): string | undefined {
      const hold = lastWorkerHold.get(revision, id);
      return hold?.event === "model_review_resumed"
        ? JSON.parse(String(hold.note)).policyDigest
        : undefined;
    },

    hasReviewedWorkerResume(revision: string, id: string) {
      return lastWorkerHold.get(revisionKey(revision), taskId(id))?.event ===
        "model_review_resumed";
    },

    reviewModelHold(
      revision: string,
      scope: SentinelWorkerHold,
      policyDigest: string,
      eligible: (task: AdaptiveTask) => boolean,
      expected?: string,
    ) {
      return transaction(db, () => {
        const { action, requestId, taskId: id, evidenceRevision, attempt } =
          scope;
        const kind = action === "pause_assignment"
          ? "model_review_paused"
          : "model_review_resumed";
        const time = now();
        const previous = db.prepare(`
          SELECT revision, taskId, event, note, at FROM adaptive_events
          WHERE event IN ('model_review_paused', 'model_review_resumed')
            AND json_extract(CASE WHEN json_valid(note) THEN note END, '$.scope.requestId') = ?
        `).get(requestId);
        const task = lookup.get(id);
        if (
          activeRevision() !== revision || !task ||
          task.revision !== revision ||
          (task.kind !== "trace" && task.kind !== "impact") ||
          !eligible(decodeTask(task)) || mutationPending(revision, id) ||
          this.modelReviewControls(revision, id).stopped
        ) return;
        const receipt = (at: number) => ({
          ...scope,
          at: new Date(at).toISOString(),
        });
        if (previous) {
          const prior = JSON.parse(String(previous.note));
          if (
            previous.revision === revision && previous.taskId === id &&
            previous.event === kind && prior.policyDigest === policyDigest &&
            JSON.stringify(prior.scope) === JSON.stringify(scope)
          ) return { receipt: receipt(Number(previous.at)) };
          return;
        }
        if (
          db.prepare(
            "SELECT 1 FROM adaptive_worker_controls WHERE requestId = ?",
          ).get(requestId)
        ) return;
        const hold = lastWorkerHold.get(revision, id);
        const paused = hold?.event === "model_review_paused";
        const pause = action === "pause_assignment";
        if (paused === pause || !checkpoints.hasTable()) return;
        const checkpoint = db.prepare(`
          SELECT checkpoint FROM adaptive_worker_checkpoints
          WHERE revision = ? AND taskId = ? AND evidenceRevision = ? AND expiresAt > ? AND version = 1
        `).get(revision, id, evidenceRevision, time);
        if (typeof checkpoint?.checkpoint !== "string") return;
        const savedCheckpoint = JSON.parse(
          checkpoint.checkpoint,
        ) as AgentTurnCheckpoint;
        const calls = savedCheckpoint.history.flatMap(({ tool_calls }) =>
          tool_calls ?? []
        );
        if (
          !calls.length ||
          calls.some((call) =>
            !portablePausedWorkerRead(call, evidenceRevision)
          )
        ) return;
        const checkpointSha256 = createHash("sha256").update(
          checkpoint.checkpoint,
        ).digest("hex");
        const review = db.prepare(
          "SELECT token, attempts, availableAt, noteId FROM adaptive_model_reviews WHERE taskId = ?",
        ).get(id);
        if (!review || review.noteId !== null) return;
        const current = pause && typeof review.token === "string"
          ? this.activeModelReviewTask(revision, id, review.token)
          : undefined;
        if (pause) {
          if (!current || review.attempts !== attempt) return;
        } else {
          const saved = JSON.parse(String(hold?.note));
          if (
            review.token !== null || Number(review.attempts) !== attempt - 1 ||
            saved.scope.attempt !== attempt ||
            saved.policyDigest !== policyDigest ||
            saved.checkpointSha256 !== checkpointSha256
          ) return;
        }
        const binding = createHash("sha256").update(JSON.stringify([
          scope,
          policyDigest,
          checkpointSha256,
          review.token,
          Number(hold?.at ?? 0),
        ])).digest("hex");
        if (expected === undefined) return { preview: binding };
        if (expected !== binding) return;
        if (
          pause && !assignmentLeases.release(
            id,
            String(review.token),
            attempt - 1,
            time,
          )
        ) return;
        event.run(
          revision,
          id,
          kind,
          attempt,
          time,
          JSON.stringify({ scope, policyDigest, checkpointSha256 }),
        );
        return { receipt: receipt(time) };
      });
    },

    stoppedModelReviewRequestId(revision: string, id: string) {
      if (mutationPending(revision, id)) return undefined;
      const row = db.prepare(
        "SELECT requestId FROM adaptive_worker_controls WHERE revision = ? AND taskId = ? AND action = 'stop'",
      ).get(revisionKey(revision), taskId(id));
      return typeof row?.requestId === "string" ? row.requestId : undefined;
    },

    modelReviewControls(revision: string, id: string) {
      return assignmentControls.read(revisionKey(revision), taskId(id));
    },

    markModelReviewSteeringApplied(
      revision: string,
      id: string,
      token: string,
      steeringId: number,
    ): boolean {
      if (!Number.isSafeInteger(steeringId) || steeringId < 1) return false;
      return transaction(db, () => {
        if (!this.activeModelReviewTask(revision, id, token)) return false;
        return assignmentControls.markSteeringApplied(
          revision,
          id,
          steeringId,
          now(),
        );
      });
    },

    recordModelMutationBoundary(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      tools: readonly string[] | null,
      publicationIteration?: number,
      journalRequests?:
        readonly ({ requestId: string; argsDigest: string } | null)[],
      initialPrompt?: string,
    ): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        tools && (!tools.length || tools.length > 16 ||
          tools.some((name) => !/^sentinel_[a-z_]{1,80}$/.test(name)))
      ) return false;
      return transaction(db, () => {
        if (
          !validWorkflowResultLease(revision, id, token, evidenceRevision) ||
          mutationPending(revision, id) !== (tools === null)
        ) return false;
        if (tools && publicationIteration === 1 && journalRequests) {
          const authority = workerCheckpointAuthority(
            revision,
            id,
            token,
            evidenceRevision,
          );
          if (!authority) return false;
          if (!initialPrompt || initialPrompt.length > 8_000) return false;
          const baseline: AgentTurnCheckpoint = {
            history: [{ role: "user", content: initialPrompt }],
            completedIterations: 0,
            tokenUsage: { inputTokens: 0, outputTokens: 0 },
            nudgeCount: 0,
            eosRetries: 0,
            toolCallCounts: [],
          };
          if (
            !checkpoints.write(
              { revision, taskId: id, evidenceRevision },
              createHash("sha256").update(initialPrompt).digest("hex"),
              { ...baseline, ...authority },
            )
          ) return false;
        }
        event.run(
          revision,
          id,
          tools ? "model_mutation_pending" : "model_mutation_settled",
          0,
          now(),
          tools
            ? JSON.stringify(
              publicationIteration === undefined ? tools : {
                tools,
                publicationIteration,
                ...(journalRequests && { journalRequests }),
              },
            )
            : null,
        );
        if (tools === null) clearWorkerBatchReadReceipts(revision, id);
        return true;
      });
    },

    recordWorkerBatchReadReceipt(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      tool: string,
      stepIndex: number,
      result: string,
    ): void {
      const table = workerBatchReadTable(tool);
      if (
        !table || !Number.isSafeInteger(stepIndex) || stepIndex < 0 ||
        stepIndex >= 16 ||
        typeof result !== "string" || result.length > 7_000
      ) return;
      transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        const pending = pendingMutation.get(revision, id);
        if (
          pending?.event !== "model_mutation_pending" ||
          typeof pending.note !== "string"
        ) return;
        const names = JSON.parse(pending.note)?.tools;
        if (
          !Array.isArray(names) ||
          !names.includes(tool)
        ) return;
        const nodeId = lookup.get(id)?.nodeId;
        const sha256 = createHash("sha256").update(result).digest("hex");
        const step = progressForAuthority(
          revision,
          id,
          authority.controlClaimSha256,
        )[stepIndex];
        if (
          step?.tool !== tool || step.outcome !== "returned" ||
          (tool === ASSIGNED_TARGET_CHECKPOINT_TOOL
            ? step.assignedTarget?.targetId !== nodeId ||
              step.resultSnapshot?.sha256 !== sha256
            : tool === SENTINEL_TRAFFIC_LINKS
            ? step.trafficLinks?.sha256 !== sha256
            : table === workerBatchReadTables[3]
            ? !isSentinelRetainedReadReceipt(
              tool,
              step.goalReceiptRead?.args,
            ) ||
              step.goalReceiptRead?.sha256 !== sha256
            : step.recheckContext?.sha256 !== sha256)
        ) return;
        const key = table === workerBatchReadTables[3]
          ? "revision, taskId, stepIndex"
          : "revision, taskId";
        db.exec(
          `CREATE TABLE IF NOT EXISTS ${table} (
          revision TEXT NOT NULL,
          taskId TEXT NOT NULL REFERENCES adaptive_tasks(id),
          evidenceRevision INTEGER NOT NULL,
          pendingEvent INTEGER NOT NULL,
          stepIndex INTEGER NOT NULL,
          result TEXT NOT NULL,
          PRIMARY KEY(${key})
        )`,
        );
        db.prepare(
          `INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(${key}) DO UPDATE SET evidenceRevision = excluded.evidenceRevision,
            pendingEvent = excluded.pendingEvent, stepIndex = excluded.stepIndex, result = excluded.result`,
        )
          .run(
            revision,
            id,
            evidenceRevision,
            pending.rowid,
            stepIndex,
            result,
          );
      });
    },

    modelReviewProgress(revision: string, id: string): SentinelReviewStep[] {
      const row = db.prepare(
        "SELECT steps FROM adaptive_worker_progress WHERE revision = ? AND taskId = ?",
      )
        .get(revisionKey(revision), taskId(id));
      return typeof row?.steps === "string"
        ? JSON.parse(row.steps) as SentinelReviewStep[]
        : [];
    },

    readLeasedModelReviewProgress(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
    ): SentinelReviewStep[] {
      revision = revisionKey(revision);
      id = taskId(id);
      const authority = workerCheckpointAuthority(
        revision,
        id,
        token,
        evidenceRevision,
      );
      return authority
        ? progressForAuthority(revision, id, authority.controlClaimSha256)
        : [];
    },

    recordModelReviewProgress(
      revision: string,
      id: string,
      token: string,
      steps: readonly SentinelReviewStep[],
    ): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      return transaction(db, () => {
        const evidenceRevision = recordedEvidenceNumber(revision);
        const authority = evidenceRevision === undefined
          ? undefined
          : workerCheckpointAuthority(revision, id, token, evidenceRevision);
        if (!authority) return false;
        const retained = steps.slice(0, 16).map((step) =>
          normalizeSentinelWorkflowReviewStep(step, evidenceRevision)
        );
        const saved = progressForAuthority(
          revision,
          id,
          authority.controlClaimSha256,
        );
        if (
          saved.some((step, index) => !isDeepStrictEqual(step, retained[index]))
        ) return false;
        const encoded = JSON.stringify(retained);
        if (new TextEncoder().encode(encoded).length > 128 * 1024) return false;
        db.prepare(`
          INSERT INTO adaptive_worker_progress
            (taskId, revision, steps, controlClaimSha256) VALUES (?, ?, ?, ?)
          ON CONFLICT(taskId) DO UPDATE SET steps = excluded.steps,
            controlClaimSha256 = excluded.controlClaimSha256
        `).run(id, revision, encoded, authority.controlClaimSha256 ?? null);
        for (
          const [offset, { tool, outcome }] of retained.slice(saved.length)
            .entries()
        ) {
          if (outcome !== "returned" && outcome !== "error") continue;
          const identity = JSON.stringify([
            revision,
            id,
            authority.attempt,
            authority.controlClaimSha256,
            saved.length + offset,
          ]);
          const receipt = `worker-step:${
            createHash("sha256").update(identity).digest("hex")
          }`;
          event.run(
            revision,
            id,
            "model_tool_response_committed",
            authority.attempt,
            now(),
            JSON.stringify({ tool, outcome, receipt }),
          );
        }
        const publicationIndex = retained.findIndex((step) =>
          step.tool === "sentinel_publish_workflow_observation" &&
          step.outcome === "returned" && typeof step.target === "string"
        );
        if (publicationIndex >= 0) {
          observationJournal.attachPublicationStep(
            revision,
            id,
            evidenceRevision,
            retained[publicationIndex].target!,
            publicationIndex,
          );
        }
        return true;
      });
    },

    /** Replay a normalized network result only under the exact current review lease. */
    readLeasedGitHubWorkflowResult(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
    ): SentinelGitHubWorkflowReadReceipt | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      if (!hasGitHubWorkflowResultTable()) return;
      return transaction(
        db,
        () => {
          const authority = workerCheckpointAuthority(
            revision,
            id,
            token,
            evidenceRevision,
          );
          return authority
            ? readWorkflowResult(
              revision,
              id,
              evidenceRevision,
              authority.controlClaimSha256,
            )
            : undefined;
        },
      );
    },

    commitLeasedWorkerNarrative(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      stepIndex: number,
      value: SentinelWorkerNarrativeReceipt,
    ) {
      const receipt = readWorkerNarrativeReceipt(value);
      if (
        !receipt || !Number.isSafeInteger(stepIndex) || stepIndex < 0 ||
        stepIndex >= 16 ||
        (receipt.factSources !== undefined &&
          receipt.factSources[0].stepIndex !== stepIndex)
      ) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        const steps = progressForAuthority(
          revision,
          id,
          authority.controlClaimSha256,
        );
        const producer = lookup.get(id);
        if (typeof producer?.nodeId !== "string") return;
        for (const proof of workerNarrativeSources(receipt, stepIndex)) {
          const source = steps[proof.stepIndex];
          const alert = source?.goalReceiptRead &&
            sentinelDefenseReadArgs(source.goalReceiptRead.args);
          if (
            source?.outcome !== "returned" ||
            (proof.trafficDigest
              ? source.tool !== SENTINEL_TRAFFIC_READ ||
                source.trafficRead?.sha256 !== proof.sourceSha256 ||
                source.trafficRead.evidenceId !== proof.evidenceId ||
                source.trafficRead.digest !== proof.trafficDigest ||
                source.trafficRead.revision !== evidenceRevision
              : proof.upstreamCheck
              ? source.tool !== "sentinel_defense" ||
                source.goalReceiptRead?.sha256 !== proof.sourceSha256 ||
                alert?.alertId !== proof.evidenceId ||
                alert?.upstreamCheck !== proof.upstreamCheck
              : source.tool !== ASSIGNED_TARGET_CHECKPOINT_TOOL ||
                source.assignedTarget?.targetId !== producer.nodeId ||
                !source.assignedTarget.linkedNodeIds.includes(
                  proof.evidenceId,
                ) ||
                source.resultSnapshot?.sha256 !== proof.sourceSha256)
          ) return;
        }
        const committed = narrativeJournal.publish({
          revision,
          taskId: id,
          evidenceRevision,
          stepIndex,
          targetId: producer.nodeId,
        }, receipt);
        if (committed?.created) {
          event.run(
            revision,
            id,
            "worker_narrative_committed",
            producer.attempts,
            now(),
            committed.observation.id,
          );
        }
        return committed;
      });
    },

    readWorkerNarrative(revision: string, id: string) {
      return isWorkerNarrativeId(id)
        ? narrativeJournal.readById(revision, id)
        : undefined;
    },

    listWorkerNarratives(
      revision: string,
      options: {
        evidenceRevision: number;
        targetIds?: readonly string[];
        excludeTaskId?: string;
      },
      allowed: (
        asset: string,
        evidence: string,
        trafficDigest?: string,
        upstreamCheck?: string,
      ) => boolean,
      limit = 6,
      offset = 0,
    ) {
      if (
        !Number.isSafeInteger(limit) || limit < 1 ||
        limit > MAX_WORKER_NARRATIVES ||
        !Number.isSafeInteger(offset) || offset < 0 ||
        offset > MAX_WORKER_NARRATIVES
      ) return [];
      const records: ReturnType<typeof narrativeJournal.list> = [];
      const pageSize = 128;
      let authorized = 0;
      for (let start = 0; start < MAX_WORKER_NARRATIVES; start += pageSize) {
        const page = narrativeJournal.list(revision, start, pageSize, {
          ...options,
          latestFirst: true,
        });
        for (const record of page) {
          if (
            !workerNarrativeSources(record.receipt, record.stepIndex).every((
              source,
            ) =>
              allowed(
                record.targetId,
                source.evidenceId,
                source.trafficDigest,
                source.upstreamCheck,
              )
            )
          ) continue;
          if (authorized++ < offset) continue;
          records.push(record);
          if (records.length === limit) return records;
        }
        if (page.length < pageSize) break;
      }
      return records;
    },

    commitLeasedWorkflowObservation(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      stepIndex: number,
    ): AdaptiveWorkflowObservation | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        !Number.isSafeInteger(stepIndex) || stepIndex < 0 || stepIndex >= 16
      ) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority || !hasGitHubWorkflowResultTable()) return;
        const producer = lookup.get(id);
        const targetId = producer?.nodeId;
        const receipt = readWorkflowResult(
          revision,
          id,
          evidenceRevision,
          authority.controlClaimSha256,
        );
        if (!producer || typeof targetId !== "string" || !receipt) return;
        const committed = observationJournal.publish({
          revision,
          taskId: id,
          targetId,
          evidenceRevision,
          stepIndex,
        }, receipt);
        if (committed?.created) {
          event.run(
            revision,
            id,
            "workflow_observation_committed",
            producer.attempts,
            now(),
            committed.observation.id,
          );
        }
        return committed?.observation;
      });
    },

    listLeasedWorkflowObservations(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      offset = 0,
      limit = 10,
    ): AdaptiveWorkflowObservation[] {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        !validWorkflowObservationPage(offset, limit)
      ) return [];
      return transaction(db, () => {
        if (!validWorkflowResultLease(revision, id, token, evidenceRevision)) {
          return [];
        }
        const targetId = lookup.get(id)?.nodeId;
        if (typeof targetId !== "string") return [];
        return observationJournal.list(revision, offset, limit, {
          evidenceRevision,
          targetIds: [targetId],
          excludeTaskId: id,
        });
      });
    },

    readLeasedWorkflowObservation(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      receiptId: string,
    ): AdaptiveWorkflowObservation | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        !/^workflow-observation:[a-f0-9]{64}$/.test(receiptId)
      ) return;
      return transaction(db, () => {
        if (!validWorkflowResultLease(revision, id, token, evidenceRevision)) {
          return;
        }
        const targetId = lookup.get(id)?.nodeId;
        if (typeof targetId !== "string") return;
        return observationJournal.readPeer(
          revision,
          receiptId,
          targetId,
          evidenceRevision,
          id,
        );
      });
    },

    /** Trusted, revision-pinned projection for provenance and historical export. */
    workflowObservations(
      revision: string,
      offset = 0,
      limit = 30,
      scope?: {
        evidenceRevision: number;
        targetIds?: readonly string[];
        latestFirst?: boolean;
      },
    ): AdaptiveWorkflowObservation[] {
      revision = revisionKey(revision);
      if (
        !validWorkflowObservationPage(offset, limit)
      ) return [];
      return observationJournal.list(revision, offset, limit, scope);
    },

    workflowObservationByPublicationStep(
      revision: string,
      id: string,
      index: number,
    ): AdaptiveWorkflowObservation | undefined {
      if (!Number.isSafeInteger(index) || index < 0 || index >= 16) return;
      return observationJournal.readByPublicationStep(
        revisionKey(revision),
        taskId(id),
        index,
      );
    },

    workflowObservationById(
      revision: string,
      receiptId: string,
    ): AdaptiveWorkflowObservation | undefined {
      revision = revisionKey(revision);
      if (!/^workflow-observation:[a-f0-9]{64}$/.test(receiptId)) return;
      return observationJournal.readById(revision, receiptId);
    },

    pendingTrafficFindingReplay(revision: string, id: string) {
      const marker = pendingMutation.get(revisionKey(revision), taskId(id));
      if (
        marker?.event !== "model_mutation_settled" ||
        typeof marker.note !== "string"
      ) return;
      return /^traffic-finding-replay:([a-f0-9-]{36})$/.exec(marker.note)?.[1];
    },

    readLeasedWorkerCheckpoint(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      promptSha256: string,
      lookupMutation?: SentinelJournalMutationLookup,
      reopenLinkedPayload?: ReopenLinkedTrafficPayload,
    ): AgentTurnCheckpoint | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      if (!/^[a-f0-9]{64}$/.test(promptSha256) || !checkpoints.hasTable()) {
        return;
      }
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        const checkpoint = checkpoints.read(
          { revision, taskId: id, evidenceRevision },
          promptSha256,
        );
        const nodeId = lookup.get(id)?.nodeId;
        const receipt = hasGitHubWorkflowResultTable()
          ? readWorkflowResult(
            revision,
            id,
            evidenceRevision,
            authority.controlClaimSha256,
          )
          : undefined;
        if (
          typeof nodeId !== "string" || !checkpoint ||
          checkpoint.controlClaimSha256 !== authority.controlClaimSha256
        ) return;
        return normalizeWorkerCheckpoint(
          checkpoint,
          promptSha256,
          nodeId,
          receipt,
          progressForAuthority(revision, id, authority.controlClaimSha256),
          assignmentPublication(revision, id, evidenceRevision),
          this.modelReviewControls(revision, id).steering,
          lookupMutation &&
            ((tool, requestId, selector) =>
              lookupMutation(id, nodeId, tool, requestId, selector)),
          reopenLinkedPayload,
        );
      });
    },

    recordLeasedWorkerCheckpoint(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      promptSha256: string,
      checkpoint: AgentTurnCheckpoint,
      lookupMutation?: SentinelJournalMutationLookup,
    ): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      if (
        !/^[a-f0-9]{64}$/.test(promptSha256)
      ) return false;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return false;
        const nodeId = lookup.get(id)?.nodeId;
        const receipt = hasGitHubWorkflowResultTable()
          ? readWorkflowResult(
            revision,
            id,
            evidenceRevision,
            authority.controlClaimSha256,
          )
          : undefined;
        if (typeof nodeId !== "string") return false;
        const normalized = normalizeWorkerCheckpoint(
          checkpoint,
          promptSha256,
          nodeId,
          receipt,
          progressForAuthority(revision, id, authority.controlClaimSha256),
          assignmentPublication(revision, id, evidenceRevision),
          this.modelReviewControls(revision, id).steering,
          lookupMutation &&
            ((tool, requestId, selector) =>
              lookupMutation(id, nodeId, tool, requestId, selector)),
        );
        if (!normalized) return false;
        return checkpoints.write(
          { revision, taskId: id, evidenceRevision },
          promptSha256,
          { ...normalized, ...authority },
        );
      });
    },

    /** Stage the first canonical result before making it visible to a worker. */
    readLeasedRepositoryVisibility(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
    ): SentinelRepositoryVisibilityReceipt | undefined {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_repository_visibility_results'",
        ).get()
      ) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        const row = db.prepare(
          `SELECT receipt FROM adaptive_repository_visibility_results
          WHERE revision = ? AND taskId = ? AND evidenceRevision = ? AND controlClaimSha256 IS ?`,
        )
          .get(
            revision,
            id,
            evidenceRevision,
            authority.controlClaimSha256 ?? null,
          );
        return typeof row?.receipt === "string"
          ? repositoryVisibilityReceipt(JSON.parse(row.receipt))
          : undefined;
      });
    },

    listCommittedRepositoryVisibility(
      revision: string,
      evidenceRevision: number,
    ) {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_repository_visibility_results'",
        ).get()
      ) return [];
      return db.prepare(`SELECT task.id AS taskId, task.nodeId AS assetId
        FROM adaptive_repository_visibility_results AS receipt
        JOIN adaptive_tasks AS task ON task.id = receipt.taskId AND task.revision = receipt.revision
        WHERE receipt.revision = ? AND receipt.evidenceRevision = ?
        AND json_type(receipt.receipt, '$.branch') IS NULL
        AND receipt.sourceStepIndex IS NOT NULL AND task.nodeId IS NOT NULL
        ORDER BY receipt.rowid DESC LIMIT ?`).all(
        revision,
        evidenceRevision,
        MAX_ADAPTIVE_TASKS,
      ).flatMap(({ taskId, assetId }) =>
        typeof taskId === "string" && typeof assetId === "string"
          ? [{ taskId, assetId }]
          : []
      );
    },

    recordLeasedRepositoryVisibility(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      value: SentinelRepositoryVisibilityReceipt,
    ): SentinelRepositoryVisibilityReceipt | undefined {
      const receipt = repositoryVisibilityReceipt(value);
      if (receipt?.evidenceRevision !== evidenceRevision) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        db.exec(
          `CREATE TABLE IF NOT EXISTS adaptive_repository_visibility_results (
          revision TEXT NOT NULL,
          taskId TEXT NOT NULL REFERENCES adaptive_tasks(id),
          evidenceRevision INTEGER NOT NULL,
          receipt TEXT NOT NULL,
          controlClaimSha256 TEXT,
          sourceStepIndex INTEGER,
          PRIMARY KEY(revision, taskId, evidenceRevision)
        )`,
        );
        const row = db.prepare(
          `INSERT INTO adaptive_repository_visibility_results
          (revision, taskId, evidenceRevision, receipt, controlClaimSha256)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(revision, taskId, evidenceRevision) DO NOTHING
          RETURNING receipt`,
        ).get(
          revision,
          id,
          evidenceRevision,
          JSON.stringify(receipt),
          authority.controlClaimSha256 ?? null,
        );
        return typeof row?.receipt === "string"
          ? repositoryVisibilityReceipt(JSON.parse(row.receipt))
          : undefined;
      });
    },

    confirmLeasedRepositoryVisibility(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      sourceStepIndex: number,
      result: string,
    ) {
      if (
        !Number.isSafeInteger(sourceStepIndex) || sourceStepIndex < 0 ||
        sourceStepIndex >= 16
      ) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        const task = lookup.get(id);
        if (!authority || typeof task?.nodeId !== "string") return;
        const row = db.prepare(
          `SELECT receipt FROM adaptive_repository_visibility_results
          WHERE revision = ? AND taskId = ? AND evidenceRevision = ?
            AND controlClaimSha256 IS ? AND sourceStepIndex IS NULL`,
        ).get(
          revision,
          id,
          evidenceRevision,
          authority.controlClaimSha256 ?? null,
        );
        if (typeof row?.receipt !== "string") return;
        const receipt = repositoryVisibilityReceipt(JSON.parse(row.receipt));
        if (
          !receipt ||
          JSON.stringify(
              projectRepositoryVisibility(receipt, id, task.nodeId),
            ) !== result
        ) return;
        db.prepare(
          `UPDATE adaptive_repository_visibility_results SET sourceStepIndex = ?
          WHERE revision = ? AND taskId = ? AND evidenceRevision = ?`,
        )
          .run(sourceStepIndex, revision, id, evidenceRevision);
        return true;
      });
    },

    /** Stage the first canonical result before making it visible to a worker. */
    recordLeasedGitHubWorkflowResult(
      revision: string,
      id: string,
      token: string,
      evidenceRevision: number,
      value: SentinelGitHubWorkflowReadReceipt,
    ): SentinelGitHubWorkflowReadReceipt | undefined {
      revision = revisionKey(revision);
      id = taskId(id);
      const receipt = readSentinelGitHubWorkflowReadReceipt(
        value,
        evidenceRevision,
      );
      if (!receipt) return;
      return transaction(db, () => {
        const authority = workerCheckpointAuthority(
          revision,
          id,
          token,
          evidenceRevision,
        );
        if (!authority) return;
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_live_workflow_results (
          revision TEXT NOT NULL,
          taskId TEXT NOT NULL REFERENCES adaptive_tasks(id),
          evidenceRevision INTEGER NOT NULL,
          receipt TEXT NOT NULL,
          controlClaimSha256 TEXT,
          PRIMARY KEY(revision, taskId, evidenceRevision)
        )`);
        db.prepare(`
          INSERT INTO adaptive_live_workflow_results
            (revision, taskId, evidenceRevision, receipt, controlClaimSha256)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(revision, taskId, evidenceRevision) DO UPDATE
            SET receipt = excluded.receipt, controlClaimSha256 = excluded.controlClaimSha256
          WHERE adaptive_live_workflow_results.controlClaimSha256 IS NOT excluded.controlClaimSha256
        `).run(
          revision,
          id,
          evidenceRevision,
          JSON.stringify(receipt),
          authority.controlClaimSha256 ?? null,
        );
        return readWorkflowResult(
          revision,
          id,
          evidenceRevision,
          authority.controlClaimSha256,
        );
      });
    },

    readOperatorAssignmentIntent,

    /** Bind exact operator intent and its queue effect in a single transaction. */
    recordOperatorAssignmentIntent(
      input: AdaptiveOperatorAssignmentIntentInput,
    ): AdaptiveOperatorAssignmentIntentReceipt | undefined {
      return transaction(
        db,
        () =>
          writeOperatorAssignmentIntent(
            input,
            (revision) => this.forEvidence(revision),
          ),
      );
    },

    readOperatorAssignmentBatch,

    recordOperatorAssignmentBatch(
      batch: AdaptiveGraphAssignmentBatch,
      inputs: readonly AdaptiveOperatorAssignmentIntentInput[],
    ): AdaptiveGraphAssignmentBatchReceipt | undefined {
      if (
        !operatorAssignmentRequestId(batch.requestId) || !inputs.length ||
        inputs.length > 8 || inputs.length !== batch.assignments.length ||
        inputs.some((input, index) => {
          const selection = batch.assignments[index];
          return input.runId !== batch.runId ||
            input.evidenceRevision !== batch.evidenceRevision ||
            input.adaptiveRevision !== batch.adaptiveRevision ||
            (selection.kind !== "trace" && selection.kind !== "impact") ||
            input.task.kind !== selection.kind ||
            input.task.nodeId !== selection.nodeId ||
            !isDeepStrictEqual(
              input.task.plannerRound?.sourceEvidence,
              selection.sourceEvidence,
            ) ||
            input.question !== selection.question ||
            input.prioritize !== selection.prioritizeNext ||
            input.priorityRank !== selection.priorityRank;
        }) ||
        new Set(
            inputs.map(({ task }) =>
              sentinelAdaptiveTaskId(batch.adaptiveRevision, task)
            ),
          ).size !== inputs.length
      ) return;
      const denied = Symbol("Ineligible Sentinel graph assignment");
      try {
        return transaction(db, () => {
          if (readOperatorAssignmentBatch(batch.requestId)) throw denied;
          db.exec(
            `CREATE TABLE IF NOT EXISTS adaptive_operator_assignment_batches (
            requestId TEXT PRIMARY KEY, receipt TEXT NOT NULL
          ) STRICT`,
          );
          if (
            Number(
              db.prepare(
                "SELECT COUNT(*) AS count FROM adaptive_operator_assignment_batches",
              ).get()?.count,
            ) >= 4096
          ) return;
          const receipts = inputs.map((input) => {
            const receipt = writeOperatorAssignmentIntent(
              input,
              (revision) => this.forEvidence(revision),
            );
            if (!receipt) throw denied;
            return receipt;
          });
          const saved = { ...batch, receipts };
          db.prepare(
            "INSERT INTO adaptive_operator_assignment_batches VALUES (?, ?)",
          )
            .run(batch.requestId, JSON.stringify(saved));
          return saved;
        });
      } catch (error) {
        if (error === denied) return;
        throw error;
      }
    },

    assignQueuedTask(revision: string, id: string, reason: string): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      reason = boundedText(reason, "assignment reason", 300);
      return transaction(
        db,
        () => adoptQueuedAssignment(revision, id, reason, now()),
      );
    },

    claim(
      revision: string,
      leaseSeconds = 60,
      excludedTaskIds: ReadonlySet<string> = new Set(),
      protectedRechecks?: ReadonlyMap<string, string>,
    ): { task: AdaptiveTask; leaseToken: string } | null {
      revision = revisionKey(revision);
      if (
        !Number.isSafeInteger(leaseSeconds) || leaseSeconds < 1 ||
        leaseSeconds > 3600
      ) {
        throw new Error(
          "Sentinel adaptive lease duration must be 1–3600 seconds",
        );
      }
      return transaction(db, () => {
        if (activeRevision() !== revision) return null;
        const time = now();
        recover(revision, time);
        const checked = new Map<string, ControlClaimProof>();
        const next = nextClaimableTask(
          revision,
          excludedTaskIds,
          time,
          checked,
          protectedRechecks,
        );
        if (!next) return null;
        const leaseToken = randomUUID();
        db.prepare(`
          UPDATE adaptive_tasks
          SET status = 'running', attempts = attempts + 1, leaseToken = ?, leaseExpiresAt = ?
          WHERE id = ?
        `).run(leaseToken, time + leaseSeconds * 1000, next.id);
        event.run(
          revision,
          next.id,
          "claimed",
          Number(next.attempts) + 1,
          time,
          controlClaimNote(revision, String(next.id), time, checked),
        );
        return { task: decodeTask(lookup.get(next.id)!), leaseToken };
      });
    },

    peekNextClaimable(
      revision: string,
      excludedTaskIds: ReadonlySet<string> = new Set(),
      protectedRechecks?: ReadonlyMap<string, string>,
    ): AdaptiveTask | undefined {
      revision = revisionKey(revision);
      return transaction(db, () => {
        if (activeRevision() !== revision) return;
        const time = now();
        recover(revision, time);
        const next = nextClaimableTask(
          revision,
          excludedTaskIds,
          time,
          undefined,
          protectedRechecks,
        );
        return next ? decodeTask(next) : undefined;
      });
    },

    /** Complete receipt-only work using its verified relationship fact. */
    satisfyQueuedRelationshipFact(
      revision: string,
      id: string,
      fact: SentinelWorkerGraphFact,
      excludedTaskIds: ReadonlySet<string>,
      snapshot?: ReturnType<ReturnType<typeof loadSentinelGraph>["snapshot"]>,
      protectedRechecks?: ReadonlyMap<string, string>,
    ): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      return transaction(db, () => {
        const mapping = this.forEvidence(fact.evidenceRevision);
        if (
          activeRevision() !== revision || mapping?.revision !== revision ||
          mapping.goal.id !== fact.runId
        ) return false;
        const time = now();
        recover(revision, time);
        const row = nextClaimableTask(
          revision,
          excludedTaskIds,
          time,
          undefined,
          protectedRechecks,
        );
        if (!row || row.id !== id || row.attempts !== 0) return false;
        const task = decodeTask(row);
        const round = task.plannerRound;
        const source = lookup.get(fact.taskId);
        if (
          task.kind !== "trace" || task.depth !== 1 ||
          task.nodeId !== fact.targetId || round?.graphFactOnly !== true ||
          (round.graphRelationship
            ? !satisfiesSentinelGraphFactRequirement(
              round.graphRelationship,
              fact,
              time,
            )
            : round.graphFactId !== fact.id ||
              !task.prerequisites.includes(fact.taskId)) ||
          source?.revision !== revision || source.status !== "completed" ||
          source.nodeId !== task.nodeId ||
          task.evidenceIds.length || taskWorkerSources(task).length ||
          round.committedObservation || round.githubWorkflowCitation ||
          round.peerFindingCitations?.length ||
          round.priorAssignedTargetCitations?.length ||
          round.carriedAssignedTargetCitations?.length ||
          round.upstreamCheckId || round.upstreamCitations?.length
        ) return false;
        const snapshotPath = join(dirname(path), "sentinel.json");
        const constraints = readSentinelOperatingConstraints(
          snapshotPath,
          fact.runId,
        )
          ?.constraints;
        if (
          constraints && (!snapshot || !sentinelGraphFactScopeFilter(
            snapshot,
            (nodeId) =>
              sentinelOperatingConstraintsAllow(
                constraints,
                { kind: "review_evidence", nodeId },
                snapshot,
              ),
          )(fact))
        ) return false;
        if (round.graphRelationship?.requireCurrentPass) {
          const latest = snapshot && latestAssignedControlCheck(
            snapshot,
            fact.targetId,
            round.graphRelationship.to,
            time,
          );
          if (!latest || latest.relationship.from !== fact.relationship.from) {
            return false;
          }
        }
        const checkedAt = round.graphRelationship?.requireCurrentPass
          ? new Date(time).toISOString()
          : undefined;
        const observation = JSON.stringify({
          relationship: fact.relationship,
          graphFactId: fact.id,
        });
        const binding: AdaptiveFactSatisfaction = {
          sourceTaskId: fact.taskId,
          sourceObservationSha256: fact.resultSha256,
          graphFactId: fact.id,
          evidenceRevision: fact.evidenceRevision,
          ...(checkedAt && { checkedAt }),
        };
        if (
          !settleEvidenceTask({
            revision,
            taskId: id,
            observation,
            receipt: binding,
          })
        ) {
          return false;
        }
        event.run(
          revision,
          id,
          "fact_satisfied",
          0,
          time,
          checkedAt
            ? `Verified current passing control receipt ${fact.id} at ${checkedAt} in evidence revision ${fact.evidenceRevision}.`
            : `Verified the exact relationship receipt ${fact.id} in evidence revision ${fact.evidenceRevision}.`,
        );
        return true;
      });
    },

    /** Settle a receipt-only prerequisite after the case replay verifies the recheck. */
    satisfyQueuedFindingRecheck(
      revision: string,
      id: string,
      recheck: SentinelWorkerFindingRecheckRecord,
      excludedTaskIds: ReadonlySet<string>,
      checkedAt: string,
      protectedRechecks?: ReadonlyMap<string, string>,
    ): boolean {
      revision = revisionKey(revision);
      id = taskId(id);
      return transaction(db, () => {
        const mapping = this.forEvidence(recheck.evidenceRevision);
        if (
          activeRevision() !== revision || mapping?.revision !== revision ||
          mapping.goal.id !== recheck.runId || recheck.outcome !== "pass" ||
          !passingRecheckSettled(
            readDedicatedRecheckSettlements(
              db,
              recheck.runId,
              recheck.evidenceRevision,
            ),
            recheck,
          )
        ) return false;
        const time = now();
        recover(revision, time);
        const row = nextClaimableTask(
          revision,
          excludedTaskIds,
          time,
          undefined,
          protectedRechecks,
        );
        if (!row || row.id !== id || row.attempts !== 0) return false;
        const task = decodeTask(row);
        const round = task.plannerRound;
        const source = lookup.get(recheck.taskId);
        if (
          task.kind !== "trace" || task.depth !== 1 ||
          task.nodeId !== recheck.targetId ||
          !round || (round.passingRecheckId
            ? round.passingRecheckId !== recheck.id
            : round.passingRecheckForFindingId !== recheck.findingId) ||
          source?.revision !== revision || source.id === id ||
          task.evidenceIds.length || taskWorkerSources(task).length ||
          round.committedObservation || round.githubWorkflowCitation ||
          round.peerFindingCitations?.length ||
          round.priorAssignedTargetCitations?.length ||
          round.carriedAssignedTargetCitations?.length ||
          round.upstreamCheckId || round.upstreamCitations?.length
        ) {
          return false;
        }
        const digest = createHash("sha256").update(JSON.stringify(recheck))
          .digest("hex");
        const protectedRepositoryVerdict = recheck.nativeRepositoryVisibility &&
          {
            ...recheck.nativeRepositoryVisibility,
            verdictId: recheck.id,
          };
        if (
          protectedRepositoryVerdict &&
          (protectedRechecks?.get(id) !== digest ||
            !Number.isFinite(Date.parse(checkedAt)) ||
            Date.parse(checkedAt) < Date.parse(recheck.recordedAt) ||
            Date.parse(checkedAt) >= Date.parse(recheck.validUntil) ||
            !readProtectedReceipt(
              revision,
              task,
              protectedRepositoryVerdict,
              digest,
              recheck.caseId,
              recheck.runId,
              recheck.evidenceRevision,
              time,
            ))
        ) {
          return false;
        }
        const receipt: AdaptiveFactSatisfaction = {
          sourceTaskId: recheck.taskId,
          sourceObservationSha256: digest,
          ...(protectedRepositoryVerdict && { protectedRepositoryVerdict }),
          findingRecheckId: recheck.id,
          evidenceRevision: recheck.evidenceRevision,
          checkedAt,
        };
        if (
          !settleEvidenceTask({
            revision,
            taskId: id,
            observation: JSON.stringify({
              findingRecheckId: recheck.id,
              findingId: recheck.findingId,
              evidenceId: recheck.evidenceId,
              ...(!protectedRepositoryVerdict && { outcome: recheck.outcome }),
            }),
            receipt,
          })
        ) {
          return false;
        }
        event.run(
          revision,
          id,
          "fact_satisfied",
          0,
          time,
          protectedRepositoryVerdict
            ? `Verified exact protected recheck receipt ${recheck.id} in evidence revision ${recheck.evidenceRevision}.`
            : `Verified passing recheck ${recheck.id} for finding ${recheck.findingId} in evidence revision ${recheck.evidenceRevision}.`,
        );
        return true;
      });
    },

    /** Atomically reuse an equivalent, committed observation without a worker lease. */
    satisfyQueuedTaskFromFact(
      revision: string,
      request: AdaptiveFactSatisfaction & { readonly taskId: string },
      excludedTaskIds: ReadonlySet<string> = new Set(),
      protectedRechecks?: ReadonlyMap<string, string>,
    ): boolean {
      revision = revisionKey(revision);
      const id = taskId(request.taskId);
      const sourceTaskId = taskId(request.sourceTaskId);
      const digest = request.sourceObservationSha256;
      if (typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)) {
        return false;
      }
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const time = now();
        recover(revision, time);
        const target = nextClaimableTask(
          revision,
          excludedTaskIds,
          time,
          undefined,
          protectedRechecks,
        );
        const source = lookup.get(sourceTaskId);
        if (
          target?.id !== id || target.attempts !== 0 ||
          typeof target.nodeId !== "string" ||
          source?.revision !== revision || source.status !== "completed" ||
          source.nodeId !== target.nodeId ||
          !(
            target.kind === "trace" && source.kind === "review_evidence" ||
            source.kind === "trace" && target.kind === "review_evidence"
          ) ||
          (target.depth ?? 1) !== 1 || (source.depth ?? 1) !== 1 ||
          typeof source.observation !== "string" ||
          createHash("sha256").update(source.observation).digest("hex") !==
            digest
        ) return false;
        const assignment = decodeTask(target);
        if (!canReuseCommittedTrace(assignment, sourceTaskId)) return false;
        const saved = JSON.parse(source.observation);
        const trace = saved?.trace;
        if (
          !Array.isArray(trace?.nodes) || !Array.isArray(trace.edges) ||
          trace.nodes[0]?.id !== target.nodeId ||
          trace.nodes[0]?.kind !== "evidence" ||
          trace.nodes[0]?.distance !== 0 ||
          !Array.isArray(saved.relatedNodeIds) ||
          !saved.relatedNodeIds.includes(target.nodeId) ||
          assignment.evidenceIds.some((id) =>
            !saved.relatedNodeIds.includes(id) ||
            !trace.nodes.some((node: { id?: unknown; kind?: unknown } | null) =>
              node?.id === id && node.kind === "evidence"
            )
          ) ||
          !Number.isSafeInteger(trace.nodeCount) ||
          trace.nodeCount < trace.nodes.length ||
          !Number.isSafeInteger(trace.edgeCount) ||
          trace.edgeCount < trace.edges.length ||
          typeof trace.truncated !== "boolean"
        ) return false;
        const evidenceRevision = recordedEvidenceNumber(revision);
        if (
          !settleEvidenceTask({
            revision,
            taskId: id,
            observation: source.observation,
            receipt: {
              sourceTaskId,
              sourceObservationSha256: digest,
              ...(Number.isSafeInteger(evidenceRevision) &&
                evidenceRevision > 0 &&
                { evidenceRevision }),
            },
          })
        ) return false;
        event.run(
          revision,
          id,
          "fact_satisfied",
          0,
          time,
          `The exact evidence node and depth-one trace match the committed observation from task ${sourceTaskId} in this revision.`,
        );
        return true;
      });
    },

    interrupt(request: LeaseRequest, evidenceChanged: boolean): boolean {
      const id = taskId(request.taskId);
      return transaction(db, () => {
        const row = lookup.get(id);
        if (
          !row || row.status !== "running" ||
          row.leaseToken !== request.leaseToken ||
          row.revision !== activeRevision()
        ) return false;
        updateStatus.run("queued", id);
        event.run(
          row.revision,
          id,
          "interrupted",
          row.attempts,
          now(),
          evidenceChanged
            ? "Evidence changed before the worker could save its result."
            : "The case was paused or stopped before the result was saved.",
        );
        return true;
      });
    },

    complete(
      request: LeaseRequest & {
        readonly observation: unknown;
        readonly note?: string;
      },
    ): AdaptiveTask {
      const observation = observationJson(request.observation);
      const note = optionalText(request.note, "completion note", 2000);
      return transaction(db, () => {
        const time = now();
        const row = assertLease(request, time);
        const stored = db.prepare(
          "SELECT COALESCE(SUM(length(CAST(observation AS BLOB))), 0) AS bytes FROM adaptive_tasks WHERE revision = ?",
        ).get(row.revision);
        if (
          Number(stored?.bytes) + observation.bytes >
            MAX_REVISION_OBSERVATION_BYTES
        ) {
          throw new Error(
            "Sentinel adaptive revision observation budget exhausted",
          );
        }
        updateStatus.run("completed", row.id);
        db.prepare("UPDATE adaptive_tasks SET observation = ? WHERE id = ?")
          .run(observation.encoded, row.id);
        event.run(
          row.revision,
          row.id,
          "completed",
          row.attempts,
          time,
          note ?? null,
        );
        return decodeTask(lookup.get(row.id)!);
      });
    },

    fail(
      request: LeaseRequest & {
        readonly note: string;
        readonly retry?: boolean;
      },
    ): AdaptiveTask {
      const note = boundedText(request.note, "failure note", 2000);
      return transaction(db, () => {
        const time = now();
        const row = assertLease(request, time);
        const status =
          request.retry && Number(row.attempts) < MAX_ADAPTIVE_TASK_ATTEMPTS
            ? "queued"
            : "failed";
        updateStatus.run(status, row.id);
        event.run(
          row.revision,
          row.id,
          status === "queued" ? "retry_queued" : "failed",
          row.attempts,
          time,
          note,
        );
        return decodeTask(lookup.get(row.id)!);
      });
    },

    readQueuedCancellation(requestId: string) {
      const row = db.prepare(`
        SELECT note FROM adaptive_events WHERE event = 'operator_task_cancellation'
          AND json_extract(CASE WHEN json_valid(note) THEN note END, '$.requestId') = ?
        LIMIT 1
      `).get(requestId);
      return typeof row?.note === "string"
        ? JSON.parse(row.note) as SentinelQueuedCancellationReceipt
        : undefined;
    },

    cancelQueued(
      revision: string,
      target: string,
      cancellation?: SentinelQueuedCancellation,
    ): boolean {
      revision = revisionKey(revision);
      const id = taskId(target);
      return transaction(db, () => {
        if (
          activeRevision() !== revision ||
          (cancellation && this.readQueuedCancellation(cancellation.requestId))
        ) return false;
        const row = lookup.get(id);
        if (row?.revision !== revision || row.status !== "queued") return false;
        const affected = db.prepare(`
          WITH RECURSIVE downstream(id) AS (
            SELECT ?
            UNION
            SELECT dependency.taskId FROM adaptive_dependencies AS dependency
            JOIN downstream ON downstream.id = dependency.dependencyId
          )
          SELECT task.id, task.attempts, task.dependencyRecommendation FROM adaptive_tasks AS task
          JOIN downstream ON downstream.id = task.id
          WHERE task.revision = ? AND task.status = 'queued'
          ORDER BY task.rowid
        `).all(id, revision);
        const time = now();
        for (const task of affected) {
          if (task.dependencyRecommendation) {
            dismissDependencyGroup(
              revision,
              String(task.id),
              "An investigation in the proposal was cancelled.",
            );
          }
          updateStatus.run("superseded", task.id);
          event.run(
            revision,
            task.id,
            "cancelled",
            task.attempts,
            time,
            task.id === id
              ? cancellation?.reason ?? "Operator cancelled this investigation."
              : "A prerequisite was cancelled.",
          );
        }
        if (cancellation) {
          const receipt: SentinelQueuedCancellationReceipt = {
            ...cancellation,
            adaptiveRevision: revision,
            affectedTaskIds: affected.map(({ id }) => String(id)),
            at: new Date(time).toISOString(),
          };
          event.run(
            revision,
            id,
            "operator_task_cancellation",
            row.attempts,
            time,
            JSON.stringify(receipt),
          );
        }
        return true;
      });
    },

    refreshPlannerPriorities(revision: string, ids: readonly string[]) {
      revision = revisionKey(revision);
      const ordered = [...new Set(ids.map(taskId))];
      return transaction(db, () => {
        if (activeRevision() !== revision) return 0;
        return setPlannerPriorities(revision, ordered);
      });
    },

    futureWorkflowPrerequisites(revision: string) {
      if (activeRevision() !== revision) return [];
      return [...readTaskMap(revision).values()].flatMap((task) =>
        futureWorkflowProofs(revision, task).map((observation) => ({
          task,
          observation,
        }))
      );
    },

    settleFutureWorkflowPrerequisite(
      revision: string,
      id: string,
      observation: AdaptiveWorkflowObservation,
    ): boolean {
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const row = lookup.get(id);
        const task = row && decodeTask(row);
        const selector = task?.plannerRound?.futureWorkflowOutcome;
        if (!task || task.revision !== revision || !selector) return false;
        const proof = futureWorkflowProofs(revision, task).find(({ id }) =>
          id === observation.id
        );
        if (!proof || !isDeepStrictEqual(proof, observation)) return false;
        if (
          !settleEvidenceTask({
            revision,
            taskId: id,
            observation: JSON.stringify({
              relatedNodeIds: [proof.targetId],
              workflowObservationId: proof.id,
              outcome: selector.outcome,
            }),
            receipt: {
              sourceTaskId: proof.taskId,
              sourceObservationSha256: proof.receipt.resultSha256,
              workflowObservationId: proof.id,
              evidenceRevision: proof.evidenceRevision,
            },
          })
        ) return false;
        event.run(
          revision,
          id,
          "fact_satisfied",
          0,
          now(),
          `Verified future workflow outcome "${selector.outcome}" from committed receipt ${proof.id} in evidence revision ${proof.evidenceRevision}.`,
        );
        return true;
      });
    },

    applyModelPlan(
      revision: string,
      expectedHintId: number | null,
      requests: readonly AdaptiveTaskRequest[],
      queue: PlannerQueueChanges,
    ): number | null {
      revision = revisionKey(revision);
      if (requests.length > 8) {
        throw new Error("Too many Sentinel model assignments");
      }
      const tasks = requests.map((request) => normalizeTask(revision, request));
      const priorities = queue.priorities &&
        [...new Set(queue.priorities.map(taskId))];
      const retirements = queue.retirements &&
        new Map(queue.retirements.map(({ id, reason }) => [
          taskId(id),
          boundedText(reason, "retirement reason", 300),
        ]));
      return transaction(db, () => {
        if (
          activeRevision() !== revision || latestHintId() !== expectedHintId
        ) return null;
        const existing = readTaskMap(revision);
        const additions = new Map<string, typeof tasks[number]>();
        for (const task of tasks) {
          if (!existing.has(task.id) && !additions.has(task.id)) {
            additions.set(task.id, task);
          }
        }
        if (existing.size + additions.size > MAX_ADAPTIVE_TASKS) return null;
        const prerequisites = new Set(
          [...additions.values()].flatMap((task) => task.prerequisites),
        );
        const required = tasks.filter(({ id }) =>
          existing.has(id) && prerequisites.has(id)
        );
        if (!citationUpdates(existing, required, true)) return null;
        const gates = new Map<string, AdaptiveWorkflowObservation>();
        const evidenceRevision = recordedEvidenceNumber(revision);
        for (const task of additions.values()) {
          const round = task.plannerRound;
          if (!round?.requiredWorkflowOutcome) continue;
          const binding = round.committedObservation;
          const source = binding && existing.get(binding.sourceTaskId);
          const proof = binding &&
            observationJournal.readById(revision, binding.observationId);
          if (
            !proof || source?.nodeId !== task.nodeId ||
            proof.evidenceRevision !== evidenceRevision ||
            !workflowObservationMatchesOutcome(
              proof,
              round.requiredWorkflowOutcome,
            )
          ) return null;
          gates.set(task.id, proof);
        }
        const time = now();
        for (const task of additions.values()) {
          const proof = gates.get(task.id);
          const inserted = enqueue(
            revision,
            task,
            time,
            undefined,
            proof !== undefined,
          );
          if (!proof) continue;
          if (
            !inserted || !settleEvidenceTask({
              revision,
              taskId: task.id,
              observation: JSON.stringify({
                relatedNodeIds: [proof.targetId],
                workflowObservationId: proof.id,
                outcome: task.plannerRound!.requiredWorkflowOutcome,
              }),
              receipt: {
                sourceTaskId: proof.taskId,
                sourceObservationSha256: proof.receipt.resultSha256,
                workflowObservationId: proof.id,
                evidenceRevision: proof.evidenceRevision,
              } satisfies AdaptiveFactSatisfaction,
            })
          ) {
            throw new Error(
              "Unable to settle the exact Sentinel workflow prerequisite",
            );
          }
          event.run(
            revision,
            task.id,
            "fact_satisfied",
            0,
            time,
            `Verified workflow outcome "${
              task.plannerRound!.requiredWorkflowOutcome
            }" from committed receipt ${proof.id} in evidence revision ${proof.evidenceRevision}.`,
          );
        }
        const citations = citationUpdates(
          readTaskMap(revision),
          tasks,
          false,
        );
        writeCitationUpdates(revision, citations ?? [], time);
        if (priorities) setPlannerPriorities(revision, priorities);
        if (retirements) setRetirementRecommendations(revision, retirements);
        if (additions.size) {
          insertNote(
            revision,
            null,
            `Planner added ${additions.size} validated investigation task(s).`,
            [],
            time,
          );
        }
        return additions.size + (citations?.length ?? 0);
      });
    },

    recommendDependencyChanges(
      revision: string,
      requests: readonly DependencyChange[],
      additions: readonly AdaptiveTaskRequest[] = [],
      queueChanges: PlannerQueueChanges = {},
      expectedHintId?: number | null,
      planningIdentity?: string,
      citations: readonly AdaptiveTaskRequest[] = [],
    ) {
      revision = revisionKey(revision);
      if (planningIdentity !== undefined) {
        planningIdentity = revisionKey(planningIdentity);
      }
      if (
        !requests.length || requests.length > 4 ||
        additions.length + citations.length > 8
      ) return false;
      const changes = new Map(requests.map((change) => {
        const id = taskId(change.id);
        return [id, {
          id,
          prerequisites: uniqueValues(
            change.prerequisites,
            "prerequisite",
            4,
            taskId,
          ),
          reason: boundedText(
            change.reason,
            "dependency rationale",
            MAX_DEPENDENCY_REASON_CHARS,
          ),
        }];
      }));
      if (changes.size !== requests.length) return false;
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        if (expectedHintId !== undefined && latestHintId() !== expectedHintId) {
          return false;
        }
        const tasks = readTaskMap(revision);
        const citationRequests = citations.map((request) =>
          normalizeTask(revision, request)
        );
        const updates = citationUpdates(tasks, citationRequests, true);
        if (!updates) return false;
        for (const task of updates) tasks.set(task.id, task);
        const proposedTasks = includeProposedTasks(tasks, revision, additions);
        if (!proposedTasks || !canChangeDependencies(tasks, changes)) {
          return false;
        }
        const targets = optionalQueueChangeTargets(
          tasks,
          changes,
          queueChanges,
        );
        const affected = affectedDependencyContext(
          tasks,
          changes,
          proposedTasks,
        );
        if (
          !targets || !affected ||
          [...affected.keys()].some((id) => targets.has(id))
        ) {
          return false;
        }
        const id = randomUUID();
        const entries = [
          ...[...changes.values()].map((change) => ({
            taskId: change.id,
            proposal: {
              id,
              prerequisites: change.prerequisites,
              reason: change.reason,
              size: changes.size,
              planningIdentity,
              queueChanges,
              ...(citationRequests.length && { citations: citationRequests }),
              ...(proposedTasks.length && { additions: proposedTasks }),
            },
            eventName: "dependency_change_recommended",
          })),
          ...[...affected].map(([taskId, prerequisites]) => ({
            taskId,
            proposal: {
              id,
              reason:
                "Retain these prerequisites and wait for the revised upstream work.",
              prerequisites,
              queueOnly: true,
              affectedOnly: true,
              planningIdentity,
            },
            eventName: "queue_change_recommended",
          })),
          ...[...targets].map(([taskId, reason]) => ({
            taskId,
            proposal: {
              id,
              reason,
              prerequisites: [],
              queueOnly: true,
              planningIdentity,
            },
            eventName: "queue_change_recommended",
          })),
        ];
        // A staged change must fit the operator's exact approval projection.
        const approval = JSON.stringify({
          run: {
            kind: "sentinel",
            id: locateSentinelCase(join(dirname(path), "sentinel.json"))
              ?.caseId ?? "main",
            revision: Number.MAX_SAFE_INTEGER,
          },
          action: "dismiss_task_dependencies",
          taskId: entries[0].taskId,
          proposalId: id,
          changes: entries.map(({ taskId, proposal }) => ({
            taskId,
            proposal,
          })),
        });
        if (approval.length > MAX_SENTINEL_DEPENDENCY_CONFIRMATION_CHARS) {
          return false;
        }
        const update = db.prepare(
          "UPDATE adaptive_tasks SET dependencyRecommendation = ? WHERE id = ?",
        );
        for (const { taskId, proposal, eventName } of entries) {
          update.run(JSON.stringify(proposal), taskId);
          event.run(
            revision,
            taskId,
            eventName,
            tasks.get(taskId)!.attempts,
            now(),
            proposal.reason,
          );
        }
        return true;
      });
    },

    supersedeStaleDependencyChanges(
      revision: string,
      planningIdentity: string,
      hasDecisions: boolean,
    ) {
      revision = revisionKey(revision);
      planningIdentity = revisionKey(planningIdentity);
      return transaction(db, () => {
        if (activeRevision() !== revision) return;
        const stale = db.prepare(`
          SELECT id, attempts FROM adaptive_tasks
          WHERE revision = ? AND status = 'queued' AND dependencyRecommendation IS NOT NULL
          AND COALESCE(
            json_extract(dependencyRecommendation, '$.planningIdentity') != ?
            AND json_extract(dependencyRecommendation, '$.planningIdentity') NOT GLOB ?
            AND json_extract(dependencyRecommendation, '$.planningIdentity') NOT GLOB ?,
            ?)
        `).all(
          revision,
          planningIdentity,
          `${planningIdentity}:heartbeat:*`,
          `${planningIdentity}:route:*`,
          Number(hasDecisions),
        );
        const clear = db.prepare(
          "UPDATE adaptive_tasks SET dependencyRecommendation = NULL WHERE id = ?",
        );
        for (const task of stale) {
          clear.run(task.id);
          event.run(
            revision,
            task.id,
            "plan_proposal_superseded",
            task.attempts,
            now(),
            "A new planning input superseded the pending plan proposal.",
          );
        }
      });
    },

    resolveDependencyChange(
      revision: string,
      targetId: string,
      proposalId: string,
      apply: boolean,
    ) {
      revision = revisionKey(revision);
      const target = taskId(targetId);
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const tasks = readTaskMap(revision);
        if (tasks.get(target)?.dependencyRecommendation?.id !== proposalId) {
          return false;
        }
        const proposal = [...tasks.values()].map((task) =>
          task.dependencyRecommendation
        )
          .find((item) => item?.id === proposalId && !item.queueOnly);
        if (!proposal) return false;
        const changes = new Map([...tasks.values()].flatMap((task) => {
          const item = task.dependencyRecommendation;
          return item?.id === proposalId && !item.queueOnly
            ? [
              [task.id, {
                id: task.id,
                prerequisites: item.prerequisites,
                reason: item.reason,
              }] as const,
            ]
            : [];
        }));
        if (!apply) {
          dismissDependencyGroup(
            revision,
            target,
            "Operator kept the current prerequisites.",
          );
          return true;
        }
        const citations = citationUpdates(
          tasks,
          (proposal.citations ?? []).map((request) =>
            normalizeTask(revision, request)
          ),
          true,
        );
        if (!citations) return false;
        for (const task of citations) tasks.set(task.id, task);
        const additions = includeProposedTasks(
          tasks,
          revision,
          proposal.additions ?? [],
        );
        if (
          !additions || changes.size !== (proposal.size ?? 1) ||
          !canChangeDependencies(tasks, changes, proposalId)
        ) return false;
        const affected = affectedDependencyContext(
          tasks,
          changes,
          additions,
          proposalId,
        );
        const approvedAffected = new Map([...tasks.values()].flatMap((task) => {
          const item = task.dependencyRecommendation;
          return item?.id === proposalId && item.affectedOnly
            ? [[task.id, item.prerequisites] as const]
            : [];
        }));
        if (!affected || !isDeepStrictEqual(affected, approvedAffected)) {
          return false;
        }
        const queueChanges = proposal.queueChanges ?? {};
        const targets = optionalQueueChangeTargets(
          tasks,
          changes,
          queueChanges,
          proposalId,
        );
        if (!targets) return false;
        const evidenceRevision = recordedEvidenceNumber(revision);
        const mapping = Number.isSafeInteger(evidenceRevision)
          ? this.forEvidence(evidenceRevision)
          : undefined;
        const dependencyApproval = mapping?.revision === revision
          ? {
            _classification: "INTERNAL",
            proposalId,
            planningIdentity: proposal.planningIdentity ?? null,
            runId: mapping.goal.id,
            evidenceRevision,
            adaptiveRevision: revision,
            changes: [...changes.values()].map(({ id, prerequisites }) => ({
              taskId: id,
              before: tasks.get(id)!.prerequisites,
              after: prerequisites,
            })),
            affected: [...affected].map(([taskId, prerequisites]) => ({
              taskId,
              prerequisites,
            })),
          } satisfies AdaptiveDependencyApprovalReceipt
          : undefined;
        const notes = new Map([...changes.values()].map(({ id, reason }) => [
          id,
          dependencyApproval
            ? JSON.stringify({ note: reason, dependencyApproval })
            : reason,
        ]));
        if (
          [...notes.values()].some((note) =>
            note.length > MAX_SENTINEL_DEPENDENCY_CONFIRMATION_CHARS
          )
        ) {
          return false;
        }
        writeCitationUpdates(revision, citations, now());
        for (const task of additions) {
          if (!enqueue(revision, task, now())) {
            throw new Error("A planned prerequisite is no longer eligible.");
          }
        }
        const remove = db.prepare(
          "DELETE FROM adaptive_dependencies WHERE taskId = ?",
        );
        const insert = db.prepare(
          "INSERT INTO adaptive_dependencies VALUES (?, ?)",
        );
        const update = db.prepare(
          "UPDATE adaptive_tasks SET prerequisites = ?, dependencyRecommendation = NULL WHERE id = ?",
        );
        for (const change of changes.values()) {
          remove.run(change.id);
          for (const prerequisite of change.prerequisites) {
            insert.run(change.id, prerequisite);
          }
          update.run(JSON.stringify(change.prerequisites), change.id);
          event.run(
            revision,
            change.id,
            "dependency_change_applied",
            tasks.get(change.id)!.attempts,
            now(),
            notes.get(change.id)!,
          );
        }
        const release = db.prepare(
          "UPDATE adaptive_tasks SET dependencyRecommendation = NULL WHERE id = ?",
        );
        for (const id of [...targets.keys(), ...affected.keys()]) {
          release.run(id);
        }
        if (queueChanges.priorities) {
          setPlannerPriorities(revision, [...new Set(queueChanges.priorities)]);
        }
        if (queueChanges.retirements) {
          setRetirementRecommendations(
            revision,
            new Map(
              queueChanges.retirements.map(({ id, reason }) => [id, reason]),
            ),
          );
        }
        return true;
      });
    },

    refreshRetirementRecommendations(
      revision: string,
      recommendations: readonly { id: string; reason: string }[],
    ) {
      revision = revisionKey(revision);
      const proposed = new Map(recommendations.map(({ id, reason }) => [
        taskId(id),
        boundedText(reason, "retirement reason", 300),
      ]));
      return transaction(db, () => {
        if (activeRevision() !== revision) return;
        return setRetirementRecommendations(revision, proposed);
      });
    },

    prioritize(revision: string, target: string, requested = true): boolean {
      revision = revisionKey(revision);
      const id = taskId(target);
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const row = lookup.get(id);
        if (row?.revision !== revision || row.status !== "queued") return false;
        if (
          !requested &&
          !db.prepare(`SELECT ${priorityOrder} AS priority
            FROM adaptive_tasks AS task WHERE task.id = ?`).get(id)?.priority
        ) return false;
        if (requested && row.retirementReason) {
          db.prepare(
            "UPDATE adaptive_tasks SET retirementReason = NULL WHERE id = ?",
          ).run(id);
          event.run(
            revision,
            id,
            "retirement_dismissed",
            row.attempts,
            now(),
            "Operator dismissed the retirement recommendation.",
          );
        }
        if (requested && row.dependencyRecommendation) {
          dismissDependencyGroup(
            revision,
            id,
            "Operator prioritized the investigation with its current prerequisites.",
          );
        }
        event.run(
          revision,
          id,
          requested ? "prioritized" : "priority_withdrawn",
          row.attempts,
          now(),
          requested
            ? "Operator requested this investigation next."
            : "Operator withdrew the priority request.",
        );
        return true;
      });
    },

    readGraphRetryReceipt(
      scope: AdaptiveGraphRetryScope,
    ): AdaptiveGraphRetryReceipt | undefined {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_graph_retry_requests'",
        ).get()
      ) return;
      const row = db.prepare(
        "SELECT receipt FROM adaptive_graph_retry_requests WHERE requestId = ?",
      ).get(scope.requestId);
      if (!row) return;
      const saved = JSON.parse(
        String(row.receipt),
      ) as AdaptiveGraphRetryReceipt;
      if (
        saved.requestId !== scope.requestId || saved.runId !== scope.runId ||
        saved.evidenceRevision !== scope.evidenceRevision ||
        saved.adaptiveRevision !== scope.adaptiveRevision ||
        !isDeepStrictEqual(saved.taskIds, scope.taskIds)
      ) throw new Error("Conflicting Sentinel graph retry request");
      return saved;
    },

    retryFailedGraphBatch(
      scope: AdaptiveGraphRetryScope,
      review: Pick<
        AdaptiveGraphRetryReceipt,
        "tasks" | "constraintsVersion" | "paused"
      >,
    ): AdaptiveGraphRetryReceipt | undefined {
      return transaction(db, () => {
        const prior = this.readGraphRetryReceipt(scope);
        if (prior) return prior;
        const revision = scope.adaptiveRevision;
        if (
          activeRevision() !== revision ||
          this.forEvidence(scope.evidenceRevision)?.goal.id !== scope.runId ||
          !isDeepStrictEqual(
            selectAdaptiveGraphRetries(this.list(revision), scope.taskIds),
            review.tasks,
          )
        ) return;
        const time = now();
        for (const { id, attempts } of review.tasks) {
          updateStatus.run("queued", id);
          event.run(
            revision,
            id,
            "retry_queued",
            attempts,
            time,
            "Operator approved a graph investigation batch retry.",
          );
        }
        const receipt = {
          ...scope,
          ...review,
          recordedAt: new Date(time).toISOString(),
        };
        db.exec(`CREATE TABLE IF NOT EXISTS adaptive_graph_retry_requests (
          requestId TEXT PRIMARY KEY, receipt TEXT NOT NULL
        ) STRICT`);
        db.prepare("INSERT INTO adaptive_graph_retry_requests VALUES (?, ?)")
          .run(scope.requestId, JSON.stringify(receipt));
        return receipt;
      });
    },

    retryFailed(revision: string, target: string): boolean {
      revision = revisionKey(revision);
      const id = taskId(target);
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const row = lookup.get(id);
        if (
          row?.revision !== revision || row.status !== "failed" ||
          Number(row.attempts) >= MAX_ADAPTIVE_TASK_ATTEMPTS
        ) return false;
        updateStatus.run("queued", id);
        event.run(
          revision,
          id,
          "retry_queued",
          row.attempts,
          now(),
          "Operator requested a retry.",
        );
        return true;
      });
    },

    workerLimit(): number | undefined {
      const row = db.prepare(
        "SELECT workerLimit FROM adaptive_worker_settings WHERE singleton = 1",
      ).get();
      return row ? Number(row.workerLimit) : undefined;
    },

    setWorkerLimit(limit: number | null, expected?: number | null): boolean {
      if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) {
        throw new Error("Invalid Sentinel worker limit");
      }
      return transaction(db, () => {
        if (
          expected !== undefined && (this.workerLimit() ?? null) !== expected
        ) return false;
        if (limit === null) {
          db.prepare("DELETE FROM adaptive_worker_settings WHERE singleton = 1")
            .run();
        } else {
          db.prepare(`INSERT INTO adaptive_worker_settings VALUES (1, ?)
            ON CONFLICT(singleton) DO UPDATE SET workerLimit = excluded.workerLimit`)
            .run(limit);
        }
        return true;
      });
    },

    addCaseHint(text: string, evidenceRevision: number) {
      const hint = boundedText(text, "case hint", 1000);
      return transaction(
        db,
        () => appendCaseHint(hint, evidenceRevision, now()),
      );
    },

    readOperatorCaseHint,

    /** The trusted gateway holds the assessment revision lock around this write. */
    addOperatorCaseHint(
      text: string,
      revision: number,
      requestId: string,
      operatorScope: string,
      runId: string,
      assetIds?: readonly string[],
      trafficReference?: SentinelHintTrafficSelection,
    ) {
      const anchors = normalizeSentinelHintAssets(assetIds);
      if (
        (assetIds !== undefined && !anchors) ||
        (trafficReference !== undefined &&
          (anchors?.length !== 1 ||
            !isSentinelHintTrafficSelection(trafficReference)))
      ) return;
      const hint = boundedText(text, "case hint", 1000);
      operatorScope = boundedText(operatorScope, "operator scope", 256);
      runId = boundedText(runId, "case hint run ID", 256);
      if (
        !Number.isSafeInteger(revision) || revision < 1 ||
        typeof requestId !== "string" ||
        !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)
      ) return undefined;
      return transaction(db, () => {
        const existing = readOperatorCaseHint(
          hint,
          revision,
          requestId,
          operatorScope,
          runId,
          anchors,
          trafficReference,
        );
        if (existing !== undefined) return existing ?? undefined;
        const time = now();
        const { lastInsertRowid } = appendCaseHint(
          hint,
          revision,
          time,
          anchors,
          trafficReference,
        );
        db.prepare(
          "INSERT INTO adaptive_operator_case_hint_requests VALUES (?, ?, ?, ?)",
        ).run(
          requestId,
          operatorScope,
          runId,
          lastInsertRowid,
        );
        return {
          id: Number(lastInsertRowid),
          revision,
          at: new Date(time).toISOString(),
          text: hint,
          ...(anchors && { assetIds: anchors }),
          ...(trafficReference && { trafficReference }),
        };
      });
    },

    readOperatorHintBatch,

    /** Append the complete ordered group with one scoped decision in the journal. */
    recordOperatorHintBatch(batch: AdaptiveOperatorHintBatch) {
      if (
        !operatorAssignmentRequestId(batch.requestId) ||
        !batch.hints.length || batch.hints.length > 8 ||
        !Number.isSafeInteger(batch.revision) || batch.revision < 1 ||
        batch.hints.some((
          { note, assetIds, trafficReference, analystObservation },
        ) =>
          typeof note !== "string" || !note.trim() || note.length > 1000 ||
          note.includes("\0") || redactCredentialText(note) !== note ||
          (assetIds !== undefined &&
            !isDeepStrictEqual(
              assetIds,
              normalizeSentinelHintAssets(assetIds),
            )) ||
          (trafficReference !== undefined &&
            (assetIds?.length !== 1 ||
              !isSentinelHintTrafficSelection(trafficReference))) ||
          (analystObservation !== undefined && (assetIds?.length !== 1 ||
            trafficReference !== undefined || !isDeepStrictEqual(
              analystObservation,
              readAnalystObservation(analystObservation),
            )))
        )
      ) return;
      return transaction(db, () => {
        const prior = readOperatorHintBatch(batch);
        if (prior !== undefined) return prior ?? undefined;
        db.exec(
          `CREATE TABLE IF NOT EXISTS adaptive_operator_case_hint_batches (
          requestId TEXT PRIMARY KEY, digest TEXT NOT NULL, hintIds TEXT NOT NULL
        ) STRICT`,
        );
        if (
          Number(
            db.prepare(
              "SELECT COUNT(*) AS count FROM adaptive_operator_case_hint_batches",
            ).get()?.count,
          ) >= 4096
        ) {
          return;
        }
        const at = now();
        const { requestId, runId, revision } = batch;
        const hintIds = batch.hints.map(
          ({ note, assetIds, trafficReference, analystObservation }, index) => {
            const { lastInsertRowid } = appendCaseHint(
              note,
              revision,
              at,
              assetIds,
              trafficReference,
              analystObservation,
            );
            db.prepare(
              "INSERT INTO adaptive_operator_case_hint_requests VALUES (?, ?, ?, ?)",
            )
              .run(`${requestId}:${index}`, "owner", runId, lastInsertRowid);
            return Number(lastInsertRowid);
          },
        );
        db.prepare(
          "INSERT INTO adaptive_operator_case_hint_batches VALUES (?, ?, ?)",
        )
          .run(
            requestId,
            operatorHintBatchDigest(batch),
            JSON.stringify(hintIds),
          );
        return { requestId, runId, revision, hintIds };
      });
    },

    caseHintsById(ids: readonly number[], runId?: string) {
      if (!ids.length) return [];
      return db.prepare(`
        SELECT id, evidenceRevision, at, text, assetIds, trafficReference, analystObservation FROM adaptive_case_hints
        WHERE id IN (SELECT value FROM json_each(?))
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM adaptive_operator_case_hint_requests AS request
            WHERE request.hintId = adaptive_case_hints.id AND request.runId = ?
          ))
        ORDER BY id
      `).all(JSON.stringify(ids), runId ?? null, runId ?? null).map((row) => ({
        id: Number(row.id),
        revision: Number(row.evidenceRevision) || null,
        at: new Date(Number(row.at)).toISOString(),
        text: String(row.text),
        ...hintAssets(row),
        ...hintTraffic(row),
        ...hintObservation(row),
      }));
    },

    caseHints(
      limit: number,
      before?: number,
      revision?: number,
      caseWideOnly = false,
      anchorRunId?: string,
      trafficAssetId?: string,
    ) {
      return db.prepare(`
        SELECT hint.* FROM adaptive_case_hints AS hint
        WHERE (? IS NULL OR hint.id < ?) AND (? IS NULL OR hint.evidenceRevision <= ?)
          AND (? = 0 OR hint.assetIds IS NULL)
          AND (? IS NULL OR (hint.evidenceRevision = ? AND hint.trafficReference IS NOT NULL AND
            json_extract(hint.assetIds, '$[0]') = ? AND
            json_array_length(hint.assetIds) = 1))
          AND (? IS NULL OR hint.assetIds IS NULL OR EXISTS (
            SELECT 1 FROM adaptive_operator_case_hint_requests AS request
            WHERE request.hintId = hint.id AND request.runId = ?
          ))
        ORDER BY hint.id DESC LIMIT ?
      `).all(
        before ?? null,
        before ?? null,
        revision ?? null,
        revision ?? null,
        Number(caseWideOnly),
        trafficAssetId ?? null,
        revision ?? null,
        trafficAssetId ?? null,
        anchorRunId ?? null,
        anchorRunId ?? null,
        limit,
      )
        .map((row) => ({
          id: Number(row.id),
          revision: Number(row.evidenceRevision) || null,
          at: new Date(Number(row.at)).toISOString(),
          text: String(row.text),
          ...hintAssets(row),
          ...hintTraffic(row),
          ...hintObservation(row),
        }));
    },

    outputLanguage(): SentinelOutputLanguage | undefined {
      const row = db.prepare(
        "SELECT language FROM adaptive_model_language WHERE singleton = 1",
      ).get();
      return sentinelOutputLanguages.find((language) =>
        language === row?.language
      );
    },

    setOutputLanguage(language: SentinelOutputLanguage | null): void {
      if (language === null) {
        db.prepare("DELETE FROM adaptive_model_language WHERE singleton = 1")
          .run();
        return;
      }
      db.prepare(`INSERT INTO adaptive_model_language VALUES (1, ?)
        ON CONFLICT(singleton) DO UPDATE SET language = excluded.language`).run(
        language,
      );
    },

    recordModelUsage(
      revision: number | "interactive",
      inputTokens: number,
      outputTokens: number,
    ) {
      if (
        (revision !== "interactive" &&
          (!Number.isSafeInteger(revision) || revision < 1)) ||
        ![inputTokens, outputTokens].every((count) =>
          Number.isSafeInteger(count) && count >= 0
        )
      ) {
        return;
      }
      db.prepare(`
        INSERT INTO adaptive_model_usage VALUES (?, 1, ?, ?)
        ON CONFLICT(evidenceRevision) DO UPDATE SET calls = calls + 1,
          inputTokens = inputTokens + excluded.inputTokens,
          outputTokens = outputTokens + excluded.outputTokens
      `).run(
        revision === "interactive" ? 0 : revision,
        inputTokens,
        outputTokens,
      );
    },

    modelUsage(scope?: number | "interactive") {
      const revision = scope === "interactive" ? 0 : scope ?? null;
      const row = db.prepare(`
        SELECT SUM(calls) AS calls, SUM(inputTokens) AS inputTokens,
          SUM(outputTokens) AS outputTokens FROM adaptive_model_usage
        WHERE (? IS NULL AND evidenceRevision > 0) OR evidenceRevision = ?
      `).get(revision, revision);
      return row?.calls == null ? undefined : {
        calls: Number(row.calls),
        inputTokens: Number(row.inputTokens),
        outputTokens: Number(row.outputTokens),
      };
    },

    readSavedGitHubWorkflowReceipt(
      revision: string,
      sourceTaskId: string,
      targetId: string,
      evidenceRevision: number,
      resultSha256: string,
    ) {
      if (
        this.forEvidence(evidenceRevision)?.revision !== revision ||
        !/^[a-f0-9]{64}$/.test(resultSha256)
      ) return undefined;
      return retainedWorkerWorkflowReceipt(
        db,
        revision,
        sourceTaskId,
        targetId,
        evidenceRevision,
        resultSha256,
      );
    },

    committedPlannerToolResponses() {
      if (
        !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_read_events'",
        ).get()
      ) return [];
      return db.prepare(`
        SELECT identity, attempt, ordinal, tool, outcome, recordedAt
        FROM adaptive_model_read_events ORDER BY rowid
      `).all().flatMap((row) => {
        if (
          typeof row.tool !== "string" || typeof row.recordedAt !== "number" ||
          (row.outcome !== "returned" && row.outcome !== "error")
        ) return [];
        const identity = JSON.stringify([
          row.identity,
          row.attempt,
          row.ordinal,
        ]);
        return [{
          tool: row.tool,
          outcome: row.outcome,
          recordedAt: row.recordedAt,
          receipt: `planner-step:${
            createHash("sha256").update(identity).digest("hex")
          }`,
        }];
      });
    },

    committedModelToolResponses() {
      return db.prepare(`
        SELECT taskId, at, note FROM adaptive_events
        WHERE event = 'model_tool_response_committed' ORDER BY rowid
      `).all().flatMap((row) => {
        if (typeof row.note !== "string") return [];
        const { tool, outcome, receipt } = JSON.parse(row.note);
        if (
          typeof tool !== "string" ||
          (outcome !== "returned" && outcome !== "error") ||
          typeof receipt !== "string" ||
          typeof row.taskId !== "string" || typeof row.at !== "number"
        ) return [];
        return [{
          taskId: row.taskId,
          recordedAt: row.at,
          tool,
          outcome,
          receipt,
        }];
      });
    },

    modelReviewNotes(revision?: string) {
      const hasConstraintProof = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_model_review_constraint_proofs'",
      ).get();
      const hasSteps = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_note_steps'",
      ).get();
      return db.prepare(`
        SELECT task.id AS taskId, note.note AS summary, note.at,
          ${hasSteps ? "trace.steps" : "NULL AS steps"}
          ${
        hasConstraintProof
          ? ", proof.version AS constraintVersion, proof.digest AS constraintDigest"
          : ""
      }
        FROM adaptive_tasks AS task
        LEFT JOIN adaptive_model_reviews AS review ON review.taskId = task.id
        JOIN adaptive_notes AS note ON note.rowid = COALESCE(review.noteId, (
          SELECT MAX(candidate.rowid) FROM adaptive_notes AS candidate
          WHERE candidate.revision = task.revision AND candidate.taskId = task.id
            AND EXISTS (SELECT 1 FROM adaptive_events AS activity
              WHERE activity.revision = task.revision AND activity.taskId = task.id
                AND activity.event = 'model_review_completed' AND activity.at = candidate.at)
          GROUP BY candidate.at HAVING COUNT(*) = 1
          ORDER BY candidate.at DESC LIMIT 1
        ))
        ${
        hasSteps
          ? "LEFT JOIN adaptive_note_steps AS trace ON trace.note_id = note.rowid"
          : ""
      }
        ${
        hasConstraintProof
          ? "LEFT JOIN adaptive_model_review_constraint_proofs AS proof ON proof.note_id = note.rowid"
          : ""
      }
        WHERE task.status = 'completed' ${
        revision === undefined ? "" : "AND task.revision = ?"
      }
        ORDER BY task.rowid
      `).all(...(revision === undefined ? [] : [revisionKey(revision)])).map(
        (row) => {
          const operatingConstraints = normalizePlannerConstraintProof({
            version: row.constraintVersion,
            digest: row.constraintDigest,
          });
          return {
            taskId: String(row.taskId),
            summary: String(row.summary),
            at: new Date(Number(row.at)).toISOString(),
            steps: typeof row.steps === "string"
              ? JSON.parse(row.steps) as SentinelReviewStep[]
              : [],
            ...(operatingConstraints && { operatingConstraints }),
          };
        },
      );
    },

    controlTaskHolds(revision: string, at = now(), exactTaskId?: string) {
      revision = revisionKey(revision);
      const roots = exactTaskId === undefined ? undefined : new Set<string>();
      const blocked = controlBlockedTasks(revision, at, undefined, roots);
      if (!exactTaskId || !blocked.has(exactTaskId) || !roots) {
        return { blocked, sources: [], totalSources: 0 };
      }
      const upstream = new Set([
        exactTaskId,
        ...claimControlAncestors.all(exactTaskId, revision).map(({ id }) =>
          String(id)
        ),
      ]);
      const held = [...roots].filter((id) => upstream.has(id)).sort();
      const sources = held.slice(0, 8).flatMap((id) => {
        const row = lookup.get(id);
        if (!row || row.revision !== revision) return [];
        const task = decodeTask(row);
        return [{
          taskId: id,
          requirement: task.plannerRound?.graphRelationship,
          passingRecheckId: task.plannerRound?.passingRecheckId,
          passingRecheckForFindingId: task.plannerRound
            ?.passingRecheckForFindingId,
          originalSatisfaction: task.factSatisfaction,
        }];
      });
      return { blocked, sources, totalSources: held.length };
    },

    /** Read timing only for the last exact claim, without borrowing a prior settlement. */
    modelReviewLifecycle(revision: string, id: string) {
      const key = revisionKey(revision);
      const target = taskId(id);
      const queued = db.prepare(`
        SELECT at FROM adaptive_events WHERE revision = ? AND taskId = ? AND event = 'queued'
        ORDER BY rowid LIMIT 1
      `).get(key, target);
      if (!queued || typeof queued.at !== "number") return;
      const claim = db.prepare(`
        SELECT rowid AS eventOrder, attempt, at FROM adaptive_events
        WHERE revision = ? AND taskId = ? AND event = 'model_review_claimed'
        ORDER BY rowid DESC LIMIT 1
      `).get(key, target);
      const queuedAt = new Date(queued.at).toISOString();
      if (
        typeof claim?.attempt !== "number" || typeof claim.at !== "number" ||
        typeof claim.eventOrder !== "number"
      ) return { queuedAt };
      const terminal = db.prepare(`
        SELECT at FROM adaptive_events WHERE revision = ? AND taskId = ?
          AND attempt = ? AND rowid > ?
          AND event IN ('model_review_completed', 'model_review_failed',
            'model_review_interrupted', 'model_review_lease_expired',
            'model_review_stopped', 'model_review_paused', 'model_review_authorization_wait')
        ORDER BY rowid DESC LIMIT 1
      `).get(key, target, claim.attempt, claim.eventOrder);
      return {
        queuedAt,
        attempt: claim.attempt,
        startedAt: new Date(claim.at).toISOString(),
        ...(typeof terminal?.at === "number" &&
          { finishedAt: new Date(terminal.at).toISOString() }),
      };
    },

    /** Read the last recorded settlement separately from a retry or active lease. */
    lastModelReviewSettlements(revision: string) {
      const rows = db.prepare(`
        SELECT taskId, event, at, note FROM adaptive_events
        WHERE rowid IN (
          SELECT MAX(rowid) FROM adaptive_events
          WHERE revision = ? AND event IN (
            'model_review_completed', 'model_review_failed',
            'model_review_interrupted', 'model_review_lease_expired', 'model_review_authorization_wait'
          ) GROUP BY taskId
        )
      `).all(revisionKey(revision));
      return new Map(rows.map((row) => [
        String(row.taskId),
        {
          outcome: row.event === "model_review_completed"
            ? "completed" as const
            : row.event === "model_review_failed"
            ? "failed" as const
            : "interrupted" as const,
          at: new Date(Number(row.at)).toISOString(),
          ...(row.event === "model_review_authorization_wait" &&
            { reason: "authorization_wait" as const }),
          ...(row.event === "model_review_failed" &&
            row.note === "missing_recheck_result" &&
            { reason: "missing_recheck_result" as const }),
        },
      ]));
    },

    modelReviewStates(revision: string, target?: string) {
      const active = activeRevision() === revision;
      const time = now();
      const archived = !!db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_archived_worker_traces'",
      ).get();
      const rows = db.prepare(`
        SELECT review.taskId, review.attempts, review.token, review.availableAt,
          review.noteId, review.operatorRetry,
          (SELECT activity.note FROM adaptive_events AS activity
            WHERE activity.revision = task.revision AND activity.taskId = task.id
              AND activity.attempt = review.attempts AND activity.event = 'model_review_failed'
            ORDER BY activity.rowid DESC LIMIT 1) AS failureReason,
          (
            SELECT requestedAt FROM adaptive_worker_controls AS control
            WHERE control.revision = task.revision AND control.taskId = task.id
              AND control.action = 'stop'
            LIMIT 1
          ) AS stoppedAt,
          (
            SELECT CASE WHEN activity.event = 'model_review_authorization_wait' THEN activity.at END
            FROM adaptive_events AS activity
            WHERE activity.revision = task.revision AND activity.taskId = task.id
              AND activity.event IN ('model_review_claimed', 'model_review_authorization_wait')
            ORDER BY activity.rowid DESC LIMIT 1
          ) AS authorizationWaitAt,
          steering.id AS steeringId, steering.requestId AS steeringRequestId,
          steering.note AS steeringNote, steering.requestedAt AS steeringRequestedAt,
          steering.appliedAt AS steeringAppliedAt,
          ${
        archived
          ? "COALESCE(progress.steps, archived.steps) AS progressSteps, progress.steps IS NULL AND archived.steps IS NOT NULL AS archivedProgress"
          : "progress.steps AS progressSteps, 0 AS archivedProgress"
      },
          EXISTS (SELECT 1 FROM adaptive_events AS activity
            WHERE activity.revision = task.revision AND activity.taskId = task.id
              AND activity.event = 'model_review_completed') AS recordedCompletion
        FROM adaptive_model_reviews AS review
        JOIN adaptive_tasks AS task ON task.id = review.taskId
        LEFT JOIN adaptive_worker_progress AS progress
          ON progress.revision = task.revision AND progress.taskId = task.id
        ${
        archived
          ? `LEFT JOIN adaptive_archived_worker_traces AS archived
          ON archived.revision = task.revision AND archived.taskId = task.id`
          : ""
      }
        LEFT JOIN adaptive_worker_controls AS steering
          ON steering.id = (
            SELECT MAX(control.id) FROM adaptive_worker_controls AS control
            WHERE control.revision = task.revision AND control.taskId = task.id
              AND control.action = 'steer'
          )
        WHERE task.revision = ? AND (? IS NULL OR task.id = ?)
      `).all(revisionKey(revision), target ?? null, target ?? null);
      return rows.map((row) => {
        const attempts = Number(row.attempts);
        const outcomeUncertain = mutationPending(
          revision,
          String(row.taskId),
        );
        const hold = lastWorkerHold.get(revision, String(row.taskId));
        const paused = active && hold?.event === "model_review_paused";
        const status = typeof row.stoppedAt === "number"
          ? "stopped"
          : paused
          ? "paused"
          : row.noteId != null || row.recordedCompletion === 1
          ? "completed"
          : !active ||
              (outcomeUncertain &&
                (row.token == null || Number(row.availableAt) <= time))
          ? "interrupted"
          : row.token != null && Number(row.availableAt) > time
          ? "running"
          : attempts >= 2 + Number(row.operatorRetry) ||
              Number(row.availableAt) === TERMINAL_MODEL_FAILURE_AVAILABLE_AT
          ? "exhausted"
          : "retry_pending";
        return {
          taskId: String(row.taskId),
          attempts,
          status,
          ...(paused && {
            pausedAt: new Date(Number(hold.at)).toISOString(),
            pausedAttempt: attempts + 1,
          }),
          retryable: status === "exhausted" &&
            (row.operatorRetry === 0 ||
              isWorkerScopeConflict(row.failureReason)),
          ...((status === "exhausted" ||
            (!active && status === "interrupted")) &&
            row.availableAt === TERMINAL_MODEL_FAILURE_AVAILABLE_AT &&
            isWorkerScopeConflict(row.failureReason) && {
            pendingScopeConflict: {
              reason: row.failureReason,
              attempt: attempts,
            },
          }),
          ...(status === "retry_pending" &&
            typeof row.authorizationWaitAt === "number" && {
            authorizationWaitAt: new Date(row.authorizationWaitAt)
              .toISOString(),
            authorizationRetryAt: new Date(Number(row.availableAt))
              .toISOString(),
          }),
          ...(outcomeUncertain && { outcomeUncertain: true }),
          ...(typeof row.stoppedAt === "number" &&
            { stoppedAt: new Date(row.stoppedAt).toISOString() }),
          ...(typeof row.steeringId === "number" && {
            lastSteering: {
              id: row.steeringId,
              requestId: String(row.steeringRequestId),
              note: String(row.steeringNote),
              requestedAt: new Date(Number(row.steeringRequestedAt))
                .toISOString(),
              ...(typeof row.steeringAppliedAt === "number" &&
                { appliedAt: new Date(row.steeringAppliedAt).toISOString() }),
            },
          }),
          ...(row.archivedProgress === 1 && { archivedProgress: true }),
          ...(typeof row.progressSteps === "string" && {
            progressSteps: JSON.parse(
              row.progressSteps,
            ) as SentinelReviewStep[],
          }),
        };
      });
    },

    retryModelReview(
      revision: string,
      target: string,
      expectedConflictAttempt?: unknown,
    ): boolean {
      return transaction(db, () => {
        if (
          activeRevision() !== revision ||
          mutationPending(revision, taskId(target))
        ) return false;
        const time = now();
        recordExpiredModelReviews(revision, time);
        const review = this.modelReviewStates(revision, target)[0];
        if (
          !review?.retryable ||
          review.pendingScopeConflict?.attempt !== expectedConflictAttempt
        ) return false;
        const conflict = review.pendingScopeConflict ? 1 : 0;
        const row = db.prepare(`
          UPDATE adaptive_model_reviews SET operatorRetry = CASE WHEN ?
            THEN MAX(operatorRetry, attempts - 1) ELSE 1 END, availableAt = ?
          WHERE taskId = ? AND noteId IS NULL AND token IS NULL
            AND (? OR ((attempts = 2 OR availableAt = ?) AND operatorRetry = 0))
            AND taskId IN (
              SELECT id FROM adaptive_tasks WHERE revision = ? AND status = 'completed'
            )
            AND NOT EXISTS (SELECT 1 FROM adaptive_events AS activity
              WHERE activity.taskId = adaptive_model_reviews.taskId
                AND activity.event = 'model_review_completed')
            AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
              WHERE control.revision = ? AND control.taskId = adaptive_model_reviews.taskId AND control.action = 'stop')
          RETURNING attempts
        `).get(
          conflict,
          time,
          taskId(target),
          conflict,
          TERMINAL_MODEL_FAILURE_AVAILABLE_AT,
          revision,
          revision,
        );
        if (!row) return false;
        event.run(
          revision,
          target,
          "model_review_retry_queued",
          row.attempts,
          time,
          null,
        );
        return true;
      });
    },

    reconcileWorkerPublications(
      revision: string,
      evidenceRevision: number,
      eligible: (task: AdaptiveTask) => boolean,
      lookupMutation?: SentinelJournalMutationLookup,
      lookupPendingTrafficFinding?: (
        taskId: string,
        targetId: string,
        requestId: string,
      ) => { readonly args: Record<string, unknown> } | undefined,
    ): void {
      transaction(db, () => {
        if (
          activeRevision() !== revision ||
          recordedEvidenceNumber(revision) !== evidenceRevision
        ) return;
        const time = now();
        if (lookupMutation) {
          const reporters = db.prepare(`
            SELECT task.*, review.attempts AS reviewAttempts
            FROM adaptive_tasks AS task
            JOIN adaptive_model_reviews AS review ON review.taskId = task.id
            WHERE task.revision = ? AND task.kind = 'report_finding'
              AND task.status = 'completed' AND review.availableAt <= ?
              AND review.noteId IS NULL
              AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
                WHERE control.revision = task.revision AND control.taskId = task.id AND control.action = 'stop')
          `).all(revision, time);
          for (const row of reporters) {
            const task = decodeTask(row);
            const pending = pendingMutation.get(revision, task.id);
            if (
              pending?.event !== "model_mutation_pending" ||
              typeof pending.note !== "string" || !task.nodeId ||
              !eligible(task)
            ) continue;
            const marker = JSON.parse(pending.note);
            if (
              !Array.isArray(marker?.journalRequests) ||
              !Array.isArray(marker.tools)
            ) continue;
            const tool = "sentinel_update_finding_report";
            marker.journalRequests.some((
              request: {
                requestId?: string;
                argsDigest?: string;
              } | null,
              index: number,
            ) => {
              if (
                marker.tools[index] !== tool ||
                typeof request?.requestId !== "string"
              ) return false;
              const receipt = lookupMutation(
                task.id,
                task.nodeId!,
                tool,
                request.requestId,
              );
              if (
                !receipt?.id ||
                receipt.args.findingId !== task.evidenceIds?.[0] ||
                createHash("sha256").update(JSON.stringify(receipt.args))
                    .digest("hex") !== request.argsDigest
              ) return false;
              event.run(
                revision,
                task.id,
                "model_mutation_settled",
                row.reviewAttempts,
                time,
                receipt.id,
              );
              clearWorkerBatchReadReceipts(revision, task.id);
              return true;
            });
          }
        }
        if (!checkpoints.hasTable()) return;
        const candidates = db.prepare(`
          SELECT task.*, checkpoint.checkpoint, checkpoint.promptSha256, review.attempts AS reviewAttempts
          FROM adaptive_worker_checkpoints AS checkpoint
          JOIN adaptive_tasks AS task ON task.id = checkpoint.taskId
          JOIN adaptive_model_reviews AS review ON review.taskId = task.id
          WHERE checkpoint.revision = ? AND checkpoint.evidenceRevision = ?
            AND checkpoint.version = 1 AND checkpoint.expiresAt > ?
            AND task.revision = checkpoint.revision AND task.status = 'completed'
            AND review.availableAt <= ? AND review.noteId IS NULL
            AND NOT EXISTS (SELECT 1 FROM adaptive_worker_controls AS control
              WHERE control.revision = task.revision AND control.taskId = task.id AND control.action = 'stop')
        `).all(revision, evidenceRevision, time, time);
        for (const row of candidates) {
          const id = String(row.id);
          const pending = pendingMutation.get(revision, id);
          if (
            pending?.event !== "model_mutation_pending" ||
            typeof pending.note !== "string" ||
            typeof row.nodeId !== "string" ||
            !eligible(decodeTask(row))
          ) continue;
          const marker = JSON.parse(pending.note);
          const saved = JSON.parse(
            String(row.checkpoint),
          ) as AgentTurnCheckpoint & { controlClaimSha256?: string };
          if (
            !marker ||
            (marker.publicationIteration !== saved.completedIterations &&
              marker.publicationIteration !== saved.completedIterations + 1)
          ) continue;
          const results = saved.history.filter(({ role }) => role === "tool");
          const observation = assignmentPublication(
            revision,
            id,
            evidenceRevision,
          );
          const receipt = hasGitHubWorkflowResultTable()
            ? readWorkflowResult(
              revision,
              id,
              evidenceRevision,
              saved.controlClaimSha256,
            )
            : undefined;
          if (
            !Array.isArray(marker.tools) || !marker.tools.length ||
            marker.tools.length > 15 ||
            (marker.journalRequests !== undefined &&
              (!Array.isArray(marker.journalRequests) ||
                marker.journalRequests.length !== marker.tools.length)) ||
            (marker.journalRequests === undefined && marker.tools.length !== 1)
          ) continue;
          const progress = progressForAuthority(
            revision,
            id,
            saved.controlClaimSha256,
          );
          const alreadySaved =
            marker.publicationIteration === saved.completedIterations;
          const earlierResults = alreadySaved
            ? results.slice(0, -marker.tools.length)
            : results;
          const workflowResult = receipt && JSON.stringify({
            targetId: row.nodeId,
            ...receipt,
          });
          const batch: {
            tool: string;
            callId: string;
            args: Record<string, unknown>;
            result: string;
            id?: string;
          }[] = [];
          let recoveredNarrativeProgress = false;
          for (const [index, tool] of marker.tools.entries()) {
            if (typeof tool !== "string") break;
            const stepIndex = earlierResults.length + index;
            if (
              tool === SENTINEL_WORKER_NARRATIVE_COMMIT && !alreadySaved &&
              stepIndex < 16 && progress.length === stepIndex
            ) {
              const admitted = marker.journalRequests?.[index];
              if (
                typeof admitted?.requestId !== "string" ||
                typeof admitted.argsDigest !== "string"
              ) break;
              const verified = progress.slice(0, earlierResults.length)
                .map((source, index) => ({ source, index })).reverse()
                .flatMap(({ source, index }) => {
                  if (source.outcome !== "returned") return [];
                  const isTraffic = source.tool === SENTINEL_TRAFFIC_READ;
                  const metadata = source.trafficRead;
                  const isAlert = source.tool === "sentinel_defense";
                  const alert = isAlert && source.goalReceiptRead
                    ? sentinelDefenseReadArgs(source.goalReceiptRead.args)
                    : undefined;
                  const sourceSha256 = isTraffic
                    ? metadata?.sha256
                    : isAlert
                    ? source.goalReceiptRead?.sha256
                    : source.resultSnapshot?.sha256;
                  const sourceResult = earlierResults[index]?.content;
                  if (
                    !sourceSha256 || typeof sourceResult !== "string" ||
                    typeof row.nodeId !== "string" ||
                    (isTraffic
                      ? !metadata ||
                        metadata.evidenceId !== admitted.requestId ||
                        metadata.revision !== evidenceRevision
                      : isAlert
                      ? alert?.alertId !== admitted.requestId ||
                        typeof alert?.upstreamCheck !== "string"
                      : source.tool !== ASSIGNED_TARGET_CHECKPOINT_TOOL ||
                        source.assignedTarget?.targetId !== row.nodeId ||
                        !source.assignedTarget.linkedNodeIds.includes(
                          admitted.requestId!,
                        )) ||
                    createHash("sha256").update(sourceResult).digest("hex") !==
                      sourceSha256
                  ) return [];
                  const exact = lookupMutation?.(
                    id,
                    row.nodeId,
                    tool,
                    admitted.requestId!,
                    {
                      stepIndex: index,
                      sourceSha256,
                      argsDigest: admitted.argsDigest!,
                    },
                  );
                  return exact ? [exact] : [];
                })[0];
              if (
                !verified ||
                (verified.args.evidenceId ??
                    readWorkerNarrativeFactBatch(verified.args)?.[0]
                      .evidenceId) !== admitted.requestId ||
                createHash("sha256").update(JSON.stringify(verified.args))
                    .digest("hex") !== admitted.argsDigest
              ) break;
              const receipt = readWorkerNarrativeReceipt(
                JSON.parse(verified.result).receipt,
              );
              if (
                !receipt || receipt.factSources?.some((source) => {
                  const prior = earlierResults[source.stepIndex]?.content;
                  return typeof prior !== "string" ||
                    createHash("sha256").update(prior).digest("hex") !==
                      source.sourceSha256;
                })
              ) break;
              progress.push({
                tool,
                outcome: "returned",
                target: verified.id,
                goalReceiptRead: {
                  args: verified.args,
                  sha256: createHash("sha256").update(verified.result).digest(
                    "hex",
                  ),
                },
              });
              recoveredNarrativeProgress = true;
              batch.push({
                ...verified,
                tool,
                callId: `recovery-${tool}-${stepIndex}`,
              });
              continue;
            }
            if (
              isSentinelGoalReceiptRead(tool) &&
              !isSentinelRetainedReadReceipt(
                tool,
                progress[earlierResults.length + index]?.goalReceiptRead?.args,
              )
            ) {
              const step = progress[earlierResults.length + index];
              const admitted = marker.journalRequests?.[index];
              const args = sentinelGoalReceiptReadArguments(
                tool,
                step?.goalReceiptRead?.args,
              );
              if (
                step?.tool !== tool || step.outcome !== "returned" || !args ||
                admitted?.requestId !==
                  (args.id ?? args.receiptId ?? args.task ?? args.view ??
                    args.evidenceId ?? args.facts?.[0].evidenceId ??
                    args.taskId) ||
                admitted.argsDigest !==
                  createHash("sha256").update(JSON.stringify(args)).digest(
                    "hex",
                  )
              ) break;
              const verified = lookupMutation?.(
                id,
                row.nodeId,
                tool,
                JSON.stringify(args),
                tool === SENTINEL_WORKER_NARRATIVE_COMMIT &&
                  step.goalReceiptRead
                  ? { resultSha256: step.goalReceiptRead.sha256 }
                  : undefined,
              );
              if (
                !verified ||
                step.goalReceiptRead?.sha256 !==
                  createHash("sha256").update(verified.result).digest("hex")
              ) break;
              batch.push({
                ...verified,
                tool,
                callId: isRepeatableSentinelReceiptRead(tool)
                  ? `recovery-${tool}-${earlierResults.length + index}`
                  : `recovery-${tool}`,
                id: undefined,
              });
              continue;
            }
            if (tool === SENTINEL_TRAFFIC_SEARCH) {
              const step = progress[earlierResults.length + index];
              const admitted = marker.journalRequests?.[index];
              const args = sentinelTrafficSearchArgs(step?.trafficSearch?.args);
              if (
                step?.tool !== tool || step.outcome !== "returned" ||
                args?.revision !== evidenceRevision ||
                admitted?.requestId !== "search" ||
                admitted.argsDigest !==
                  createHash("sha256").update(JSON.stringify(args)).digest(
                    "hex",
                  )
              ) break;
              const verified = lookupMutation?.(
                id,
                row.nodeId,
                tool,
                JSON.stringify(args),
              );
              if (
                !verified ||
                step.trafficSearch?.sha256 !==
                  createHash("sha256").update(verified.result).digest("hex")
              ) break;
              batch.push({
                ...verified,
                tool,
                callId: `recovery-${tool}`,
                id: undefined,
              });
              continue;
            }
            if (tool === SENTINEL_TRAFFIC_READ) {
              const step = progress[earlierResults.length + index];
              const admitted = marker.journalRequests?.[index];
              if (
                step?.tool !== tool || step.outcome !== "returned" ||
                step.trafficRead?.revision !== evidenceRevision ||
                step.trafficRead.evidenceId !== admitted?.requestId
              ) break;
              const verified = lookupMutation?.(
                id,
                row.nodeId,
                tool,
                JSON.stringify([
                  step.trafficRead.evidenceId,
                  step.trafficRead.digest,
                ]),
              );
              if (
                !verified ||
                admitted.argsDigest !==
                  createHash("sha256").update(JSON.stringify(verified.args))
                    .digest("hex") ||
                step.trafficRead.sha256 !==
                  createHash("sha256").update(verified.result).digest("hex")
              ) break;
              batch.push({
                ...verified,
                tool,
                callId: `recovery-${tool}-${earlierResults.length + index}`,
                id: undefined,
              });
              continue;
            }
            if (tool === SENTINEL_TRAFFIC_LINKS) {
              const stepIndex = earlierResults.length + index;
              const step = progress[stepIndex];
              const payload = sentinelLinkedTrafficPayloadReference(
                step?.linkedTrafficPayload,
              );
              if (payload) {
                const admitted = marker.journalRequests?.[index];
                const args = JSON.stringify(payload.args);
                if (
                  step.tool !== tool || step.outcome !== "returned" ||
                  payload.args.revision !== evidenceRevision ||
                  admitted?.requestId !== payload.args.trafficLinkId ||
                  admitted.argsDigest !== createHash("sha256").update(args)
                      .digest("hex")
                ) break;
                const verified = lookupMutation?.(id, row.nodeId, tool, args);
                if (
                  !verified ||
                  createHash("sha256").update(verified.result).digest("hex") !==
                    payload.sha256
                ) break;
                batch.push({
                  ...verified,
                  tool,
                  callId: `recovery-${tool}-${stepIndex}`,
                  id: undefined,
                });
                continue;
              }
            }
            const readTable = workerBatchReadTable(tool);
            if (readTable) {
              const stepIndex = earlierResults.length + index;
              const step = progress[stepIndex];
              let retained = hasWorkerBatchReadTable(readTable) &&
                db.prepare(`SELECT result FROM ${readTable}
                  WHERE revision = ? AND taskId = ? AND evidenceRevision = ?
                    AND pendingEvent = ? AND stepIndex = ?`)
                  .get(
                    revision,
                    id,
                    evidenceRevision,
                    pending.rowid,
                    stepIndex,
                  );
              if (!retained && tool === SENTINEL_GOAL_RECHECK_READ) {
                const originalArgs = sentinelGoalReceiptReadArguments(
                  tool,
                  step?.goalReceiptRead?.args,
                );
                if (originalArgs?.receiptId) {
                  // Older pending batches reconstructed exact finding reads from the journal.
                  const legacy = lookupMutation?.(
                    id,
                    row.nodeId,
                    tool,
                    JSON.stringify(originalArgs),
                  );
                  if (legacy) retained = { result: legacy.result };
                }
              }
              if (
                !retained || typeof retained.result !== "string" ||
                step?.tool !== tool || step.outcome !== "returned"
              ) break;
              const hash = createHash("sha256").update(retained.result).digest(
                "hex",
              );
              const admitted = marker.journalRequests?.[index];
              let args = {};
              let callId: string;
              if (tool === ASSIGNED_TARGET_CHECKPOINT_TOOL) {
                if (
                  admitted !== null ||
                  step.assignedTarget?.targetId !== row.nodeId ||
                  step.resultSnapshot?.sha256 !== hash
                ) break;
                callId = ASSIGNED_TARGET_CHECKPOINT_CALL;
              } else if (readTable === workerBatchReadTables[3]) {
                const input = sentinelGoalReceiptReadArguments(
                  tool,
                  step.goalReceiptRead?.args,
                );
                if (
                  !input || !isSentinelRetainedReadReceipt(tool, input) ||
                  (input.revision !== undefined &&
                    (tool === SENTINEL_GOAL_RECHECK_READ
                      ? input.revision > evidenceRevision
                      : input.revision !== evidenceRevision)) ||
                  admitted?.requestId !==
                    (input.id ?? input.receiptId ?? "search") ||
                  step.goalReceiptRead?.sha256 !== hash ||
                  admitted.argsDigest !==
                    createHash("sha256").update(JSON.stringify(input)).digest(
                      "hex",
                    )
                ) break;
                args = input;
                callId = `recovery-${tool}-${stepIndex}`;
              } else if (tool === SENTINEL_TRAFFIC_LINKS) {
                const input = sentinelTrafficLinksArgs(step.trafficLinks?.args);
                if (
                  input?.revision !== evidenceRevision ||
                  admitted?.requestId !== "links" ||
                  step.trafficLinks?.sha256 !== hash ||
                  admitted.argsDigest !==
                    createHash("sha256").update(JSON.stringify(input)).digest(
                      "hex",
                    )
                ) break;
                args = input;
                callId = `recovery-${tool}`;
              } else {
                const input = sentinelRecheckContextArgs({
                  findingId: admitted?.requestId,
                });
                if (
                  !input ||
                  step.recheckContext?.findingId !== input.findingId ||
                  step.recheckContext.sha256 !== hash ||
                  admitted.argsDigest !==
                    createHash("sha256").update(JSON.stringify(input)).digest(
                      "hex",
                    )
                ) break;
                args = input;
                callId = "sentinel-recheck-context";
              }
              batch.push({
                tool,
                callId,
                args,
                result: retained.result,
                id: undefined,
              });
              continue;
            }
            if (tool === WORKFLOW_CHECKPOINT_TOOL) {
              const step = progress[earlierResults.length + index];
              if (
                marker.journalRequests?.[index] !== null || !workflowResult ||
                step?.tool !== tool || step.outcome !== "returned" ||
                !isDeepStrictEqual(step.githubWorkflowRead, receipt)
              ) break;
              batch.push({
                tool,
                callId: WORKFLOW_CHECKPOINT_CALL,
                args: {},
                result: workflowResult,
                id: undefined,
              });
              continue;
            }
            if (tool === WORKFLOW_PUBLICATION_TOOL) {
              const source = observation &&
                (earlierResults[observation.stepIndex]?.content ??
                  batch[observation.stepIndex - earlierResults.length]?.result);
              if (
                (marker.journalRequests &&
                  marker.journalRequests[index] !== null) ||
                !observation || !receipt ||
                observation.targetId !== row.nodeId ||
                !isDeepStrictEqual(observation.receipt, receipt) ||
                source !== workflowResult ||
                !db.prepare(`SELECT 1 FROM adaptive_events
                  WHERE revision = ? AND taskId = ? AND event = 'workflow_observation_committed'
                    AND rowid > ? AND note = ?`).get(
                  revision,
                  id,
                  pending.rowid,
                  observation.id,
                )
              ) break;
              batch.push({
                tool,
                callId: WORKFLOW_PUBLICATION_CALL,
                args: {},
                result: workflowPublicationResult(observation),
                id: observation.id,
              });
              continue;
            }
            if (
              tool !== GRAPH_PUBLICATION_TOOL &&
              tool !== SENTINEL_TRAFFIC_ATTACH &&
              tool !== SENTINEL_ASSET_DISCOVERY_SUBMIT &&
              tool !== SENTINEL_GOAL_PROPOSE && tool !== SENTINEL_GOAL_PROVE &&
              !isSentinelFindingMutation(tool)
            ) break;
            const admitted = marker.journalRequests === undefined
              ? marker.journalRequest ?? marker.graphPublication
              : marker.journalRequests[index];
            const requestId = admitted?.requestId;
            const verified = typeof requestId === "string" &&
              lookupMutation?.(id, row.nodeId, tool, requestId);
            if (
              !verified ||
              admitted.argsDigest !==
                createHash("sha256").update(JSON.stringify(verified.args))
                  .digest("hex")
            ) break;
            batch.push({
              tool,
              callId: tool === GRAPH_PUBLICATION_TOOL
                ? GRAPH_PUBLICATION_CALL
                : `recovery-${tool}`,
              ...verified,
            });
          }
          if (batch.length !== marker.tools.length) {
            const request = marker.journalRequests?.[0];
            if (
              !alreadySaved && saved.completedIterations >= 1 &&
              marker.tools.length === 1 &&
              marker.tools[0] === "sentinel_report_finding" &&
              typeof request?.requestId === "string" &&
              /^[a-f0-9-]{36}$/.test(request.requestId)
            ) {
              const intent = lookupPendingTrafficFinding?.(
                id,
                row.nodeId,
                request.requestId,
              );
              if (
                intent &&
                createHash("sha256").update(JSON.stringify(intent.args)).digest(
                    "hex",
                  ) ===
                  request.argsDigest
              ) {
                event.run(
                  revision,
                  id,
                  "model_mutation_settled",
                  row.reviewAttempts,
                  time,
                  `traffic-finding-replay:${request.requestId}`,
                );
              }
            }
            continue;
          }

          const references = batch.flatMap(({ id }) => id ? [id] : []);
          if (!references.length) continue;
          const savedResult = (
            { tool, args, result }: (typeof batch)[number],
          ) => {
            const prefix = tool === SENTINEL_TRAFFIC_BLOB
              ? "sentinel-traffic-blob"
              : tool === SENTINEL_CASE_INVENTORY_READ &&
                  args.view !== "coverage"
              ? "sentinel-case-inventory"
              : tool === SENTINEL_SHARED_WORKER_REVIEW
              ? "sentinel-shared-worker-review"
              : tool === SENTINEL_WORKER_NARRATIVE_READ ||
                  tool === SENTINEL_WORKER_NARRATIVE_COMMIT
              ? "sentinel-worker-narrative"
              : tool === SENTINEL_TRAFFIC_LINKS &&
                  sentinelLinkedTrafficPayloadArgs(args)
              ? "sentinel-linked-payload"
              : undefined;
            return prefix
              ? `${prefix}:${createHash("sha256").update(result).digest("hex")}`
              : result;
          };
          if (
            alreadySaved && !isDeepStrictEqual(
              results.slice(-batch.length).map(({ content }) => content),
              batch.map(savedResult),
            )
          ) continue;
          const toolCallCounts = new Map(saved.toolCallCounts);
          for (const { tool, args } of batch) {
            const signature = `${tool}:${
              JSON.stringify(args, Object.keys(args).sort())
            }`;
            toolCallCounts.set(
              signature,
              (toolCallCounts.get(signature) ?? 0) + 1,
            );
          }
          const normalized = normalizeWorkerCheckpoint(
            alreadySaved ? saved : {
              ...saved,
              completedIterations: marker.publicationIteration,
              toolCallCounts: [...toolCallCounts],
              history: [
                ...saved.history,
                {
                  role: "assistant",
                  content: " ",
                  tool_calls: batch.map(({ callId, tool, args }) => ({
                    id: callId,
                    type: "function",
                    function: { name: tool, arguments: JSON.stringify(args) },
                  })),
                },
                ...batch.map(({ callId, result }) => ({
                  role: "tool" as const,
                  tool_call_id: callId,
                  content: result,
                })),
              ],
            },
            String(row.promptSha256),
            row.nodeId,
            receipt,
            progress,
            observation,
            this.modelReviewControls(revision, id).steering,
            lookupMutation &&
              ((tool, requestId, selector) =>
                lookupMutation(
                  id,
                  String(row.nodeId),
                  tool,
                  requestId,
                  selector,
                )),
            lookupMutation && ((asset, args) =>
              lookupMutation(
                id,
                asset,
                SENTINEL_TRAFFIC_LINKS,
                JSON.stringify(args),
              )?.result),
            true,
          );
          if (!normalized) continue;
          if (
            !checkpoints.replace(
              { revision, taskId: id, evidenceRevision },
              { ...normalized, controlClaimSha256: saved.controlClaimSha256 },
            )
          ) continue;
          if (recoveredNarrativeProgress) {
            db.prepare(`UPDATE adaptive_worker_progress SET steps = ?
              WHERE revision = ? AND taskId = ? AND controlClaimSha256 IS ?`)
              .run(
                JSON.stringify(progress),
                revision,
                id,
                saved.controlClaimSha256 ?? null,
              );
          }
          event.run(
            revision,
            id,
            "model_mutation_settled",
            row.reviewAttempts,
            time,
            references.length === 1
              ? references[0]
              : JSON.stringify(references),
          );
          clearWorkerBatchReadReceipts(revision, id);
        }
      });
    },

    modelReviewAvailable(
      revision: string,
      reason: string,
      eligible: (task: AdaptiveTask) => boolean = () => true,
      protectedRechecks?: ReadonlyMap<string, string>,
    ): boolean {
      if (activeRevision() !== revision) return false;
      const time = now();
      const blocked = controlBlockedTasks(
        revision,
        time,
        undefined,
        undefined,
        protectedRechecks,
      );
      return nextModelReview.all(revision, reason, time)
        .some((row) =>
          !blocked.has(String(row.id)) && eligible(decodeTask(row))
        );
    },

    claimModelReview(
      revision: string,
      reason: string,
      eligible: (task: AdaptiveTask) => boolean = () => true,
      protectedRechecks?: ReadonlyMap<string, string>,
    ) {
      return transaction(db, () => {
        if (activeRevision() !== revision) return null;
        const time = now();
        recordExpiredModelReviews(revision, time);
        const checked = new Map<string, ControlClaimProof>();
        const blocked = controlBlockedTasks(
          revision,
          time,
          checked,
          undefined,
          protectedRechecks,
        );
        const row = nextModelReview.all(revision, reason, time)
          .find((row) =>
            !blocked.has(String(row.id)) && eligible(decodeTask(row))
          );
        if (!row) return null;
        const claim = assignmentLeases.claim(String(row.id), time, 45_000);
        if (!claim) return null;
        event.run(
          revision,
          row.id,
          "model_review_claimed",
          claim.attempts,
          time,
          controlClaimNote(revision, String(row.id), time, checked),
        );
        return { task: decodeTask(row), token: claim.token };
      });
    },

    finishModelReview(
      revision: string,
      target: string,
      token: string,
      outcome:
        | {
          note: string;
          steps: readonly SentinelReviewStep[];
          followUps?: readonly AdaptiveTaskRequest[];
          operatingConstraints?: AdaptivePlannerConstraintProof;
        }
        | "authorization_wait"
        | "interrupted"
        | "failed",
      reason?:
        | "missing_recheck_result"
        | "terminal_model_failure"
        | WorkerScopeConflict,
    ): boolean {
      return transaction(db, () => {
        if (activeRevision() !== revision) return false;
        const time = now();
        const attempts = assignmentLeases.ownedAttempt(
          revision,
          target,
          token,
          time,
        );
        if (attempts === undefined) return false;
        const conflict = isWorkerScopeConflict(reason);
        if (
          conflict &&
          (outcome !== "failed" || mutationPending(revision, target) ||
            !this.activeModelReviewTask(revision, target, token))
        ) return false;
        if (this.modelReviewControls(revision, target).stopped) {
          if (!assignmentLeases.release(target, token, attempts, time)) {
            return false;
          }
          event.run(
            revision,
            target,
            "model_review_stopped",
            attempts,
            time,
            null,
          );
          return true;
        }
        if (
          typeof outcome !== "string" &&
          !modelClaimControlsCurrent(revision, target, attempts, time)
        ) {
          outcome = "interrupted";
        }
        if (typeof outcome !== "string") {
          const proof = normalizePlannerConstraintProof(
            outcome.operatingConstraints,
          );
          if (outcome.operatingConstraints !== undefined && !proof) {
            throw new Error(
              "Invalid Sentinel model review operating constraint proof",
            );
          }
          insertNote(
            revision,
            target,
            boundedText(outcome.note, "note", 2000),
            outcome.steps,
            time,
          );
          const saved = db.prepare(`UPDATE adaptive_model_reviews SET noteId = (
            SELECT MAX(rowid) FROM adaptive_notes WHERE revision = ? AND taskId = ?
          ) WHERE taskId = ? RETURNING noteId`).get(revision, target, target);
          if (proof) {
            if (typeof saved?.noteId !== "number") {
              throw new Error("Missing committed Sentinel model review note");
            }
            db.exec(`
              CREATE TABLE IF NOT EXISTS adaptive_model_review_constraint_proofs (
                note_id INTEGER PRIMARY KEY,
                version INTEGER NOT NULL,
                digest TEXT NOT NULL
              ) STRICT
            `);
            db.prepare(
              "INSERT INTO adaptive_model_review_constraint_proofs VALUES (?, ?, ?)",
            )
              .run(saved.noteId, proof.version, proof.digest);
          }
          if (hasGitHubWorkflowResultTable()) {
            db.prepare(
              "DELETE FROM adaptive_live_workflow_results WHERE revision = ? AND taskId = ?",
            )
              .run(revision, target);
          }
          checkpoints.clear(revision, target);
          const capacity = MAX_ADAPTIVE_TASKS - Number(
            db.prepare(
              "SELECT COUNT(*) AS count FROM adaptive_tasks WHERE revision = ?",
            ).get(revision)?.count,
          );
          const scheduled = new Set<string>();
          for (const followUp of outcome.followUps ?? []) {
            if (scheduled.size >= Math.min(capacity, 2)) break;
            const request = normalizeTask(revision, {
              ...followUp,
              prerequisites: [target],
              reviewedFrom: target,
            });
            if (lookup.get(request.id)) continue;
            if (enqueue(revision, request, time)) scheduled.add(request.id);
          }
        }
        if (
          !assignmentLeases.release(
            target,
            token,
            outcome === "interrupted" || outcome === "authorization_wait"
              ? attempts - 1
              : attempts,
            outcome === "failed"
              ? reason === "terminal_model_failure" || conflict
                ? TERMINAL_MODEL_FAILURE_AVAILABLE_AT
                : time + 15_000
              : outcome === "authorization_wait"
              ? time + 2_000
              : time,
          )
        ) throw new Error("The assignment lease changed before settlement.");
        const status = outcome === "authorization_wait"
          ? "model_review_authorization_wait"
          : outcome === "interrupted"
          ? "model_review_interrupted"
          : outcome === "failed"
          ? "model_review_failed"
          : "model_review_completed";
        event.run(
          revision,
          target,
          status,
          attempts,
          time,
          outcome === "failed" ? reason ?? null : null,
        );
        return true;
      });
    },

    addNote(
      revision: string,
      note: string,
      target?: string,
      steps: readonly SentinelReviewStep[] = [],
    ): AdaptiveTaskNote {
      revision = revisionKey(revision);
      note = boundedText(note, "note", 2000);
      const id = target === undefined ? null : taskId(target);
      return transaction(db, () => {
        if (
          !revisions.get(revision) ||
          (id !== null && lookup.get(id)?.revision !== revision)
        ) {
          throw new Error(
            "Sentinel adaptive note must reference a known revision and task",
          );
        }
        return insertNote(revision, id, note, steps, now());
      });
    },

    notes(revision = activeRevision(), limit = 100): AdaptiveTaskNote[] {
      if (revision === null) return [];
      return db.prepare(
        "SELECT * FROM adaptive_notes WHERE revision = ? ORDER BY rowid DESC LIMIT ?",
      ).all(revisionKey(revision), reportLimit(limit)).map((row) => ({
        revision: String(row.revision),
        taskId: row.taskId === null ? null : String(row.taskId),
        note: String(row.note),
        at: new Date(Number(row.at)).toISOString(),
      }));
    },

    recentNotes(limit = 100, revision?: string) {
      const traced = db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'adaptive_note_steps'",
      ).get();
      return db.prepare(`
        SELECT note.*, task.kind, task.nodeId,
          ${protectedReviewSql("task")} AS protectedReview,
          ${traced ? "trace.steps" : "NULL AS steps"}
        FROM adaptive_notes AS note
        LEFT JOIN adaptive_tasks AS task ON task.id = note.taskId
        ${
        traced
          ? "LEFT JOIN adaptive_note_steps AS trace ON trace.note_id = note.rowid"
          : ""
      }
        WHERE (? IS NULL OR note.revision = ?)
        ORDER BY note.rowid DESC LIMIT ?
      `).all(
        revision ?? null,
        revision ?? null,
        reportLimit(limit),
      ).map((
        row,
      ) => ({
        revision: String(row.revision),
        taskId: row.taskId === null ? null : String(row.taskId),
        note: row.protectedReview === 1
          ? "Connector-backed assignment note."
          : String(row.note),
        at: new Date(Number(row.at)).toISOString(),
        kind: typeof row.kind === "string" ? row.kind : undefined,
        nodeId: typeof row.nodeId === "string" ? row.nodeId : undefined,
        ...(row.protectedReview !== 1 && typeof row.steps === "string" &&
          {
            steps: (JSON.parse(row.steps) as SentinelReviewStep[]).map(
              (step) => projectSentinelTraceMetadata(step),
            ),
          }),
      }));
    },

    readDependencyApproval(revision: string, id: string, proposalId: string) {
      const selectedTaskId = taskId(id);
      const row = db.prepare(`
        SELECT note FROM adaptive_events WHERE revision = ?
          AND event = 'dependency_change_applied'
          AND json_extract(CASE WHEN json_valid(note) THEN note ELSE '{}' END,
            '$.dependencyApproval.proposalId') = ?
        ORDER BY rowid DESC LIMIT 1
      `).get(revisionKey(revision), proposalId);
      if (typeof row?.note !== "string") return;
      const { dependencyApproval } = dependencyApprovalNote(
        "dependency_change_applied",
        row.note,
      );
      return dependencyApproval?.adaptiveRevision === revision &&
          (dependencyApproval.changes.some(({ taskId }) =>
            taskId === selectedTaskId
          ) ||
            dependencyApproval.affected.some(({ taskId }) =>
              taskId === selectedTaskId
            ))
        ? dependencyApproval
        : undefined;
    },

    history(revision = activeRevision(), limit = 100): AdaptiveTaskEvent[] {
      if (revision === null) return [];
      return db.prepare(
        "SELECT * FROM adaptive_events WHERE revision = ? ORDER BY rowid DESC LIMIT ?",
      ).all(revisionKey(revision), reportLimit(limit)).map((row) => ({
        revision: String(row.revision),
        taskId: String(row.taskId),
        event: String(row.event),
        attempt: Number(row.attempt),
        at: new Date(Number(row.at)).toISOString(),
        ...dependencyApprovalNote(
          String(row.event),
          typeof row.note === "string" ? row.note : null,
        ),
        ...(typeof row.removedEvidenceIds === "string" && {
          removedEvidenceIds: JSON.parse(row.removedEvidenceIds) as string[],
        }),
      }));
    },

    recentActivity(limit = 100, revision?: string, before?: number) {
      return db.prepare(`
        SELECT activity.rowid AS cursor, activity.*, task.kind, task.nodeId
        FROM adaptive_events AS activity
        LEFT JOIN adaptive_tasks AS task ON task.id = activity.taskId
        WHERE (? IS NULL OR activity.revision = ?)
          AND (? IS NULL OR activity.rowid < ?)
        ORDER BY activity.rowid DESC LIMIT ?
      `).all(
        revision ?? null,
        revision ?? null,
        before ?? null,
        before ?? null,
        reportLimit(limit),
      ).map((
        row,
      ) => ({
        cursor: Number(row.cursor),
        revision: String(row.revision),
        taskId: String(row.taskId),
        event: String(row.event),
        attempt: Number(row.attempt),
        at: new Date(Number(row.at)).toISOString(),
        ...dependencyApprovalNote(
          String(row.event),
          typeof row.note === "string" ? row.note : null,
        ),
        ...(typeof row.removedEvidenceIds === "string" && {
          removedEvidenceIds: JSON.parse(row.removedEvidenceIds) as string[],
        }),
        kind: typeof row.kind === "string" ? row.kind : undefined,
        nodeId: typeof row.nodeId === "string" ? row.nodeId : undefined,
      }));
    },

    close(): void {
      db.close();
    },
  };
}
