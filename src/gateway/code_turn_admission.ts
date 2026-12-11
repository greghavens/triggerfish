/** Durable prompt admission scoped to one classified coding workspace. @module */

import { conversationPromptQueue } from "../core/conversation/prompt_queue.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import type { CodePromptReceipt } from "../core/types/chat_event.ts";
import { retryStorageCleanup } from "./storage_cleanup.ts";

/** Preserve the hand-off identity while making a withdrawn steer terminal. */
export function stoppedSteerReceipt(receipt: { readonly session: string }) {
  return JSON.stringify({ ...receipt, outcome: "stopped", cancelled: true });
}

export interface CodeTurnSnapshotEvidence {
  readonly recoverySnapshot?: string;
  readonly originalSnapshot?: string;
}

export function createCodeTurnAdmission(storage: StorageProvider) {
  const active = new Set<string>();
  // Steering hand-offs a running turn in this process still holds. After a
  // restart none are held, so a pending one is known undelivered.
  const steering = new Set<string>();
  const key = (scope: string, requestId: string) =>
    "coding-request:" + scope + requestId;

  type StoredReceipt = CodePromptReceipt & CodeTurnSnapshotEvidence & {
    readonly queued?: true;
    readonly retryable?: true;
    readonly cancelled?: true;
    /** A queued prompt handed to a running turn as steering, never its own turn. */
    readonly steered?: true;
    readonly version?: number;
  };
  // `retryable` is the durable proof that the claimed queued prompt never
  // reached execution; it is only written for queued receipts.
  const unstarted = (receipt: StoredReceipt) =>
    !receipt.cancelled && !receipt.steered && (receipt.outcome === "pending" ||
      ((receipt.outcome === "failed" || receipt.outcome === "interrupted") &&
        receipt.retryable === true));
  const control = (pointer: string, session: string, queued: boolean) => ({
    save: (
      outcome: CodePromptReceipt["outcome"],
      snapshot?: string,
      retryable = false,
      evidence?: CodeTurnSnapshotEvidence,
    ) =>
      retryStorageCleanup(() =>
        storage.set(
          pointer,
          JSON.stringify({
            session,
            outcome,
            snapshot,
            recoverySnapshot: evidence?.recoverySnapshot,
            originalSnapshot: evidence?.originalSnapshot,
            ...(queued && { queued: true }),
            ...(queued &&
              (outcome === "failed" || outcome === "interrupted") &&
              retryable && { retryable: true }),
          }),
        )
      ),
    release: () => active.delete(pointer),
  });
  return {
    async purge(scope: string) {
      for (const id of await storage.list("coding-request:" + scope)) {
        await storage.delete(id);
      }
    },
    async discardDeletedSession(scope: string, session: string) {
      for (const pointer of await storage.list("coding-request:" + scope)) {
        const raw = await storage.get(pointer);
        if (!raw || (JSON.parse(raw) as StoredReceipt).session !== session) continue;
        // Retain the request identity so a reconnect cannot replay a deleted turn.
        const stopped = JSON.stringify({ session, outcome: "stopped", cancelled: true });
        if (raw !== stopped && !await storage.compareAndSet?.(pointer, raw, stopped)) {
          throw Error("A deleted Code request receipt changed.");
        }
      }
    },
    isActive(scope: string, requestId: string) {
      return active.has(key(scope, requestId));
    },
    /**
     * Settle one session's pending or running receipts that no execution in
     * this process owns (for example after a restart) as interrupted. A
     * pending queued receipt never saved `running`, so it keeps its proof
     * that execution was not reached. Owned receipts and checkpoints are left
     * untouched; a continuation still resumes an interrupted receipt.
     */
    async recover(scope: string, session: string) {
      for (const pointer of await storage.list("coding-request:" + scope)) {
        if (active.has(pointer)) continue;
        active.add(pointer);
        try {
          const raw = await storage.get(pointer);
          if (raw === null) continue;
          const receipt = JSON.parse(raw) as StoredReceipt;
          if (
            receipt.session !== session || steering.has(pointer) ||
            (receipt.outcome !== "pending" && receipt.outcome !== "running")
          ) continue;
          if (receipt.steered) {
            if (receipt.outcome !== "pending") continue;
            const channel = scope + session;
            const id = pointer.slice(key(scope, "").length);
            const queue = conversationPromptQueue(storage);
            const waiting = (await queue.list(channel)).some((item) => item.id === id);
            if (receipt.cancelled && waiting) await queue.cancel(channel, id);
            // An unowned steer with an intact queued entry can return to normal
            // admission. If the entry was withdrawn, retain a terminal tombstone.
            if (waiting && !receipt.cancelled) {
              await storage.compareAndSetBatch?.([{ key: pointer, expected: raw, value: null }]);
            } else {
              await storage.compareAndSet?.(pointer, raw, stoppedSteerReceipt(receipt));
            }
            continue;
          }
          const { retryable: _retryable, ...rest } = receipt;
          await storage.compareAndSet?.(
            pointer,
            raw,
            JSON.stringify({
              ...rest,
              outcome: "interrupted",
              ...(receipt.queued && receipt.outcome === "pending" &&
                { retryable: true }),
            }),
          );
        } finally {
          active.delete(pointer);
        }
      }
    },
    /**
     * Durably record that one unadmitted queued prompt, at this exact version,
     * is handed to a running turn of `session` as steering. The entry stays
     * queued until a model boundary consumes it with this receipt.
     */
    async steer(
      scope: string,
      requestId: string,
      session: string,
      version: number,
    ) {
      const pointer = key(scope, requestId);
      if (!storage.compareAndSet) {
        throw Error("Atomic coding prompt storage is unavailable.");
      }
      if (active.has(pointer) || steering.has(pointer)) return false;
      steering.add(pointer);
      let held = false;
      const value = JSON.stringify({
        session,
        outcome: "pending",
        queued: true,
        steered: true,
        version,
      } satisfies StoredReceipt);
      try {
        try {
          held = await storage.compareAndSet(pointer, null, value);
        } catch (error) {
          // A lost acknowledgment: the stored receipt shows the write
          // committed. Otherwise the outcome is unknown and nothing here holds
          // it; queue recovery returns any committed hand-off to the queue.
          if (await storage.get(pointer).catch(() => null) !== value) {
            throw error;
          }
          held = true;
        }
        return held;
      } finally {
        if (!held) steering.delete(pointer);
      }
    },
    isSteering(scope: string, requestId: string) {
      return steering.has(key(scope, requestId));
    },
    /** The running turn no longer holds this hand-off. */
    endSteer(scope: string, requestId: string) {
      steering.delete(key(scope, requestId));
    },
    async isUnstarted(scope: string, requestId: string) {
      const pointer = key(scope, requestId);
      const raw = await storage.get(pointer);
      return !active.has(pointer) && raw !== null &&
        unstarted(JSON.parse(raw) as StoredReceipt);
    },
    async resume(scope: string, requestId: string, session: string) {
      const pointer = key(scope, requestId);
      if (active.has(pointer)) return;
      active.add(pointer);
      let claimed = false;
      try {
        const raw = await storage.get(pointer);
        if (!raw) return;
        const receipt = JSON.parse(raw) as StoredReceipt;
        if (
          receipt.session !== session || receipt.cancelled ||
          (receipt.outcome !== "running" && receipt.outcome !== "interrupted")
        ) return;
        claimed = await storage.compareAndSet?.(
          pointer,
          raw,
          JSON.stringify({
            ...receipt,
            outcome: "running",
          }),
        ) === true;
        if (claimed) return control(pointer, session, receipt.queued === true);
      } finally {
        if (!claimed) active.delete(pointer);
      }
    },
    async canResume(scope: string, requestId: string, session: string) {
      const pointer = key(scope, requestId);
      const raw = await storage.get(pointer);
      if (!raw || active.has(pointer)) return false;
      const receipt = JSON.parse(raw) as StoredReceipt;
      return receipt.session === session && !receipt.cancelled &&
        (receipt.outcome === "running" || receipt.outcome === "interrupted");
    },
    async cancelQueued(scope: string, requestId: string, session: string) {
      const pointer = key(scope, requestId);
      if (active.has(pointer)) return false;
      const raw = await storage.get(pointer);
      if (raw === null) return true;
      const receipt = JSON.parse(raw) as StoredReceipt;
      if (!receipt.queued || receipt.session !== session) return false;
      if (receipt.outcome === "completed" || receipt.outcome === "stopped") {
        return true;
      }
      if (active.has(pointer)) return false;
      return await storage.compareAndSet?.(
        pointer,
        raw,
        receipt.steered && receipt.outcome === "pending"
          ? stoppedSteerReceipt(receipt)
          : JSON.stringify({ ...receipt, cancelled: true }),
      ) === true;
    },
    async wasQueued(scope: string, requestId: string) {
      const raw = await storage.get(key(scope, requestId));
      return raw !== null && (JSON.parse(raw) as StoredReceipt).queued === true;
    },
    async snapshotEvidence(
      scope: string,
      requestId: string,
      session: string,
    ): Promise<CodeTurnSnapshotEvidence | undefined> {
      const raw = await storage.get(key(scope, requestId));
      if (!raw) return;
      const receipt = JSON.parse(raw) as StoredReceipt;
      if (receipt.session !== session) return;
      const { recoverySnapshot, originalSnapshot } = receipt;
      if (recoverySnapshot || originalSnapshot) {
        return { recoverySnapshot, originalSnapshot };
      }
    },
    async read(
      scope: string,
      requestId: string,
    ): Promise<CodePromptReceipt | null> {
      const pointer = key(scope, requestId);
      const raw = await storage.get(pointer);
      if (raw === null) return null;
      const {
        queued: _queued,
        retryable: _retryable,
        cancelled: _cancelled,
        steered: _steered,
        version: _version,
        recoverySnapshot: _recoverySnapshot,
        originalSnapshot: _originalSnapshot,
        ...receipt
      } = JSON.parse(
        raw,
      ) as StoredReceipt;
      return (receipt.outcome === "pending" || receipt.outcome === "running") &&
          !active.has(pointer) && !steering.has(pointer)
        ? { ...receipt, outcome: "interrupted" }
        : receipt;
    },
    async claim(
      scope: string,
      requestId: string,
      session: string,
      queued = false,
    ) {
      const pointer = key(scope, requestId);
      if (!storage.compareAndSet) {
        throw Error("Atomic coding prompt storage is unavailable.");
      }
      if (active.has(pointer)) return;
      active.add(pointer);
      let claimed = false;
      try {
        const previous = queued ? await storage.get(pointer) : null;
        if (previous !== null) {
          const receipt = JSON.parse(previous) as StoredReceipt;
          if (
            !receipt.queued || receipt.session !== session ||
            !unstarted(receipt)
          ) return;
        }
        const pending: StoredReceipt = {
          session,
          outcome: "pending",
          ...(queued && { queued: true }),
        };
        claimed = await storage.compareAndSet(
          pointer,
          previous,
          JSON.stringify(pending),
        );
        if (!claimed) return;
        return control(pointer, session, queued);
      } finally {
        if (!claimed) active.delete(pointer);
      }
    },
  };
}
