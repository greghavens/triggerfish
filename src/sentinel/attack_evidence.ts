/**
 * Digest-addressed evidence for active Sentinel attack tools.
 * @module
 */

import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { redactCredentialText } from "../core/logger/redactor.ts";

export const sentinelAttackEvidenceKinds = [
  "http_exchange",
  "command",
  "tls",
  "dns",
  "port_scan",
  "raw_probe",
  "crawl",
  "content_discovery",
  "auth_test",
  "technique",
  "cloud",
  "identity",
  "email",
  "oast",
  "plugin",
  "comparison",
] as const;
export type SentinelAttackEvidenceKind =
  typeof sentinelAttackEvidenceKinds[number];

export interface SentinelAttackEvidence {
  readonly id: string;
  readonly caseId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly targetId: string;
  readonly kind: SentinelAttackEvidenceKind;
  readonly title: string;
  readonly summary: string;
  /** SHA-256 of the exact stored body. */
  readonly sha256: string;
  readonly bytes: number;
  readonly preview: string;
  readonly createdAt: string;
  readonly requestId: string;
  /** Small, queryable fields that do not duplicate the stored body. */
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

interface AttackEvidenceState {
  readonly version: 1;
  readonly evidence: readonly SentinelAttackEvidence[];
}

const EMPTY: AttackEvidenceState = { version: 1, evidence: [] };
const MAX_RECORDS = 4096;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_PREVIEW_CHARS = 2048;
const MAX_SUMMARY_CHARS = 4096;

const idPattern = /^sentinel-evidence:[a-f0-9]{64}$/;
const digestPattern = /^[a-f0-9]{64}$/;

function storePath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-attack-evidence.json");
}

function blobDirectory(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-attack-blobs");
}

function digest(value: string | Uint8Array) {
  return createHash("sha256").update(value).digest("hex");
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit &&
    value.isWellFormed() && !value.includes("\0") &&
    redactCredentialText(value) === value;
}

function validRecord(record: SentinelAttackEvidence | null) {
  return !!record && idPattern.test(record.id) &&
    digestPattern.test(record.sha256) &&
    [
      record.caseId,
      record.runId,
      record.targetId,
      record.title,
      record.summary,
      record.preview,
      record.createdAt,
      record.requestId,
    ].every((field) => typeof field === "string") &&
    Number.isSafeInteger(record.evidenceRevision) &&
    record.evidenceRevision >= 1 &&
    Number.isSafeInteger(record.bytes) && record.bytes >= 0 &&
    sentinelAttackEvidenceKinds.includes(record.kind) &&
    record.metadata !== null && typeof record.metadata === "object" &&
    !Array.isArray(record.metadata);
}

function readState(snapshotPath: string): AttackEvidenceState {
  let contents: string;
  try {
    contents = Deno.readTextFileSync(storePath(snapshotPath));
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return EMPTY;
    throw error;
  }
  const parsed = JSON.parse(contents);
  if (
    parsed?.version !== 1 || !Array.isArray(parsed.evidence) ||
    !parsed.evidence.every(validRecord)
  ) throw new Error("Invalid Sentinel evidence index.");
  return parsed;
}

function atomicWrite(path: string, bytes: Uint8Array) {
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    Deno.writeFileSync(temporary, bytes, { mode: 0o600, createNew: true });
    Deno.renameSync(temporary, path);
  } catch (error) {
    try {
      Deno.removeSync(temporary);
    } catch (cleanupError) {
      if (!(cleanupError instanceof Deno.errors.NotFound)) throw cleanupError;
    }
    throw error;
  }
}

function boundedBytes(body: string) {
  const buffer = new Uint8Array(Math.min(MAX_BODY_BYTES, body.length * 3));
  const { written } = new TextEncoder().encodeInto(body, buffer);
  return buffer.subarray(0, written);
}

function readBlob(snapshotPath: string, hash: string) {
  if (!digestPattern.test(hash)) return;
  try {
    const bytes = Deno.readFileSync(join(blobDirectory(snapshotPath), hash));
    if (digest(bytes) !== hash) return;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return;
  }
}

/** Record one bounded result and make its exact body addressable by digest. */
export function recordSentinelAttackEvidence(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly evidenceRevision: number;
    readonly targetId: string;
    readonly kind: SentinelAttackEvidenceKind;
    readonly title: string;
    readonly summary: string;
    readonly body: string;
    readonly requestId: string;
    readonly metadata?: Readonly<
      Record<string, string | number | boolean>
    >;
  },
): SentinelAttackEvidence | undefined {
  if (
    !text(input.caseId, 512) || !text(input.runId, 256) ||
    !Number.isSafeInteger(input.evidenceRevision) ||
    input.evidenceRevision < 1 || !text(input.targetId, 4096) ||
    !sentinelAttackEvidenceKinds.includes(input.kind) ||
    !text(input.title, 256) || !text(input.summary, MAX_SUMMARY_CHARS) ||
    typeof input.body !== "string" || !input.body.length ||
    !text(input.requestId, 128) ||
    (input.metadata && Object.keys(input.metadata).length > 24) ||
    (input.metadata &&
      Object.entries(input.metadata).some(([key, value]) =>
        !/^[a-z][a-z0-9_]{0,63}$/.test(key) ||
        !(typeof value === "boolean" ||
          (typeof value === "number" && Number.isFinite(value)) ||
          (typeof value === "string" && value.length <= 512 &&
            redactCredentialText(value) === value))
      ))
  ) return;

  Deno.mkdirSync(dirname(snapshotPath), { recursive: true, mode: 0o700 });
  const index = storePath(snapshotPath);
  using lock = Deno.openSync(`${index}.lock`, {
    create: true,
    write: true,
    mode: 0o600,
  });
  lock.lockSync(true);
  const state = readState(snapshotPath);
  const existing = state.evidence.find((record) =>
    record.caseId === input.caseId && record.runId === input.runId &&
    record.requestId === input.requestId
  );
  if (existing) {
    if (readBlob(snapshotPath, existing.sha256) === undefined) {
      throw new Error("Stored Sentinel evidence is missing or corrupt.");
    }
    return existing;
  }
  if (state.evidence.length >= MAX_RECORDS) return;

  const bytes = boundedBytes(input.body);
  const hash = digest(bytes);
  const record: SentinelAttackEvidence = {
    id: `sentinel-evidence:${
      digest(JSON.stringify([input.caseId, input.runId, input.requestId]))
    }`,
    caseId: input.caseId,
    runId: input.runId,
    evidenceRevision: input.evidenceRevision,
    targetId: input.targetId,
    kind: input.kind,
    title: input.title,
    summary: input.summary,
    sha256: hash,
    bytes: bytes.length,
    preview: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes).slice(
      0,
      MAX_PREVIEW_CHARS,
    ),
    createdAt: new Date().toISOString(),
    requestId: input.requestId,
    metadata: { ...(input.metadata ?? {}) },
  };
  const directory = blobDirectory(snapshotPath);
  Deno.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const blobPath = join(directory, hash);
  let created = false;
  try {
    if (digest(Deno.readFileSync(blobPath)) !== hash) {
      throw new Error("Stored Sentinel evidence is corrupt.");
    }
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
    atomicWrite(blobPath, bytes);
    created = true;
  }
  try {
    const next = { ...state, evidence: [...state.evidence, record] };
    atomicWrite(index, new TextEncoder().encode(JSON.stringify(next)));
  } catch (error) {
    if (created && !state.evidence.some((entry) => entry.sha256 === hash)) {
      Deno.removeSync(blobPath);
    }
    throw error;
  }
  return record;
}

export function readSentinelAttackEvidence(
  snapshotPath: string,
  id: string,
) {
  if (!idPattern.test(id)) return;
  return readState(snapshotPath).evidence.find((record) => record.id === id);
}

export function readSentinelAttackEvidenceBody(
  snapshotPath: string,
  record: Pick<SentinelAttackEvidence, "sha256">,
) {
  return readBlob(snapshotPath, record.sha256);
}

export function listSentinelAttackEvidence(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly targetId?: string;
    readonly kind?: SentinelAttackEvidenceKind;
    readonly limit?: number;
    readonly offset?: number;
  },
) {
  const offset = input.offset ?? 0;
  const limit = input.limit ?? 20;
  return readState(snapshotPath).evidence
    .filter((record) =>
      record.caseId === input.caseId && record.runId === input.runId &&
      (input.targetId === undefined || record.targetId === input.targetId) &&
      (input.kind === undefined || record.kind === input.kind)
    )
    .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
    .slice(offset, offset + limit);
}

/** Read exact evidence records, preserving the order requested. */
export function readSentinelAttackEvidenceByIds(
  snapshotPath: string,
  caseId: string,
  runId: string,
  ids: readonly string[],
) {
  const all = readState(snapshotPath).evidence;
  const byId = new Map(all.map((record) => [record.id, record]));
  return ids.flatMap((id) => {
    const record = byId.get(id);
    return record && record.caseId === caseId && record.runId === runId
      ? [record]
      : [];
  });
}
