/**
 * Search retained Sentinel sources under exact operator-selected case revisions.
 * @module
 */

import { createHash } from "node:crypto";
import { dirname, join } from "@std/path";
import { isDeepStrictEqual } from "node:util";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../core/types/classification.ts";
import type { OperatorRunController } from "../core/operator_runs.ts";
import { fingerprintToolJson } from "../core/mcp_tool_binding.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  isSentinelCaseId,
  resolveSentinelCasePath,
} from "../sentinel/cases.ts";
import { readSentinelAssessmentRevision } from "../sentinel/assessment_store.ts";
import {
  readSentinelCaseGraphFacts,
  sentinelGraphFactScopeFilter,
} from "../sentinel/worker_graph_facts.ts";
import { readSentinelFindingGroup } from "../sentinel/finding_groups.ts";
import {
  projectSentinelTrafficMetadata,
  readSentinelTrafficAssetScope,
  readSentinelTrafficReceiptPage,
  type SentinelTrafficReceiptQuery,
  validSentinelTrafficReceiptQuery,
} from "../sentinel/traffic_receipts.ts";
import { querySentinelWorkerObservations } from "../sentinel/adaptive_store.ts";
import { readSentinelWorkerEvidenceScope } from "./sentinel_worker_evidence_scope.ts";
import { readSentinelFindingReceiptScope } from "./sentinel_worker_findings.ts";
import { readSentinelProvenance } from "./sentinel_adaptive_runtime.ts";
import type { OperatorRunToolContext } from "./operator_run_tool.ts";

const nativeTools = {
  fact: "sentinel_graph_facts",
  finding: "sentinel_worker_findings",
  traffic: "sentinel_traffic_search",
  trace: "sentinel_worker_trace_search",
  output: "sentinel_worker_observation",
} as const;
export const caseEvidenceKinds = Object.keys(nativeTools);
type Kind = keyof typeof nativeTools;
type TrafficFilters = Pick<
  SentinelTrafficReceiptQuery,
  | "urlContains"
  | "method"
  | "status"
  | "statusClass"
  | "minResponseBytes"
  | "maxResponseBytes"
  | "bodyContains"
  | "headerContains"
>;
type Selection = {
  id: string;
  revision: number;
  offset?: number;
  cursor?: string;
};
type Source = { name: string; args: Record<string, unknown>; taskId?: string };
type Row = {
  id: string;
  label: string;
  record: unknown;
  source: Source;
  contentDigest?: string;
  contentLength?: number;
};
type Page = {
  runId: string;
  rows: Row[];
  total?: number;
  nextOffset?: number | null;
  nextCursor?: string | null;
};
const unavailable = "Error: The selected Sentinel evidence is unavailable.";

function parseSelection(raw: unknown, kind: Kind): Selection | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { id, revision, offset, cursor, kind: role } = raw as Record<
    string,
    unknown
  >;
  if (
    !isSentinelCaseId(id) || !Number.isSafeInteger(revision) ||
    Number(revision) < 1 ||
    (role !== undefined && role !== "sentinel") ||
    Object.keys(raw).some((key) =>
      !["id", "revision", "kind", "offset", "cursor"].includes(key)
    ) ||
    (offset !== undefined &&
      (kind === "traffic" || !Number.isSafeInteger(offset) ||
        Number(offset) < 0)) ||
    (cursor !== undefined &&
      (kind !== "traffic" || typeof cursor !== "string" ||
        !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(cursor)))
  ) return;
  return {
    id,
    revision: Number(revision),
    ...(offset !== undefined && { offset: Number(offset) }),
    ...(typeof cursor === "string" && { cursor }),
  };
}

function parseTrafficFilters(raw: unknown): TrafficFilters | undefined {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  if (
    Object.keys(raw).some((key) =>
      ![
        "urlContains",
        "method",
        "status",
        "statusClass",
        "minResponseBytes",
        "maxResponseBytes",
        "bodyContains",
        "headerContains",
      ]
        .includes(key)
    )
  ) return;
  const filters = raw as TrafficFilters;
  if (validSentinelTrafficReceiptQuery(filters)) return filters;
}

/** A source page contains only the fields the corresponding read can disclose. */
function readPage(
  baseDir: string,
  selection: Selection,
  kind: Kind,
  query: string,
  limit: number,
  detailOffset: number,
  trafficFilters: TrafficFilters,
): Page | undefined {
  const { id, revision, offset = 0, cursor } = selection;
  const path = resolveSentinelCasePath(baseDir, id);
  const scope = readSentinelFindingReceiptScope(path, revision);
  if (!scope) return;
  const { runId } = scope;
  if (kind === "finding") {
    const page = readSentinelFindingGroup(
      path,
      id,
      revision,
      offset,
      limit,
      undefined,
      { query: query.toLowerCase() },
      undefined,
      undefined,
      scope.allowsRecord,
    );
    return page &&
      {
        runId,
        total: page.total,
        nextOffset: page.nextOffset,
        rows: page.entries.map((entry) => ({
          id: entry.id,
          label: entry.title,
          record: entry,
          source: entry.source === "imported"
            ? {
              name: "sentinel_provenance_node",
              args: { revision, node: "finding:" + entry.id },
            }
            : {
              name: "sentinel_worker_findings",
              args: { revision, receiptId: entry.id },
            },
        })),
      };
  }
  if (kind === "fact") {
    const snapshot = readSentinelAssessmentRevision(path, revision)?.result
      .sharedGraph.snapshot;
    if (!snapshot) return;
    const allow = sentinelGraphFactScopeFilter(snapshot, scope.allows);
    const page = readSentinelCaseGraphFacts(
      path,
      { caseId: id, runId, evidenceRevision: revision },
      { query: query.toLowerCase(), offset, limit, countMatches: true },
      allow,
    );
    if (!page || !("facts" in page)) return;
    return {
      runId,
      total: page.total,
      nextOffset: page.nextOffset,
      rows: page.facts.map(({ requestId: _requestId, ...record }) => ({
        id: record.id,
        source: {
          name: "sentinel_graph_facts",
          args: { id: record.id },
          taskId: record.taskId,
        },
        label:
          `${record.relationship.from} ${record.relationship.relation} ${record.relationship.to}`,
        record,
      })),
    };
  }
  if (kind === "traffic") {
    const assets = readSentinelTrafficAssetScope(path, revision);
    if (!assets || assets.runId !== runId) return;
    const page = readSentinelTrafficReceiptPage(path, revision, {
      ...trafficFilters,
      limit,
      cursor,
      metadataContains: query || undefined,
    }, assets.assets);
    return page &&
      {
        runId,
        total: page.total,
        nextCursor: page.nextCursor,
        rows: page.receipts.map((receipt) => {
          const record = projectSentinelTrafficMetadata(receipt);
          const obs = record.observation;
          return {
            id: record.evidenceId,
            source: {
              name: "sentinel_traffic_get",
              args: {
                revision,
                evidenceId: record.evidenceId,
                digest: record.digest,
              },
            },
            label: "origin" in obs ? obs.origin : obs.hostname,
            record,
          };
        }),
      };
  }
  const workers = readSentinelWorkerEvidenceScope(path, revision);
  const allowed = new Set(
    workers?.runId === runId ? workers.allowedTaskIds : [],
  );
  if (kind === "trace") {
    const provenance = readSentinelProvenance(path, revision, null);
    if (!provenance) return;
    const term = query.toLowerCase();
    const rows = provenance.graph.searchReviewSteps("").filter((step) =>
      allowed.has(step.taskId)
    )
      .map(({ taskId, reviewId, index, tool, outcome, at }) => ({
        id: `${taskId}/${index}`,
        label: tool,
        source: {
          name: "sentinel_worker_trace_search",
          taskId,
          args: { revision, task: taskId, stepIndices: [index] },
        },
        record: { taskId, reviewId, index, tool, outcome, at },
      }))
      .filter(({ record }) =>
        [record.tool, record.taskId, record.outcome].some((field) =>
          field.toLowerCase().includes(term)
        )
      );
    return {
      runId,
      rows: rows.slice(offset, offset + limit),
      total: rows.length,
      nextOffset: rows.length > offset + limit ? offset + limit : null,
    };
  }
  const database = join(dirname(path), "sentinel-adaptive.db");
  const page = querySentinelWorkerObservations(database, revision, {
    query,
    offset,
    allowedTaskIds: [...allowed],
    metadataOnly: true,
  });
  if (!page) return { runId, rows: [], nextOffset: null };
  if (typeof page === "string") return;
  const rows: Row[] = [];
  for (const item of page.observations.slice(0, limit)) {
    if (typeof item.id !== "string" || !allowed.has(item.id)) return;
    const json = querySentinelWorkerObservations(database, revision, {
      task: item.id,
      runId,
    });
    if (typeof json !== "string") return;
    const content = redactCredentialText(json);
    const contentDigest = createHash("sha256").update(content).digest("hex");
    rows.push({
      id: item.id,
      source: {
        name: "sentinel_worker_observation",
        taskId: item.id,
        args: { revision, task: item.id, offset: detailOffset },
      },
      contentDigest,
      contentLength: content.length,
      label: String(item.summary ?? item.kind),
      record: {
        task: item.id,
        kind: item.kind,
        nodeId: item.nodeId,
        sha256: contentDigest,
        offset: detailOffset,
        observationJson: content.slice(detailOffset, detailOffset + 1000),
        nextOffset: content.length > detailOffset + 1000
          ? detailOffset + 1000
          : null,
      },
    });
  }
  return {
    runId,
    rows,
    nextOffset: page.observations.length > limit || page.nextOffset !== null
      ? offset + rows.length
      : null,
  };
}

/** Include the exact records whose existence contributes to a count or continuation. */
function readWindow(
  baseDir: string,
  scope: Selection,
  kind: Kind,
  query: string,
  limit: number,
  detail: boolean,
  detailOffset: number,
  trafficFilters: TrafficFilters,
) {
  const page = readPage(
    baseDir,
    scope,
    kind,
    query,
    limit,
    detailOffset,
    trafficFilters,
  );
  if (!page) return;
  let witnesses: Row[] = [];
  const { total, ...fields } = page;
  // Bound source policy work per request. A larger collection remains navigable.
  const verifiedTotal = !detail && total !== undefined && total <= 20
    ? total
    : undefined;
  if (!detail && verifiedTotal !== undefined && total !== page.rows.length) {
    const full = readPage(
      baseDir,
      kind === "traffic"
        ? { id: scope.id, revision: scope.revision }
        : { ...scope, offset: 0 },
      kind,
      query,
      20,
      0,
      trafficFilters,
    );
    if (
      !full || full.runId !== page.runId || full.total !== verifiedTotal ||
      full.rows.length !== verifiedTotal
    ) return;
    witnesses = full.rows;
  } else if (!detail && (page.nextCursor || page.nextOffset != null)) {
    const continuation = page.nextCursor
      ? { ...scope, cursor: page.nextCursor }
      : { ...scope, offset: page.nextOffset! };
    const next = readPage(
      baseDir,
      continuation,
      kind,
      query,
      1,
      0,
      trafficFilters,
    );
    if (!next?.rows.length || next.runId !== page.runId) return;
    witnesses = next.rows;
  }
  const returned = new Set(
    page.rows.map((row) => fingerprintToolJson(row.source)),
  );
  return {
    ...fields,
    total: verifiedTotal,
    witnesses: witnesses.filter((row) =>
      !returned.has(fingerprintToolJson(row.source))
    ),
  };
}
export async function executeCaseEvidence(
  baseDir: string,
  args: Record<string, unknown>,
  context: OperatorRunToolContext | undefined,
  controller: Pick<OperatorRunController, "inspect">,
) {
  const {
    action,
    scopes,
    evidenceKind,
    query = "",
    limit = 1,
    digest,
    offset: detailOffset = 0,
  } = args;
  const detail = action === "case_evidence_detail";
  const trafficFilters = parseTrafficFilters(args.trafficFilters);
  const consoleEnvelope = context?.authorizeSentinelCaseRead !== undefined &&
    args.kind === "sentinel" && isSentinelCaseId(args.id) &&
    Number.isSafeInteger(args.revision);
  const authorize = context?.authorizeSentinelTraceRead;
  if (
    !context?.authenticatedOwnerSessionId || !context.isOwnerSourceCurrent ||
    !context.bindResponseSource || !authorize || !context.ceiling ||
    !trafficFilters ||
    (args.trafficFilters !== undefined && evidenceKind !== "traffic") ||
    typeof evidenceKind !== "string" ||
    !Object.hasOwn(nativeTools, evidenceKind) ||
    !Array.isArray(scopes) || scopes.length < 1 ||
    scopes.length > (detail ? 1 : 4) ||
    typeof query !== "string" || query.length > 128 || query.trim() !== query ||
    /[\p{Cc}\p{Cf}]/u.test(query) ||
    typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 ||
    limit > 3 ||
    (detail
      ? typeof digest !== "string" || !/^[a-f0-9]{64}$/.test(digest)
      : digest !== undefined) ||
    (args.offset !== undefined &&
      (!detail || evidenceKind !== "output" ||
        typeof detailOffset !== "number" ||
        !Number.isSafeInteger(detailOffset) || detailOffset < 0)) ||
    Object.keys(args).some((key) =>
      ![
        "action",
        "scopes",
        "evidenceKind",
        "query",
        "limit",
        "digest",
        "offset",
        "trafficFilters",
        ...(consoleEnvelope ? ["kind", "id", "revision"] : []),
      ].includes(key)
    )
  ) return unavailable;
  const kind = evidenceKind as Kind;

  const selected: Selection[] = [];
  for (const raw of scopes) {
    const scope = parseSelection(raw, kind);
    if (
      !scope ||
      selected.some((item) =>
        item.id === scope.id && item.revision === scope.revision
      )
    ) return unavailable;
    selected.push(scope);
  }
  const ceiling = context.ceiling;
  const classify = async (scope: Selection) => {
    if (
      context.isOwnerSourceCurrent?.() === false ||
      context.authorizeSentinelCaseRead?.(scope.id, scope.revision) === false
    ) return;
    const ref = { kind: "sentinel" as const, id: scope.id };
    const saved = await controller.inspect({
      ...ref,
      revision: scope.revision,
    });
    const current = await controller.inspect(ref);
    if (
      !saved || !current || saved.ref.revision !== scope.revision ||
      context.authorizeSentinelCaseRead?.(scope.id, scope.revision) === false
    ) return;
    const floor = maxClassification(
      "INTERNAL",
      maxClassification(
        saved.classification ?? "INTERNAL",
        current.classification ?? "INTERNAL",
      ),
    );
    return canFlowTo(floor, ceiling) ? floor : undefined;
  };
  const grants: {
    scope: Selection;
    classification: ClassificationLevel;
    source: Source;
    exact: { source: Source; response: string }[];
    page: NonNullable<ReturnType<typeof readWindow>>;
  }[] = [];
  const groups: Record<string, unknown>[] = [];
  let floor: ClassificationLevel = "INTERNAL";
  try {
    for (const scope of selected) {
      const classification = await classify(scope);
      if (!classification) return unavailable;
      const subject = { caseId: scope.id, revision: scope.revision };
      const { revision, offset = 0 } = scope;
      const source: Source = kind === "finding"
        ? {
          name: "operator_runs",
          args: {
            action: "finding_groups",
            scopes: [scope],
            limit,
            ...(query && { findingFilter: { query } }),
          },
        }
        : kind === "fact"
        ? {
          name: "operator_runs",
          args: {
            action: "facts",
            kind: "sentinel",
            id: scope.id,
            revision,
            offset,
            limit,
            ...(query && { query }),
          },
        }
        : kind === "traffic"
        ? {
          name: nativeTools[kind],
          args: {
            revision,
            limit,
            ...trafficFilters,
            ...(query && { metadataContains: query }),
            ...(scope.cursor && { cursor: scope.cursor }),
          },
        }
        : {
          name: nativeTools[kind],
          args: { revision, offset, query, ...(kind === "trace" && { limit }) },
        };
      if (
        !await authorize(
          subject,
          source.name,
          source.args,
          undefined,
          classification,
        )
      ) {
        return unavailable;
      }
      const page = readWindow(
        baseDir,
        scope,
        kind,
        query,
        limit,
        detail,
        Number(detailOffset),
        trafficFilters,
      );
      if (!page) return unavailable;
      const project = (row: Row) => {
        // Worker output pages all address the digest of the complete retained text.
        const identity = row.contentDigest ?? row.record;
        const receipt = fingerprintToolJson([
          scope.id,
          scope.revision,
          page.runId,
          kind,
          row.id,
          identity,
        ]);
        return {
          caseId: scope.id,
          revision: scope.revision,
          runId: page.runId,
          evidenceKind: kind,
          id: row.id,
          digest: receipt,
          ...(detail
            ? {
              record: JSON.parse(JSON.stringify(row.record, (_key, value) =>
                typeof value === "string"
                  ? redactCredentialText(value)
                  : value)),
            }
            : { snippet: redactCredentialText(row.label).slice(0, 160) }),
        };
      };
      const rows = page.rows.map(project);
      const group = detail ? rows.find((row) => row.digest === digest) : {
        caseId: scope.id,
        revision: scope.revision,
        matches: rows,
        ...(page.total !== undefined && { total: page.total }),
        ...(page.nextOffset !== undefined && { nextOffset: page.nextOffset }),
        ...(page.nextCursor !== undefined && { nextCursor: page.nextCursor }),
      };
      if (!group) return unavailable;
      const exact: { source: Source; response: string }[] = [];
      for (const row of [...page.rows, ...page.witnesses]) {
        const match = project(row);
        if (detail && match.digest !== digest) continue;
        if (
          detail && row.contentLength !== undefined &&
          Number(detailOffset) > row.contentLength
        ) return unavailable;
        const scoped = row.source.taskId
          ? { ...subject, taskId: row.source.taskId }
          : subject;
        const response = JSON.stringify({
          ...match,
          _classification: classification,
        });
        if (
          !await authorize(
            scoped,
            row.source.name,
            row.source.args,
            undefined,
            classification,
          ) ||
          !await authorize(
            scoped,
            row.source.name,
            row.source.args,
            response,
            classification,
          )
        ) return unavailable;
        exact.push({ source: row.source, response });
      }
      if (
        !await authorize(
          subject,
          source.name,
          source.args,
          JSON.stringify({ ...group, _classification: classification }),
          classification,
        )
      ) return unavailable;
      grants.push({ scope, classification, source, exact, page });
      groups.push(group);
      floor = maxClassification(floor, classification);
    }
    const current = () => {
      try {
        return context.isOwnerSourceCurrent?.() !== false &&
          grants.every(({ scope, page }) =>
            context.authorizeSentinelCaseRead?.(scope.id, scope.revision) !==
              false &&
            isDeepStrictEqual(
              page,
              readWindow(
                baseDir,
                scope,
                kind,
                query,
                limit,
                detail,
                Number(detailOffset),
                trafficFilters,
              ),
            )
          );
      } catch {
        return false;
      }
    };
    const reauthorize = async () => {
      try {
        for (
          const [index, { scope, classification, source, exact }] of grants
            .entries()
        ) {
          const subject = { caseId: scope.id, revision: scope.revision };
          if (
            await classify(scope) !== classification ||
            !await authorize(
              subject,
              source.name,
              source.args,
              undefined,
              classification,
            )
          ) return false;
          for (const entry of exact) {
            const { name, args, taskId } = entry.source;
            const scoped = taskId ? { ...subject, taskId } : subject;
            if (
              !await authorize(scoped, name, args, undefined, classification) ||
              !await authorize(
                scoped,
                name,
                args,
                entry.response,
                classification,
              )
            ) return false;
          }
          if (
            !await authorize(
              subject,
              source.name,
              source.args,
              JSON.stringify({
                ...groups[index],
                _classification: classification,
              }),
              classification,
            )
          ) return false;
        }
        for (const { scope, classification } of grants) {
          if (await classify(scope) !== classification) return false;
        }
        return current();
      } catch {
        return false;
      }
    };
    for (const { scope, classification } of grants) {
      if (await classify(scope) !== classification) return unavailable;
    }
    if (!current()) return unavailable;
    context.bindResponseSource?.(current, reauthorize);
    const projection = JSON.stringify({
      ...(detail ? { match: groups[0] } : { groups }),
      _classification: floor,
    });
    return projection.length <= 8000
      ? projection
      : "Error: Narrow the evidence page size.";
  } catch {
    return unavailable;
  }
}
