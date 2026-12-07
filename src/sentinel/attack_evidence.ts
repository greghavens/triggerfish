/** Digest-addressed evidence for active Sentinel attack tools. */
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

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function text(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit &&
    value.isWellFormed() && !value.includes("\0") &&
    redactCredentialText(value) === value;
}

function readState(snapshotPath: string): AttackEvidenceState {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(storePath(snapshotPath)));
    if (
      !parsed || parsed.version !== 1 || !Array.isArray(parsed.evidence)
    ) return EMPTY;
    return parsed as AttackEvidenceState;
  } catch {
    return EMPTY;
  }
}

function writeState(snapshotPath: string, state: AttackEvidenceState) {
  const target = storePath(snapshotPath);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  Deno.renameSync(temporary, target);
}

function update<T>(
  snapshotPath: string,
  operation: (state: AttackEvidenceState) => {
    readonly state: AttackEvidenceState;
    readonly value: T;
  },
) {
  const next = operation(readState(snapshotPath));
  writeState(snapshotPath, next.state);
  return next.value;
}

function boundedBody(body: string) {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length <= MAX_BODY_BYTES) return body;
  return body.slice(0, MAX_BODY_BYTES);
}

function writeBlob(snapshotPath: string, body: string) {
  const hash = digest(body);
  const directory = blobDirectory(snapshotPath);
  Deno.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, hash);
  try {
    Deno.lstatSync(path);
  } catch {
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    Deno.writeTextFileSync(temporary, body, { mode: 0o600 });
    Deno.renameSync(temporary, path);
  }
  return { hash, bytes: new TextEncoder().encode(body).length };
}

function readBlob(snapshotPath: string, hash: string) {
  if (!digestPattern.test(hash)) return;
  try {
    return Deno.readTextFileSync(join(blobDirectory(snapshotPath), hash));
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

  const body = boundedBody(input.body);
  const stored = writeBlob(snapshotPath, body);
  return update(snapshotPath, (state) => {
    const existing = state.evidence.find((record) =>
      record.requestId === input.requestId
    );
    if (existing) return { state, value: existing };
    if (state.evidence.length >= MAX_RECORDS) {
      return { state, value: undefined };
    }
    const record: SentinelAttackEvidence = {
      id: `sentinel-evidence:${digest(input.requestId)}`,
      caseId: input.caseId,
      runId: input.runId,
      evidenceRevision: input.evidenceRevision,
      targetId: input.targetId,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      sha256: stored.hash,
      bytes: stored.bytes,
      preview: body.slice(0, MAX_PREVIEW_CHARS),
      createdAt: new Date().toISOString(),
      requestId: input.requestId,
      metadata: { ...(input.metadata ?? {}) },
    };
    return {
      state: { ...state, evidence: [...state.evidence, record] },
      value: record,
    };
  });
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
