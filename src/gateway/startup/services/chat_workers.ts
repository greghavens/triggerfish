/** @module gateway/startup/services/chat_workers */

import type { MessageStore } from "../../../core/conversation/mod.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import {
  canFlowTo,
  parseClassification,
} from "../../../core/types/classification.ts";
import type { WorkerBoundary } from "../../../core/types/orchestrator.ts";
import type { ToolDefinition } from "../../../core/types/tool.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import { createLogger } from "../../../core/logger/mod.ts";

const prefix = "tidepool:worker:";
const log = createLogger("chat-workers");
export const backgroundAgent: ToolDefinition = {
  name: "background_agent",
  description:
    "When the user requests delegation, start a workspace or Canvas assignment in the background. Include the task, constraints and relevant output IDs. The result returns to this chat automatically. Use status, steer, cancel or result on this chat's workers. A steering note redirects an existing assignment.",
  parameters: {
    action: {
      type: "string",
      required: true,
      enum: ["start", "status", "steer", "cancel", "result"],
      description:
        "Worker operation. Status without an ID lists this chat's workers.",
    },
    id: { type: "string", description: "Worker ID returned by start." },
    task: {
      type: "string",
      description: "Self-contained assignment for start.",
    },
    note: { type: "string", description: "Revised instructions for steer." },
  },
};

export interface WorkerScope {
  chatId: string;
  jailed?: true;
  contextId: string;
  anchor: string;
  classification: ClassificationLevel;
  profile?: { id: string; version: number } | null;
}
export interface ChatWorker extends WorkerScope {
  id: string;
  task: string;
  status: "running" | "completed" | "failed" | "cancelled";
  result?: string;
  delivered?: boolean;
  changes?: string[];
}

export function workerReport(job: ChatWorker) {
  return `Background worker ${job.id} ${job.status}.\n${job.result ?? ""}`;
}

/** Called under the parent's turn lock, before requesting a follow-up from the model. */
export async function acceptWorkerReport(
  store: MessageStore,
  sessionId: string,
  job: ChatWorker,
  classification: ClassificationLevel,
) {
  const rows = await store.loadSession(sessionId);
  if (!rows.some((row) => row.message_id === job.anchor)) return;
  const accepted = rows.find((row) => row.workerResultId === job.id);
  if (accepted) {
    return rows.at(-1)?.message_id === accepted.message_id
      ? accepted.message_id
      : undefined;
  }
  const saved = await store.append({
    session_id: sessionId,
    role: "assistant",
    content: workerReport(job),
    workerResultId: job.id,
    classification,
  });
  return saved.message_id;
}

type Execute = (
  job: ChatWorker,
  signal: AbortSignal,
  boundary: WorkerBoundary,
  recordChange: (description: string) => Promise<void>,
) => Promise<string>;

/** Each chat context owns its workers independently of tabs and foreground turns. */
export function createChatWorkers(
  storage: StorageProvider,
  execute: Execute,
  deliver: (job: ChatWorker) => Promise<void>,
  jailStorage?: (chatId: string) => StorageProvider,
) {
  const live = new Map<
    string,
    { anchor: string; controller: AbortController; notes: string[]; done: Promise<void> }
  >();
  const key = (job: ChatWorker) => prefix + job.contextId + ":" + job.id;
  function storeFor(scope: WorkerScope) {
    if (!scope.jailed) return storage;
    if (!jailStorage) throw Error("Worker memory storage is unavailable.");
    return jailStorage(scope.chatId);
  }
  const save = (store: StorageProvider, job: ChatWorker) => store.set(key(job), JSON.stringify(job));
  async function readJob(k: string, store: StorageProvider): Promise<ChatWorker | undefined> {
    const raw = await store.get(k);
    if (raw === null) return;
    try {
      const job = JSON.parse(raw);
      if (
        job && typeof job.id === "string" &&
        typeof job.contextId === "string" &&
        key(job) === k && typeof job.anchor === "string" &&
        typeof job.chatId === "string" &&
        typeof job.task === "string" &&
        parseClassification(job.classification).ok &&
        ["running", "completed", "cancelled", "failed"].includes(job.status) &&
        (job.profile == null ||
          (typeof job.profile.id === "string" &&
            Number.isSafeInteger(job.profile.version))) &&
        (job.delivered === undefined || typeof job.delivered === "boolean") &&
        (job.result === undefined || typeof job.result === "string") &&
        (job.changes === undefined ||
          (Array.isArray(job.changes) &&
            job.changes.every((v: unknown) => typeof v === "string")))
      ) {
        return job;
      }
    } catch {
      // Older or damaged records must not prevent other workers from recovering.
    }
    log.warn("Skipping invalid chat worker record", {
      operation: "read_worker",
    });
  }
  function appendChanges(job: ChatWorker) {
    if (job.changes?.length) {
      job.result += "\nChanges already applied:\n" +
        job.changes.map((change) => "- " + change).join("\n");
    }
  }
  async function retry<T>(operation: string, action: () => Promise<T>) {
    let delay = 250;
    for (;;) {
      try {
        return await action();
      } catch (error) {
        log.warn("Worker operation will retry", { operation, error });
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 30000);
      }
    }
  }
  async function notify(store: StorageProvider, job: ChatWorker) {
    await retry("deliver_result", async () => {
      if (!await store.get(key(job))) return;
      await deliver(job);
      await navigator.locks.request(key(job), async () => {
        if (await store.get(key(job))) await save(store, { ...job, delivered: true });
      });
    });
  }
  async function finish(
    store: StorageProvider,
    job: ChatWorker,
    controller: AbortController,
    notes: string[],
  ) {
    try {
      job.result = await execute(job, controller.signal, (phase) => ({
        stop: controller.signal.aborted || undefined,
        parentInstructions: phase === "before_tool"
          ? notes.slice()
          : notes.splice(0),
      }), async (description) => {
        (job.changes ??= []).push(description);
        await save(store, job);
      });
      job.status = "completed";
    } catch {
      job.status = "failed";
      job.result = "The worker could not complete the assignment.";
    }
    if (controller.signal.aborted) {
      job.status = "cancelled";
      job.result = "The assignment was cancelled.";
    }
    if (notes.length) {
      job.result += `\nUnapplied steering notes (${notes.length}):\n` +
        notes.map((note) => "- " + note).join("\n");
    }
    if (job.status !== "completed") appendChanges(job);
    // Retry the terminal write before notifying the parent. The running marker
    // remains recoverable across process restarts until this succeeds.
    await retry("persist_result", () => save(store, job));
  }
  async function recover() {
    const store = storage;
    for (const k of await retry("list_workers", () => store.list(prefix))) {
      const job = await retry("read_worker", () => readJob(k, storage));
      if (!job || job.delivered) continue;
      if (job.status === "running") {
        job.status = "failed";
        job.result = "The gateway restarted before the worker finished.";
        appendChanges(job);
        await retry("persist_restart", () => save(store, job));
      }
      void notify(store, job).catch((err) =>
        log.error("Worker result recovery failed", err)
      );
    }
  }
  const ready = recover();
  void ready.catch((err) => log.error("Worker recovery failed", err));
  return {
    async control(
      scope: WorkerScope,
      args: Record<string, unknown>,
      current: () => boolean,
      retained?: ReadonlySet<string>,
    ) {
      await ready;
      if (!current()) return "Error: Chat changed.";
      const { action, id, task, note } = args;
      const store = storeFor(scope);
      const base = prefix + scope.contextId + ":";
      if (action === "start") {
        if (typeof task !== "string" || !task.trim() || task.length > 16000) {
          return "Error: Supply a task up to 16000 characters.";
        }
        const job: ChatWorker = {
          ...scope,
          id: crypto.randomUUID(),
          task,
          status: "running",
        };
        await save(store, job);
        const controller = new AbortController();
        if (!current()) controller.abort();
        const notes: string[] = [];
        // stopContext waits for all side effects of execution, including the
        // final job write. Delivery may itself be waiting on the parent lock.
        const done = Promise.resolve().then(() => finish(store, job, controller, notes))
          .finally(() => live.delete(key(job)));
        void done.then(() => notify(store, job)).catch((err) => log.error("Worker result delivery failed", err));
        live.set(key(job), { anchor: job.anchor, controller, notes, done });
        return JSON.stringify({ id: job.id, status: job.status });
      }
      const read = async (k: string): Promise<ChatWorker | undefined> => {
        const job = await readJob(k, store);
        return job?.chatId === scope.chatId &&
            job.profile?.id === scope.profile?.id &&
            job.profile?.version === scope.profile?.version &&
            (!retained || retained.has(job.anchor)) &&
            canFlowTo(job.classification, scope.classification)
          ? job
          : undefined;
      };
      if (action === "status" && !id) {
        const jobs = await Promise.all((await store.list(base)).map(read));
        if (!current()) return "Error: Chat changed.";
        return JSON.stringify(
          jobs.flatMap((j) =>
            j ? [{ id: j.id, task: j.task, status: j.status }] : []
          ),
        );
      }
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) {
        return "Error: Choose a worker from this chat.";
      }
      const job = await read(base + id);
      if (!job || !current()) return "Error: Worker unavailable in this chat.";
      if (action === "status" || action === "result") {
        return JSON.stringify({
          id,
          status: job.status,
          ...(action === "result" && { result: job.result }),
        });
      }
      const running = live.get(key(job));
      if (!running || running.controller.signal.aborted) {
        return "Error: Worker is no longer running.";
      }
      if (action === "cancel") {
        running.controller.abort();
        return "Cancellation requested.";
      }
      if (
        action !== "steer" || typeof note !== "string" || !note.trim() ||
        note.length > 16000
      ) return "Error: Supply a steering note up to 16000 characters.";
      if (!canFlowTo(scope.classification, job.classification)) {
        return "Error: This note exceeds the worker's classification.";
      }
      running.notes.push(note);
      return "Steering note queued for the next worker decision.";
    },
    async completionMatches(store: StorageProvider, id: string, contextId: string, chatId: string,
      anchorIds: ReadonlySet<string>) {
      const job = await readJob(prefix + contextId + ":" + id, store);
      return job?.id === id && job.contextId === contextId && job.chatId === chatId &&
        job.status !== "running" && anchorIds.has(job.anchor);
    },
    async deleteContext(contextId: string, removeTranscript: (id: string) => Promise<void>) {
      await this.stopContext(contextId);
      const base = prefix + contextId + ":";
      for (const k of await storage.list(base)) {
        await navigator.locks.request(k, async () => {
          const id = k.slice(base.length);
          if (/^[0-9a-f-]{36}$/.test(id)) await removeTranscript(id);
          await storage.delete(k);
        });
      }
    },
    async drainContext(contextId: string, timeoutMs = 5000) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          this.stopContext(contextId),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error(
              "A chat worker is still stopping. Try changing the chat context again after it exits.",
            )), timeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    stopContext(contextId: string, retained?: ReadonlySet<string>) {
      const stopped: Promise<void>[] = [];
      for (const [k, worker] of live) {
        if (
          k.startsWith(prefix + contextId + ":") &&
          !retained?.has(worker.anchor)
        ) {
          worker.controller.abort();
          stopped.push(worker.done);
        }
      }
      return Promise.all(stopped);
    },
  };
}
