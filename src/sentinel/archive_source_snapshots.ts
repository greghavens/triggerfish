/**
 * Retain only source snapshots cited by the archived case run.
 * @module
 */

import { DatabaseSync } from "node:sqlite";
import { join } from "@std/path";
import { readSentinelAssessmentRevision } from "./assessment_store.ts";
import {
  decodeSentinelSourceBundleEntry,
  encodeSentinelSourceBundleEntry,
  maxSentinelArchivedTopologyBytes,
  readArchivedSentinelSnapshot,
  sentinelArchivedAssessmentSourcesFile,
  sentinelArchivedFindingSourcesFile,
  sentinelArchivedPlannerSourcesFile,
  sentinelArchivedTopologyFile,
  sentinelArchivedTraceSourcesFile,
} from "./shared_inventory.ts";

const maxSources = 128;

function references(
  path: string,
  revisions: readonly number[],
  reviews: boolean,
) {
  const result = new Map<string, { caseId: string; digest: string }>();
  for (const revision of revisions) {
    const saved = readSentinelAssessmentRevision(path, revision);
    if (reviews) {
      for (const review of saved?.reviews ?? []) {
        for (const step of review.steps ?? []) {
          if (step.outcome !== "returned") continue;
          for (
            const { caseId, snapshotDigest: digest } of [
              ...(step.sourceSnapshots ?? []),
              ...(step.aliasMapping?.sources ?? []),
              ...(step.peerFinding?.mappingSources ?? []),
            ]
          ) {
            if (digest) {
              result.set(JSON.stringify([caseId, digest]), { caseId, digest });
            }
          }
        }
      }
      continue;
    }
    const graph = saved?.result.sharedGraph.snapshot;
    for (const node of graph?.nodes ?? []) {
      if (node.kind !== "evidence") continue;
      for (
        const { caseId, snapshotDigest: digest } of node.relationshipSources ??
          []
      ) {
        if (digest) {
          result.set(JSON.stringify([caseId, digest]), { caseId, digest });
        }
      }
    }
  }
  if (result.size > maxSources) {
    throw new Error("Too many archived assessment sources");
  }
  return result;
}

interface AdaptiveScope {
  readonly path: string;
  readonly runId: string;
  readonly revision: number;
  readonly source: "findings" | "worker_traces" | "planner_reads";
}

function adaptiveReferences(scope: AdaptiveScope) {
  const result = new Map<string, { caseId: string; digest: string }>();
  const db = new DatabaseSync(scope.path, { readOnly: true });
  try {
    db.exec("PRAGMA trusted_schema = OFF");
    if (
      !db.prepare(
        "SELECT 1 FROM sqlite_schema WHERE name = 'adaptive_evidence_revisions' AND type = 'table'",
      ).get() ||
      (scope.source === "planner_reads"
        ? !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE name = 'adaptive_model_reads' AND type = 'table'",
        ).get()
        : scope.source === "worker_traces"
        ? !db.prepare(
          "SELECT 1 FROM sqlite_schema WHERE name = 'adaptive_note_steps' AND type = 'table'",
        ).get()
        : !db.prepare(
          "SELECT 1 FROM pragma_table_info('adaptive_tasks') WHERE name = 'plannerRound'",
        ).get())
    ) return result;
    const hasInterruptedTraces = scope.source === "worker_traces" && db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE name = 'adaptive_archived_worker_traces' AND type = 'table'",
    ).get();
    const query = scope.source === "planner_reads"
      ? `
      SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
        json_extract(source.value, '$.snapshotDigest') AS digest
      FROM adaptive_model_reads AS trace,
        json_each(trace.plannerReads) AS step,
        json_each(json_array(
          json_extract(step.value, '$.sourceSnapshots'),
          json_extract(step.value, '$.aliasMapping.sources')
        )) AS citations,
        json_each(citations.value) AS source
      WHERE EXISTS (
        SELECT 1 FROM adaptive_evidence_revisions AS revision
        WHERE revision.goalId = ? AND revision.evidenceNumber <= ?
          AND (trace.identity = revision.revision OR
            substr(trace.identity, 1, length(revision.revision) + 1) = revision.revision || ':')
      )
        AND json_extract(step.value, '$.outcome') = 'returned'
        AND json_type(source.value, '$.snapshotDigest') = 'text'
      LIMIT ?
    `
      : scope.source === "worker_traces"
      ? `
      WITH retained_traces AS (
        SELECT note.revision, trace.steps
        FROM adaptive_notes AS note
        JOIN adaptive_note_steps AS trace ON trace.note_id = note.rowid
        WHERE note.taskId IS NOT NULL
        ${
        hasInterruptedTraces
          ? `
          UNION ALL
          SELECT revision, steps FROM adaptive_archived_worker_traces
        `
          : ""
      }
      )
      SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
        json_extract(source.value, '$.snapshotDigest') AS digest
      FROM adaptive_evidence_revisions AS revision
      JOIN retained_traces AS trace USING (revision),
        json_each(trace.steps) AS step,
        json_each(json_array(
          json_extract(step.value, '$.sourceSnapshots'),
          json_extract(step.value, '$.aliasMapping.sources'),
          json_extract(step.value, '$.peerFinding.mappingSources')
        )) AS citations,
        json_each(citations.value) AS source
      WHERE revision.goalId = ? AND revision.evidenceNumber <= ?
        AND json_extract(step.value, '$.outcome') = 'returned'
        AND json_type(source.value, '$.snapshotDigest') = 'text'
      LIMIT ?
    `
      : `
      SELECT DISTINCT json_extract(source.value, '$.caseId') AS caseId,
        json_extract(source.value, '$.snapshotDigest') AS digest
      FROM adaptive_evidence_revisions AS revision
      JOIN adaptive_tasks AS task USING (revision),
        json_each(task.plannerRound, '$.peerFindingCitations') AS citation,
        json_each(json_insert(
          COALESCE(json_extract(citation.value, '$.mappingSources'), '[]'),
          '$[#]',
          json_object(
            'caseId', json_extract(citation.value, '$.sourceCaseId'),
            'snapshotDigest', json_extract(citation.value, '$.snapshotDigest')
          )
        )) AS source
      WHERE revision.goalId = ? AND revision.evidenceNumber <= ?
      LIMIT ?
    `;
    const rows = db.prepare(query).all(
      scope.runId,
      scope.revision,
      maxSources + 1,
    );
    if (rows.length > maxSources) {
      throw new Error("Too many archived adaptive sources");
    }
    for (const { caseId, digest } of rows) {
      if (typeof caseId !== "string" || typeof digest !== "string") {
        throw new Error("Invalid archived adaptive source reference");
      }
      result.set(JSON.stringify([caseId, digest]), { caseId, digest });
    }
    return result;
  } finally {
    db.close();
  }
}

type SourceScope =
  | {
    kind: "topology" | "assessment_reviews";
    path: string;
    revisions: readonly number[];
  }
  | ({ kind: "adaptive" } & AdaptiveScope);

function citedSources(scope: SourceScope) {
  return scope.kind === "adaptive" ? adaptiveReferences(scope) : references(
    scope.path,
    scope.revisions,
    scope.kind === "assessment_reviews",
  );
}

export async function stageArchivedSourceSnapshots(
  baseDir: string,
  directory: string,
  livePath: string,
  scope: SourceScope,
) {
  const cited = citedSources(scope);
  if (!cited.size) return;
  const entries: string[] = [];
  const utf8 = new TextEncoder();
  let bytes = 2;
  for (const { caseId, digest } of cited.values()) {
    const snapshot = await readArchivedSentinelSnapshot(
      baseDir,
      caseId,
      digest,
      livePath,
    );
    const entry = encodeSentinelSourceBundleEntry(caseId, digest, snapshot);
    bytes += utf8.encode(entry).byteLength + (entries.length ? 1 : 0);
    if (bytes > maxSentinelArchivedTopologyBytes) {
      throw new Error("Archived source bundle exceeds its size limit");
    }
    entries.push(entry);
  }
  const name = scope.kind === "assessment_reviews"
    ? sentinelArchivedAssessmentSourcesFile
    : scope.kind === "adaptive"
    ? (scope.source === "worker_traces"
      ? sentinelArchivedTraceSourcesFile
      : scope.source === "planner_reads"
      ? sentinelArchivedPlannerSourcesFile
      : sentinelArchivedFindingSourcesFile)
    : sentinelArchivedTopologyFile;
  const sourcePath = join(directory, name);
  await Deno.writeTextFile(sourcePath, `[${entries.join(",")}]`, {
    mode: 0o600,
    createNew: true,
  });
  return { name, sourcePath };
}

export async function validateArchivedSourceSnapshots(
  sourcePath: string | undefined,
  scope: SourceScope,
) {
  const cited = citedSources(scope);
  if (sourcePath === undefined) {
    if (cited.size) throw new Error("Archived source bundle is missing");
    return;
  }
  if ((await Deno.stat(sourcePath)).size > maxSentinelArchivedTopologyBytes) {
    throw new Error("Archived source bundle exceeds its size limit");
  }
  const entries = JSON.parse(await Deno.readTextFile(sourcePath));
  if (!Array.isArray(entries) || entries.length !== cited.size) {
    throw new Error("Invalid archived source bundle");
  }
  for (const entry of entries) {
    if (
      !entry || !cited.delete(JSON.stringify([entry.caseId, entry.digest]))
    ) {
      throw new Error("Invalid archived source snapshot");
    }
    decodeSentinelSourceBundleEntry(entry, entry.digest);
  }
}
