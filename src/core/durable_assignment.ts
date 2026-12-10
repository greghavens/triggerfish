/** @module core/durable_assignment */

/** Storage and identity primitives for durable assignment execution. */
/// <reference path="./sqlite_types.d.ts" />
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentTurnCheckpoint } from "./types/orchestrator.ts";

export function assignmentRecoveryKey(sessionId: string, executionId: string) {
  return createHash("sha256").update(JSON.stringify([sessionId, executionId]))
    .digest("hex");
}

interface CheckpointScope {
  readonly revision: string;
  readonly taskId: string;
  readonly evidenceRevision: number;
}

type Checkpoint = AgentTurnCheckpoint & {
  readonly controlClaimSha256?: string;
};
const checkpointVersion = 1;
const checkpointTtlMs = 24 * 60 * 60 * 1000;
const maxCheckpointBytes = 24 * 1024;

/** Use within the caller's transaction, after validating the assignment lease. */
export function createAssignmentCheckpointJournal(
  db: DatabaseSync,
  table: string,
  assignments: string,
  now = Date.now,
) {
  if (![table, assignments].every((name) => /^[a-z][a-z0-9_]*$/.test(name))) {
    throw new Error("Invalid assignment checkpoint table name");
  }
  const hasTable = () =>
    !!db.prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?",
    ).get(table);
  function encode(checkpoint: Checkpoint) {
    const encoded = JSON.stringify(checkpoint);
    return new TextEncoder().encode(encoded).length <= maxCheckpointBytes
      ? encoded
      : undefined;
  }

  return {
    hasTable,
    read(scope: CheckpointScope, promptSha256: string): Checkpoint | undefined {
      if (!hasTable()) return;
      const row = db.prepare(`SELECT checkpoint FROM ${table}
        WHERE revision = ? AND taskId = ? AND evidenceRevision = ?
          AND promptSha256 = ? AND expiresAt > ? AND version = ?`).get(
        scope.revision,
        scope.taskId,
        scope.evidenceRevision,
        promptSha256,
        now(),
        checkpointVersion,
      );
      return typeof row?.checkpoint === "string"
        ? JSON.parse(row.checkpoint)
        : undefined;
    },
    write(
      scope: CheckpointScope,
      promptSha256: string,
      checkpoint: Checkpoint,
    ) {
      const encoded = encode(checkpoint);
      if (!encoded || !/^[a-f0-9]{64}$/.test(promptSha256)) return false;
      db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        revision TEXT NOT NULL,
        taskId TEXT NOT NULL REFERENCES ${assignments}(id),
        evidenceRevision INTEGER NOT NULL,
        promptSha256 TEXT NOT NULL,
        expiresAt INTEGER NOT NULL,
        version INTEGER NOT NULL,
        checkpoint TEXT NOT NULL,
        PRIMARY KEY(revision, taskId, evidenceRevision)
      )`);
      const time = now();
      db.prepare(`DELETE FROM ${table} WHERE expiresAt <= ?`).run(time);
      db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(revision, taskId, evidenceRevision) DO UPDATE SET
          promptSha256 = excluded.promptSha256,
          expiresAt = excluded.expiresAt,
          version = excluded.version,
          checkpoint = excluded.checkpoint`).run(
        scope.revision,
        scope.taskId,
        scope.evidenceRevision,
        promptSha256,
        time + checkpointTtlMs,
        checkpointVersion,
        encoded,
      );
      return true;
    },
    replace(scope: CheckpointScope, checkpoint: Checkpoint) {
      const encoded = encode(checkpoint);
      if (!encoded || !hasTable()) return false;
      return db.prepare(`UPDATE ${table} SET checkpoint = ?
        WHERE revision = ? AND taskId = ? AND evidenceRevision = ? AND version = ?`)
        .run(
          encoded,
          scope.revision,
          scope.taskId,
          scope.evidenceRevision,
          checkpointVersion,
        )
        .changes === 1;
    },
    clear(revision: string, taskId: string) {
      if (hasTable()) {
        db.prepare(`DELETE FROM ${table} WHERE revision = ? AND taskId = ?`)
          .run(revision, taskId);
      }
    },
    retainRevision(revision: string) {
      if (hasTable()) {
        db.prepare(`DELETE FROM ${table} WHERE revision <> ?`).run(revision);
      }
    },
  };
}

/** Fence asynchronous control and persistence operations with the current lease. */
export function guardAssignmentExecution(
  signal: AbortSignal,
  isCurrent: () => boolean,
) {
  const active = () => !signal.aborted && isCurrent();
  function assertActive() {
    signal.throwIfAborted();
    if (!isCurrent()) throw new Error("The assignment is no longer active.");
  }

  return {
    async boundary<T>(
      apply: () => T | Promise<T>,
    ): Promise<T | { stop: true }> {
      if (!active()) return { stop: true };
      const decision = await apply();
      return active() ? decision : { stop: true };
    },
    async checkpoint(commit: () => void | Promise<void>): Promise<void> {
      assertActive();
      await commit();
      assertActive();
    },
  };
}

/** Lease persistence for an assignment queue. Call while holding its write transaction. */
export function createAssignmentLeaseJournal(
  db: DatabaseSync,
  leases: string,
  assignments: string,
) {
  if (![leases, assignments].every((name) => /^[a-z][a-z0-9_]*$/.test(name))) {
    throw new Error("Invalid assignment lease table name");
  }
  return {
    expire(revision: string, time: number) {
      return db.prepare(`UPDATE ${leases} SET token = NULL
        WHERE token IS NOT NULL AND availableAt <= ?
          AND taskId IN (SELECT id FROM ${assignments} WHERE revision = ?)
        RETURNING taskId, attempts`).all(time, revision);
    },
    claim(taskId: string, time: number, durationMs: number) {
      const token = crypto.randomUUID();
      const row = db.prepare(
        `INSERT INTO ${leases} (taskId, attempts, token, availableAt)
        VALUES (?, 1, ?, ?)
        ON CONFLICT(taskId) DO UPDATE SET attempts = attempts + 1,
          token = excluded.token, availableAt = excluded.availableAt
        WHERE ${leases}.availableAt <= ?
        RETURNING attempts`,
      ).get(taskId, token, time + durationMs, time);
      return row ? { token, attempts: Number(row.attempts) } : undefined;
    },
    ownedAttempt(
      revision: string,
      taskId: string,
      token: string,
      time: number,
    ) {
      const row = db.prepare(`SELECT lease.attempts FROM ${leases} AS lease
        JOIN ${assignments} AS task ON task.id = lease.taskId
        WHERE task.id = ? AND task.revision = ? AND lease.token = ?
          AND lease.availableAt > ?`).get(taskId, revision, token, time);
      return row ? Number(row.attempts) : undefined;
    },
    release(
      taskId: string,
      token: string,
      attempts: number,
      availableAt: number,
    ) {
      return db.prepare(
        `UPDATE ${leases} SET token = NULL, attempts = ?, availableAt = ?
        WHERE taskId = ? AND token = ?`,
      ).run(attempts, availableAt, taskId, token)
        .changes === 1;
    },
  };
}

export interface AssignmentControlReceipt {
  readonly requestId: string;
  readonly revision: string;
  readonly taskId: string;
  readonly action: "steer" | "stop";
  readonly note?: string;
  readonly requestedAt: string;
  readonly steeringId?: number;
}

type ControlRequest = Pick<
  AssignmentControlReceipt,
  "requestId" | "revision" | "taskId" | "action" | "note"
>;
type ControlRow = NonNullable<
  ReturnType<ReturnType<DatabaseSync["prepare"]>["get"]>
>;

function decodeAssignmentControl(row: ControlRow): AssignmentControlReceipt {
  return {
    requestId: String(row.requestId),
    revision: String(row.revision),
    taskId: String(row.taskId),
    action: row.action === "stop" ? "stop" : "steer",
    ...(typeof row.note === "string" && { note: row.note }),
    requestedAt: new Date(Number(row.requestedAt)).toISOString(),
    ...(row.action === "steer" && { steeringId: Number(row.id) }),
  };
}

/** Durable operator controls. Submission and delivery use the caller's lease transaction. */
export function createAssignmentControlJournal(
  db: DatabaseSync,
  table: string,
  assignments: string,
  assignmentKey = "id",
) {
  if (
    ![table, assignments, assignmentKey].every((name) =>
      /^[a-z][a-z0-9_]*$/.test(name)
    )
  ) {
    throw new Error("Invalid assignment control table name");
  }
  return {
    initialize() {
      db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
        id INTEGER PRIMARY KEY,
        requestId TEXT NOT NULL UNIQUE,
        revision TEXT NOT NULL,
        taskId TEXT NOT NULL REFERENCES ${assignments}(${assignmentKey}),
        action TEXT NOT NULL CHECK (action IN ('steer', 'stop')),
        note TEXT,
        requestedAt INTEGER NOT NULL,
        appliedAt INTEGER
      );
      CREATE INDEX IF NOT EXISTS ${table}_by_task
        ON ${table}(revision, taskId, action, id);`);
    },
    request<T>(
      input: ControlRequest,
      time: number,
      admit: () => T | undefined,
    ) {
      const { revision, taskId, action, note, requestId } = input;
      const getRequest = db.prepare(
        `SELECT * FROM ${table} WHERE requestId = ?`,
      );
      const existing = getRequest.get(requestId);
      if (existing) {
        return existing.revision === revision && existing.taskId === taskId &&
            existing.action === action && existing.note === (note ?? null)
          ? {
            receipt: decodeAssignmentControl(existing),
            created: false as const,
          }
          : undefined;
      }
      const rows = db.prepare(`SELECT action FROM ${table}
        WHERE revision = ? AND taskId = ?`).all(revision, taskId);
      if (
        rows.some((row) => row.action === "stop") ||
        (action === "steer" && rows.length >= 8)
      ) return;
      const admission = admit();
      if (admission === undefined) return;
      const row = db.prepare(`INSERT INTO ${table}
        (requestId, revision, taskId, action, note, requestedAt)
        VALUES (?, ?, ?, ?, ?, ?) RETURNING *`)
        .get(requestId, revision, taskId, action, note ?? null, time);
      return row &&
        {
          receipt: decodeAssignmentControl(row),
          created: true as const,
          admission,
        };
    },
    read(revision: string, taskId: string) {
      const rows = db.prepare(`SELECT * FROM ${table}
        WHERE revision = ? AND taskId = ? ORDER BY id`).all(revision, taskId);
      return {
        stopped: rows.some(({ action }) => action === "stop"),
        steering: rows.filter(({ action }) => action === "steer").map((
          row,
        ) => ({
          ...decodeAssignmentControl(row),
          ...(typeof row.appliedAt === "number" &&
            { appliedAt: new Date(row.appliedAt).toISOString() }),
        })),
      };
    },
    markSteeringApplied(
      revision: string,
      taskId: string,
      id: number,
      time: number,
    ) {
      return db.prepare(`UPDATE ${table} SET appliedAt = COALESCE(appliedAt, ?)
        WHERE id = ? AND revision = ? AND taskId = ? AND action = 'steer'`)
        .run(time, id, revision, taskId).changes === 1;
    },
  };
}
