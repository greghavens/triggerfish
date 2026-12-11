/** Durable receipts owned by one classified Code conversation. @module */

import { createHash } from "node:crypto";
import {
  createMessageStore,
  serialiseConvRecord,
} from "../../../core/conversation/mod.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../../core/types/classification.ts";
import type { SessionId } from "../../../core/types/session.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { SnapshotChange } from "../../project_snapshots.ts";
import { retryStorageCleanup } from "../../storage_cleanup.ts";

export interface CodingJobReceipt {
  readonly id: string;
  readonly role: "explore" | "build";
  readonly path?: string;
  readonly status:
    | "running"
    | "finished"
    | "failed"
    | "cancelled"
    | "interrupted";
  readonly startedAt: number;
  readonly completedAt?: number;
  readonly report?: string;
  /** Exact owning revision and one-time claim for an explicit background completion. */
  readonly completionNotice?: {
    readonly parent: SessionId;
    readonly claim?: string;
  };
  readonly patch?: readonly SnapshotChange[];
  /** Server-side continuation evidence, never returned in job metadata. */
  readonly child?: {
    readonly id: SessionId;
    readonly createdAt: number;
    readonly binding: string;
    readonly isolated: boolean;
    readonly rounds: number;
    readonly revision?: string;
  };
}

export function codingJobInfo(
  { report: _report, completionNotice: _notice, child, patch, path, ...receipt }: CodingJobReceipt,
) {
  return {
    ...receipt,
    path: path ? "repo/" + path : "repo",
    ...(patch?.length && { patchAvailable: true }),
    ...(receipt.status === "finished" && child?.revision && child.rounds < 16 &&
      !patch?.length && {
      continuable: true,
    }),
  };
}

export function interruptedCodingJob(job: CodingJobReceipt): CodingJobReceipt {
  return {
    ...job,
    status: "interrupted",
    completedAt: Date.now(),
    report: job.role === "build"
      ? "The worker was interrupted. Review the checkout for partial changes before assigning more work."
      : "The worker was interrupted before saving a report.",
  };
}

export interface CodingJobReport {
  readonly text: string;
  readonly authorize: () => Promise<boolean>;
  /** Release only a claim withheld before the model boundary received it. */
  readonly defer: () => Promise<void>;
}

export interface CodingJobScope {
  readonly storage: StorageProvider;
  readonly channel: string;
  readonly installReportInbox?: (
    collect: (signal?: AbortSignal) => Promise<readonly CodingJobReport[]>,
  ) => void;
  readonly backgroundAuthority?: {
    readonly current: () => boolean;
    readonly reauthorize: (signal: AbortSignal) => Promise<void>;
  };
}

export interface CodingFollowUp {
  readonly text: string;
  readonly current: () => boolean;
  readonly authorize: () => Promise<boolean>;
}

export interface LiveCodingJob {
  receipt: CodingJobReceipt;
  readonly controller: AbortController;
  readonly result: Promise<string>;
  readonly background?: () => boolean;
  readonly canHandoff?: () => boolean;
  readonly steer?: (
    note: CodingFollowUp,
    submitting: () => boolean,
  ) => Promise<boolean>;
}

const jobPrefix = (channel: string) => "coding-job:" + channel + ":";
const jobId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const liveByStorage = new WeakMap<
  StorageProvider,
  Map<string, LiveCodingJob>
>();
const shuttingDown = new WeakSet<StorageProvider>();

async function drainJobs(storage: StorageProvider, prefix: string) {
  const jobs = [...liveByStorage.get(storage) ?? []]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, job]) => job);
  for (const job of jobs) job.controller.abort();
  await Promise.all(jobs.map((job) => job.result));
}

const foregroundWaits = new WeakMap<
  StorageProvider,
  Map<string, Set<() => boolean>>
>();

export function observeForegroundCodingWait(
  { storage, channel }: CodingJobScope,
  release: () => boolean,
) {
  const scopes = foregroundWaits.get(storage) ??
    new Map<string, Set<() => boolean>>();
  foregroundWaits.set(storage, scopes);
  const waits = scopes.get(channel) ?? new Set<() => boolean>();
  scopes.set(channel, waits);
  waits.add(release);
  return () => {
    waits.delete(release);
    if (!waits.size) scopes.delete(channel);
  };
}

export function backgroundCodingJobs({ storage, channel }: CodingJobScope) {
  let handedOff = 0;
  for (const [key, job] of liveByStorage.get(storage) ?? []) {
    if (key.startsWith(jobPrefix(channel)) && job.background?.()) handedOff++;
  }
  for (const release of foregroundWaits.get(storage)?.get(channel) ?? []) {
    if (release()) handedOff++;
  }
  return handedOff;
}

export async function stopCodingJobs(storage: StorageProvider) {
  shuttingDown.add(storage);
  await drainJobs(storage, "coding-job:");
}

async function deleteChild(
  storage: StorageProvider,
  receipt: CodingJobReceipt,
) {
  const id = receipt.child?.id;
  if (id && jobId.test(id)) {
    await createMessageStore(storage).deleteSession?.(id);
  }
}

async function purgeJobPrefix(storage: StorageProvider, prefix: string) {
  await drainJobs(storage, prefix);
  for (const key of await storage.list(prefix)) {
    const raw = await storage.get(key);
    if (raw) await deleteChild(storage, JSON.parse(raw));
    await storage.delete(key);
  }
}

export function hasLiveCodingJobs(storage: StorageProvider, channel: string) {
  const prefix = jobPrefix(channel);
  return [...liveByStorage.get(storage)?.keys() ?? []].some(key => key.startsWith(prefix));
}

export function purgeCodingJobs(storage: StorageProvider, channel: string) {
  return purgeJobPrefix(storage, jobPrefix(channel));
}

export function purgeWorktreeCodingJobs(
  storage: StorageProvider,
  channelPrefix: string,
) {
  return purgeJobPrefix(storage, "coding-job:" + channelPrefix);
}

export function createCodingJobStore({ storage, channel }: CodingJobScope) {
  const prefix = jobPrefix(channel);
  const pointer = (id: string) => prefix + id;
  const live = liveByStorage.get(storage) ?? new Map<string, LiveCodingJob>();
  liveByStorage.set(storage, live);
  const store = {
    live: (id: string) => live.get(pointer(id)),
    release: (id: string) => live.delete(pointer(id)),
    async admit(
      job: LiveCodingJob,
      previous?: CodingJobReceipt,
      current = () => true,
    ) {
      const key = pointer(job.receipt.id);
      if (
        !current() || shuttingDown.has(storage) || live.size >= 32 ||
        live.has(key) ||
        [...live.keys()].filter((key) => key.startsWith(prefix)).length >= 3
      ) return false;
      live.set(key, job);
      let admitted = false;
      try {
        const oldest: CodingJobReceipt[] = [];
        for (const existing of await storage.list(prefix)) {
          if (live.has(existing)) continue;
          const raw = await storage.get(existing);
          if (raw) oldest.push(JSON.parse(raw) as CodingJobReceipt);
        }
        oldest.sort((left, right) =>
          right.startedAt - left.startedAt || left.id.localeCompare(right.id)
        );
        for (const receipt of oldest.slice(99)) {
          await deleteChild(storage, receipt);
          await storage.delete(pointer(receipt.id));
        }
        if (!current() || shuttingDown.has(storage)) return false;
        const value = JSON.stringify(job.receipt);
        try {
          admitted = await storage.compareAndSet?.(
            key,
            previous ? JSON.stringify(previous) : null,
            value,
          ) === true;
        } catch {
          // An acknowledgement can be lost after commit. Only the exact
          // running receipt authorizes proceeding; never retry the mutation.
        }
        if (!admitted) admitted = await storage.get(key) === value;
        return admitted;
      } finally {
        if (!admitted) live.delete(key);
      }
    },
    async finish(previous: CodingJobReceipt, next: CodingJobReceipt) {
      return await retryStorageCleanup(async () => {
        const key = pointer(previous.id);
        const value = JSON.stringify(next);
        return await storage.compareAndSet?.(
              key,
              JSON.stringify(previous),
              value,
            ) === true ||
          await storage.get(key) === value;
      });
    },
    async load(
      id: string,
      visible: (receipt: CodingJobReceipt) => boolean = () => true,
    ) {
      const receipt = store.live(id)?.receipt ?? await store.read(id);
      if (!receipt || !visible(receipt)) return;
      if (receipt.status !== "running" || store.live(id)) return receipt;
      const recovery = interruptedCodingJob(receipt);
      if (await store.finish(receipt, recovery)) return recovery;
      return store.read(id);
    },
    async read(id: string) {
      if (!jobId.test(id)) return;
      const raw = await storage.get(pointer(id));
      return raw === null ? undefined : JSON.parse(raw) as CodingJobReceipt;
    },
    async childRevision(
      session: SessionId,
      classification: ClassificationLevel,
    ) {
      if (!jobId.test(session)) return;
      const rows = await createMessageStore(storage).loadSession(session);
      if (
        rows.length > 2048 || rows.at(-1)?.role !== "assistant" ||
        rows.some((row, index) =>
          row.sequence !== index ||
          !canFlowTo(row.classification, classification)
        )
      ) return;
      const hash = createHash("sha256");
      let size = 0;
      for (const row of rows) {
        const frame = serialiseConvRecord(row);
        size += frame.length;
        if (size > 4_000_000) return;
        hash.update(String(frame.length)).update(":").update(frame);
      }
      return hash.digest("hex");
    },
    async ids() {
      return (await storage.list(prefix))
        .map((key) => key.slice(prefix.length))
        .filter((id) => jobId.test(id));
    },
  };
  return store;
}
