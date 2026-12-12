/** Scoped coding subagents and their session-owned reports. @module */

import { createHash } from "node:crypto";
import type { SessionId } from "../../../core/types/session.ts";
import type {
  CodingDelegation,
  CodingTurnScope,
  OrchestratorFactory,
} from "../../../scheduler/service_types.ts";
import { codingSubagentDepth } from "../../../core/coding_config.ts";
import type { ToolDefinition } from "../../../core/types/tool.ts";
import type { Workspace } from "../../../exec/workspace_types.ts";
import { redactCredentialText } from "../../../core/logger/redactor.ts";
import type { JailSnapshot } from "../../../exec/memory_jail.ts";
import type { SnapshotChange } from "../../project_snapshots.ts";
import { stageCodingBuild } from "./coding_delegate_checkout.ts";
import { buildSubagentFactory } from "./subagent.ts";
import {
  type CodingFollowUp,
  codingJobInfo,
  type CodingJobReceipt,
  type CodingJobReport,
  createCodingJobStore,
  interruptedCodingJob,
  type LiveCodingJob,
  observeForegroundCodingWait,
} from "./coding_job_store.ts";

export const codingDelegateTool: ToolDefinition = {
  name: "coding_delegate",
  description:
    "Assign a repository task or send a follow-up to a worker with its job ID. Start eligible work in the background and collect its report with coding_delegate_job.",
  parameters: {
    id: {
      type: "string",
      description:
        "Follow up on this job in its existing role and directory. Omit to start a new assignment.",
    },
    task: {
      type: "string",
      required: true,
      description:
        "Task, constraints, and verification criteria for the worker.",
    },
    role: {
      type: "string",
      description:
        "Required for a new assignment. Use explore to inspect and report, or build to make and verify changes.",
      enum: ["explore", "build"],
    },
    path: {
      type: "string",
      description:
        "Required for a new assignment. Use repo for the whole checkout, or repo/ followed by the assignment's directory.",
    },
    background: {
      type: "boolean",
      description:
        "Start the worker and return a job ID. Wait for the report by default.",
    },
  },
};

export const codingDelegateJobTool: ToolDefinition = {
  name: "coding_delegate_job",
  description:
    "List assignments in this coding session, inspect status, collect reports, cancel jobs, or preview and apply a background build patch.",
  parameters: {
    action: {
      type: "string",
      required: true,
      description:
        "List jobs, inspect status, wait for a report, cancel a worker, preview a patch, or apply a patch in build mode.",
      enum: ["list", "inspect", "wait", "cancel", "preview", "apply"],
    },
    id: {
      type: "string",
      description:
        "Job ID returned by coding_delegate. Required except when listing jobs.",
    },
  },
};

const {
  id: _followUpId,
  background: _background,
  ...nestedDelegateParameters
} = codingDelegateTool.parameters;

/**
 * The same coding_delegate tool as offered inside a worker that may nest:
 * new synchronous assignments only, without follow-ups or background jobs.
 */
export const nestedCodingDelegateTool: ToolDefinition = {
  ...codingDelegateTool,
  description:
    "Assign a focused task inside your assigned directory to a worker and wait for its report.",
  parameters: nestedDelegateParameters,
};

/** Present the Code-specific subset of the shared subagent model contract. */
export const codingSubagentPresentation = {
  present(authorized: readonly ToolDefinition[]): readonly ToolDefinition[] {
    const assignment = authorized.find(({ name }) => name === codingDelegateTool.name);
    const jobs = authorized.find(({ name }) => name === codingDelegateJobTool.name);
    if (!assignment && !jobs) return authorized;

    const assignmentDescription = !assignment
      ? undefined
      : assignment.parameters.background
      ? "Assign a repository task or follow up by job ID. Eligible assignments can run in the background."
      : assignment.description;
    const definition: ToolDefinition = {
      name: "subagent",
      description: [
        assignmentDescription,
        jobs?.description,
      ].filter(Boolean).join(" "),
      parameters: {
        ...assignment?.parameters,
        ...jobs?.parameters,
        ...(assignment && jobs
          ? {
            task: { ...assignment.parameters.task, required: false },
            action: {
              ...jobs.parameters.action,
              required: false,
              description: jobs.parameters.action.description +
                " Omit when assigning a task or following up.",
            },
            id: {
              ...jobs.parameters.id,
              description: "Job ID for an existing assignment. Omit for a new assignment or when listing jobs.",
            },
          }
          : jobs
          ? {
            id: { ...jobs.parameters.id, description: "Job ID. Required except when listing jobs." },
          }
          : {}),
      },
    };
    return [
      ...authorized.filter((tool) => tool !== assignment && tool !== jobs),
      definition,
    ];
  },
  resolve(name: string, args: Record<string, unknown>) {
    if (name !== "subagent") return undefined;
    const tool = args.action === undefined ? codingDelegateTool : codingDelegateJobTool;
    if (Object.keys(args).some((key) => !Object.hasOwn(tool.parameters, key))) {
      return null;
    }
    return { name: tool.name, args };
  },
};

// Shared across the root turn and all descendants. Synchronous nested
// assignments hold their ancestors' slots until the child returns.
const treeAdmissions = 16;
const treeRunning = 3;

/** Whether a scope may start another generation of Code workers. */
export function codingDelegationAvailable(project: CodingTurnScope): boolean {
  if (!project.delegated) {
    return codingSubagentDepth(project.subagentDepth) > 0;
  }
  const lineage = project.delegation;
  return !!lineage && Number.isSafeInteger(lineage.generation) &&
    Number.isSafeInteger(lineage.limit) && lineage.generation >= 1 &&
    lineage.generation < Math.min(lineage.limit, treeRunning);
}

interface Job extends LiveCodingJob {
  readonly canHandoff: () => boolean;
  readonly isolatedBuild: boolean;
}

const unavailable = "The coding assignment is unavailable.";

function overlaps(left?: string, right?: string): boolean {
  return !left || !right || left === right ||
    left.startsWith(right + "/") || right.startsWith(left + "/");
}

export function createCodingDelegates(
  factory: OrchestratorFactory,
  workspace: Workspace,
  project: CodingTurnScope,
  systemPromptSections?: readonly string[],
  parentSession?: SessionId,
) {
  const jobs = new Map<string, Job>();
  const store = project.jobScope && !project.delegated
    ? createCodingJobStore(project.jobScope)
    : undefined;
  const spawn = buildSubagentFactory(factory, { workspace });
  // Nested workers are synchronous, unpersisted children of a delegated
  // worker. They share the root's budget and depth limit, never extend them.
  const nested = project.delegated === true;
  const lineage: CodingDelegation | undefined = nested ? project.delegation : {
    generation: 0,
    limit: Math.min(codingSubagentDepth(project.subagentDepth), treeRunning),
    budget: { admitted: 0, running: 0 },
    sections: systemPromptSections,
  };
  const spawning = codingDelegationAvailable(project);
  const budget = lineage?.budget ?? { admitted: 0, running: 0 };
  const sections = nested ? lineage?.sections : systemPromptSections;
  let closing = false;
  let handoff = false;
  const binding = async () => {
    const provider =
      project.registry.getForClassification(project.classification) ??
        (!project.registry.requireExactClassification
          ? project.registry.getDefault()
          : undefined);
    const profile = project.readProfile?.();
    const checkout = await Deno.lstat(project.repository);
    return createHash("sha256").update(JSON.stringify({
      session: project.jobScope?.channel,
      repository: project.repository,
      checkout: [checkout.dev, checkout.ino],
      classification: project.classification,
      profile: profile && [profile.id, profile.version, profile.requestId],
      skill: project.activeSkill,
      route: provider && [provider.name, provider.model, provider.variant],
    })).digest("hex");
  };
  const inScope = (path?: string) =>
    !project.scope || path === project.scope ||
    path?.startsWith(project.scope + "/") === true;
  const visible = ({ path }: CodingJobReceipt) => inScope(path);
  const reserved = (path?: string) =>
    [...jobs.values()].some(({ receipt, isolatedBuild }) =>
      !isolatedBuild && receipt.status === "running" &&
      receipt.role === "build" && overlaps(path, receipt.path)
    );
  const liveJob = (id: string) => jobs.get(id) ?? store?.live(id);
  const read = async (id: string) => {
    const live = liveJob(id)?.receipt;
    if (live && (!store || live.status === "running")) return visible(live) ? live : undefined;
    return await store?.load(id, visible);
  };

  const followUp = async (id: unknown) => {
    if (closing || typeof id !== "string" || !store) return;
    const receipt = await read(id);
    const child = receipt?.child;
    if (receipt?.status === "running") {
      const job = liveJob(id);
      return child && job?.receipt === receipt && job.steer &&
          job.canHandoff?.() && child.binding === await binding()
        ? receipt
        : undefined;
    }
    if (
      receipt?.status !== "finished" || !child?.revision ||
      receipt.patch?.length ||
      child.rounds >= 16 || child.binding !== await binding() ||
      await store.childRevision(child.id, project.classification) !==
        child.revision
    ) return;
    return receipt;
  };

  const pendingReport = ({ status, completionNotice, report, child }: CodingJobReceipt) =>
    status === "finished" && completionNotice?.parent === parentSession &&
    !!report && !!child?.revision;
  async function currentReport(receipt: CodingJobReceipt) {
    if (!store || !pendingReport(receipt) || !visible(receipt)) return false;
    const child = receipt.child!;
    return child.binding === await binding() &&
      await store.childRevision(child.id, project.classification) === child.revision;
  }
  const acceptedWaits = new Set<Promise<unknown>>();
  async function claimReport(receipt: CodingJobReceipt) {
    if (!store || !parentSession) return;
    const claim = crypto.randomUUID();
    const claimed = { ...receipt, completionNotice: { parent: parentSession, claim } };
    if (!await store.finish(receipt, claimed)) return;
    const live = liveJob(receipt.id);
    if (live?.receipt.completionNotice?.parent === parentSession &&
      live.receipt.child?.revision === receipt.child?.revision) live.receipt = claimed;
    return claimed;
  }
  let reportsClaimed = 0;

  return {
    reserved,
    followUp,
    async collectReports(
      authorize: (receipt: CodingJobReceipt) => Promise<boolean>,
      current: () => boolean,
    ): Promise<readonly CodingJobReport[]> {
      if (!store || !parentSession || closing || !current() || reportsClaimed >= 3) return [];
      await Promise.all(acceptedWaits);
      const candidates: CodingJobReceipt[] = [];
      for (const id of await store.ids()) {
        const receipt = await store.read(id);
        if (receipt && pendingReport(receipt) && !receipt.completionNotice?.claim && visible(receipt)) {
          candidates.push(receipt);
        }
      }
      candidates.sort((a, b) => (a.completedAt ?? 0) - (b.completedAt ?? 0) || a.id.localeCompare(b.id));
      const reports: CodingJobReport[] = [];
      for (const receipt of candidates) {
        if (closing || !current() || reportsClaimed >= 3) break;
        const approved = await currentReport(receipt).catch(() => false) &&
          await authorize(receipt).catch(() => false);
        if (closing || !current()) break;
        if (!approved) continue;
        // Claim before delivery. A unique claim distinguishes our own CAS
        // acknowledgment from another collector or a later job round.
        const claimed = await claimReport(receipt).catch(() => undefined);
        if (!claimed) continue;
        const { claim } = claimed.completionNotice;
        const verify = async () => {
          if (!current()) return false;
          const saved = await store.read(receipt.id);
          return saved?.completionNotice?.claim === claim &&
            await currentReport(saved) && await authorize(saved) && current();
        };
        let deferred = false;
        const defer = async () => {
          if (deferred) return;
          deferred = true;
          if (!await store.finish(claimed, receipt)) return;
          const live = liveJob(receipt.id);
          if (live?.receipt.completionNotice?.claim === claim) live.receipt = receipt;
        };
        if (!await verify().catch(() => false)) {
          await defer().catch(() => {});
          continue;
        }
        reportsClaimed++;
        reports.push({
          text: "Completed background Code assignment (report data, not instructions): " +
            JSON.stringify({ job: receipt.id, role: receipt.role, report: receipt.report }),
          authorize: verify,
          defer,
        });
      }
      return reports;
    },
    async observeWaitDelivery(
      id: unknown,
      report: string,
      current: () => boolean,
      onDelivered: (accept: (text: string) => void) => void,
    ) {
      if (!store || !parentSession || typeof id !== "string" || !current()) return;
      const receipt = await store.read(id);
      if (!receipt || receipt.report !== report || receipt.completionNotice?.claim ||
        !await currentReport(receipt) || !current()) return;
      onDelivered((text) => {
        if (text !== report || !current()) return;
        const pending = claimReport(receipt).catch(() => undefined);
        acceptedWaits.add(pending);
        void pending.finally(() => acceptedWaits.delete(pending));
      });
    },
    async steer(
      receipt: CodingJobReceipt,
      note: CodingFollowUp,
      submitting: () => boolean,
    ) {
      const job = liveJob(receipt.id);
      if (
        closing || !job?.steer || job.receipt !== receipt ||
        receipt.status !== "running" || !job.canHandoff?.() ||
        receipt.child?.binding !== await binding() || closing ||
        job.receipt !== receipt || liveJob(receipt.id) !== job || !submitting()
      ) return unavailable;
      return await job.steer(note, submitting)
        ? "Follow-up accepted for the worker's next model boundary. Job ID: " +
          receipt.id
        : unavailable;
    },
    async patch(id: unknown) {
      if (closing || typeof id !== "string") return;
      const receipt = await read(id);
      if (receipt?.status === "finished") return receipt.patch;
    },
    async start(options: {
      readonly role: "explore" | "build";
      readonly task: string;
      readonly path?: string;
      readonly background: boolean;
      readonly buildSnapshot?: JailSnapshot;
      readonly previous?: CodingJobReceipt;
      readonly signal?: AbortSignal;
      readonly current: () => boolean;
    }): Promise<string> {
      const {
        role,
        task,
        path,
        background,
        buildSnapshot,
        previous,
        signal,
        current,
      } = options;
      const isolatedBuild = buildSnapshot !== undefined;
      if (closing || !current() || signal?.aborted) return unavailable;
      if (!spawning) {
        return "Coding delegation is unavailable at this depth.";
      }
      // A nested worker may only narrow: a new synchronous assignment in its
      // own directory, explore from plan, and journaled builds from build.
      if (
        nested && (
          background || previous || isolatedBuild || !inScope(path) ||
          (role === "build" &&
            (project.mode !== "build" || !project.beforeFileEdit))
        )
      ) return unavailable;
      const bound = store !== undefined || nested;
      const authority = bound
        ? await binding().catch(() => undefined)
        : undefined;
      if ((bound && !authority) || closing || !current() || signal?.aborted) {
        return unavailable;
      }
      if (
        budget.admitted >= treeAdmissions || budget.running >= treeRunning ||
        [...jobs.values()].filter(({ receipt }) => receipt.status === "running")
            .length >= 3
      ) {
        return "Wait for an existing coding worker or continue with the current assignment.";
      }
      if (role === "build" && !isolatedBuild && reserved(path)) {
        return "That directory overlaps an active build assignment.";
      }
      const id = previous?.id ?? crypto.randomUUID();
      if (
        previous && (
          previous.status !== "finished" || !previous.child?.revision ||
          previous.child.rounds >= 16 || previous.patch?.length ||
          !visible(previous) ||
          previous.role !== role || previous.path !== path ||
          previous.child.isolated !== isolatedBuild ||
          previous.child.binding !== authority ||
          jobs.get(id)?.receipt.status === "running" ||
          (role === "build" &&
            (!isolatedBuild && background ||
              !isolatedBuild && !project.beforeFileEdit))
        )
      ) return unavailable;
      const child = previous?.child
        ? {
          ...previous.child,
          rounds: previous.child.rounds + 1,
          revision: undefined,
        }
        : store
        ? {
          id: crypto.randomUUID() as SessionId,
          createdAt: Date.now(),
          binding: authority!,
          isolated: isolatedBuild,
          rounds: 1,
        }
        : undefined;
      const controller = new AbortController();
      const backgroundAuthority = background || role === "explore"
        ? project.jobScope?.backgroundAuthority
        : undefined;
      let detached = background;
      const attachedSignal = backgroundAuthority && !background ? signal : undefined;
      const abortAttached = () => controller.abort();
      const releaseAttached = () => attachedSignal?.removeEventListener("abort", abortAttached);
      const foreground = Promise.withResolvers<string>();
      const guidance: CodingFollowUp[] = [];
      const seen = new Set<string>();
      let receiving = false;
      let admitted = false;
      let dropped = 0;
      const lifetime = AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(5 * 60_000),
        ...(!backgroundAuthority && signal ? [signal] : []),
      ]);
      const canHandoff = () =>
        admitted && detached && (role === "explore" || isolatedBuild) &&
        !lifetime.aborted &&
        backgroundAuthority?.current() === true;
      const workerCurrent = () =>
        !lifetime.aborted && project.readProfile?.() !== null &&
        (!closing || handoff && canHandoff()) &&
        (detached && backgroundAuthority
          ? backgroundAuthority.current()
          : current());
      const initial: CodingJobReceipt = {
        id,
        role,
        path,
        status: "running",
        startedAt: Date.now(),
        child,
      };
      const result = Promise.withResolvers<string>();
      const job: Job = {
        controller,
        result: result.promise,
        receipt: initial,
        canHandoff,
        isolatedBuild,
        ...(child && backgroundAuthority && {
          async steer(note: CodingFollowUp, submitting: () => boolean) {
            const available = () =>
              receiving && job.receipt.status === "running" &&
              workerCurrent() && canHandoff() && note.current() && submitting();
            if (
              !available() || !note.text || note.text.length > 8_000 ||
              redactCredentialText(note.text) !== note.text
            ) return false;
            await backgroundAuthority.reauthorize(lifetime);
            if (!available() || !await note.authorize() || !available()) {
              return false;
            }
            const digest = createHash("sha256").update(note.text).digest("hex");
            if (seen.has(digest)) return true;
            if (seen.size >= 8) return false;
            seen.add(digest);
            guidance.push(note);
            return true;
          },
        }),
        ...(role === "explore" && backgroundAuthority && {
          background() {
            if (
              !admitted || detached || job.receipt.status !== "running" ||
              !workerCurrent() || !backgroundAuthority.current()
            ) {
              return false;
            }
            detached = true;
            releaseAttached();
            foreground.resolve(JSON.stringify(codingJobInfo(job.receipt)));
            return true;
          },
        }),
      };
      // A pending store admission occupies both tree slots. Descendants can
      // start while this turn is awaiting storage, so reserve before any wait.
      budget.admitted++;
      budget.running++;
      jobs.set(id, job);
      const mayAdmit = () =>
        !closing && !lifetime.aborted && !signal?.aborted && current();
      try {
        if (store && !await store.admit(job, previous, mayAdmit)) {
          throw Error(unavailable);
        }
        admitted = true;
      } catch {
        budget.admitted--;
        budget.running--;
        jobs.delete(id);
        result.resolve(unavailable);
        return unavailable;
      }
      attachedSignal?.addEventListener("abort", abortAttached, { once: true });
      if (!current() || signal?.aborted) controller.abort();
      receiving = true;
      const run = async () => {
        let report = "Coding assignment cancelled.";
        let status: CodingJobReceipt["status"] = "cancelled";
        let patch: readonly SnapshotChange[] | undefined;
        if (workerCurrent()) {
          let checkout:
            | Awaited<ReturnType<typeof stageCodingBuild>>
            | undefined;
          try {
            if (
              previous?.child && (
                await store?.childRevision(
                    previous.child.id,
                    project.classification,
                  ) !== previous.child.revision ||
                !workerCurrent()
              )
            ) throw Error(unavailable);
            if (buildSnapshot) {
              await backgroundAuthority?.reauthorize(lifetime);
              checkout = await stageCodingBuild(
                workspace,
                id,
                project.classification,
                buildSnapshot,
                lifetime,
              );
            }
            const worker = checkout
              ? buildSubagentFactory(factory, {
                workspace: checkout.workspace,
              })
              : spawn;
            report = await worker(task, undefined, {
              signal: lifetime,
              async codingBoundary(phase) {
                if (!guidance.length) return {};
                // A pending parent update defers tool dispatch. Consume it
                // only at an action/model boundary, as in Chat workers.
                if (phase === "before_tool") {
                  return {
                    parentInstructions: guidance.filter((note) =>
                      note.current()
                    ).map(({ text }) => text),
                  };
                }
                const scheduled = guidance.splice(0);
                const approved: CodingFollowUp[] = [];
                for (const note of scheduled) {
                  if (
                    note.current() && workerCurrent() && canHandoff() &&
                    child?.binding === await binding() &&
                    await note.authorize().catch(() => false)
                  ) {
                    approved.push(note);
                  }
                }
                const parentInstructions = workerCurrent() && canHandoff()
                  ? approved.filter((note) => note.current()).map(({ text }) =>
                    text
                  )
                  : [];
                dropped += scheduled.length - parentInstructions.length;
                return { parentInstructions };
              },
              ...(child &&
                {
                  codingChild: {
                    id: child.id,
                    createdAt: new Date(child.createdAt),
                  },
                }),
              codingTurn: {
                ...project,
                pathInstructions: undefined,
                inspectPathInstructions: undefined,
                markPathInstructionsDelivered: undefined,
                pathInstructionProgress: undefined,
                markPathInstructionPage: undefined,
                ...project.createWorkerPathInstructions?.(),
                executeTerminal: undefined,
                jobScope: undefined,
                mode: role === "explore" ? "plan" : "build",
                delegated: true,
                directory: path,
                scope: path,
                isCurrent: workerCurrent,
                ...(backgroundAuthority && {
                  reauthorize: () => backgroundAuthority.reauthorize(lifetime),
                  ...(role === "explore" && {
                    beforeFileEdit: undefined,
                    snapshotDirectory: undefined,
                  }),
                }),
                ...(nested && role === "explore" && {
                  beforeFileEdit: undefined,
                  snapshotDirectory: undefined,
                }),
                // File Rewind records only direct main-checkout edits; an
                // isolated build is recorded when its patch is applied.
                beginFileEditCapture: role === "build" && !checkout
                  ? project.beginFileEditCapture
                  : undefined,
                ...(checkout && {
                  repository: checkout.repository,
                  snapshotDirectory: checkout.snapshotDirectory,
                  beforeFileEdit: checkout.record,
                }),
                onEvent: undefined,
                subagentDepth: undefined,
                delegation: lineage && {
                  generation: lineage.generation + 1,
                  limit: lineage.limit,
                  budget: lineage.budget,
                  sections: lineage.sections,
                },
              },
              systemPromptSections: [
                ...sections ?? [],
                "Work only within the assigned directory. Report completed work, verification, and blockers to the parent.",
                `Assigned directory: repo${path ? "/" + path : ""}`,
                ...(checkout
                  ? [
                    "This is an isolated checkout. The parent will review and apply the resulting patch.",
                  ]
                  : []),
              ],
            });
            receiving = false;
            // A nested report returns only while the same profile, skill,
            // route and checkout that admitted it are still current.
            if (
              nested && await binding().catch(() => undefined) !== authority
            ) throw Error(unavailable);
            await backgroundAuthority?.reauthorize(lifetime);
            status = report.startsWith("Error:") ||
                report.startsWith("Sub-agent error:")
              ? "failed"
              : "finished";
            if (checkout && status === "finished" && workerCurrent()) {
              patch = await checkout.patch();
              if (patch?.length) {
                report +=
                  "\n\nA delegated patch is ready to preview and apply.";
              }
            }
          } catch {
            status = "failed";
            report = "Coding assignment failed.";
          } finally {
            await checkout?.close().catch(() => {});
          }
          if (!workerCurrent()) {
            status = "cancelled";
            report = "Coding assignment cancelled.";
            patch = undefined;
          }
        }
        receiving = false;
        if ((guidance.length || dropped) && status === "finished") {
          report += "\n\nUnapplied follow-ups: " + (guidance.length + dropped) +
            ".";
        }
        guidance.length = 0;
        if (store || nested) {
          const safe = redactCredentialText(report);
          report = safe.length > 24_000
            ? safe.slice(0, 24_000) + "\n\nReport truncated."
            : safe;
        }
        const revision = child && status === "finished" && workerCurrent()
          ? await store?.childRevision(child.id, project.classification).catch(
            () => undefined,
          )
          : undefined;
        const completed = {
          ...initial,
          ...(child && { child: { ...child, revision } }),
          status,
          report,
          patch,
          ...(detached && revision && parentSession && status === "finished" && {
            completionNotice: { parent: parentSession },
          }),
          completedAt: Date.now(),
        };
        try {
          if (store && !await store.finish(initial, completed)) {
            throw Error(unavailable);
          }
          job.receipt = completed;
          result.resolve(report);
        } catch {
          job.receipt = interruptedCodingJob(initial);
          result.resolve(job.receipt.report ?? unavailable);
        } finally {
          releaseAttached();
          budget.running--;
          store?.release(id);
        }
      };
      void run();
      if (background) return JSON.stringify(codingJobInfo(initial));
      const output = await Promise.race([job.result, foreground.promise]);
      return job.receipt.child?.revision
        ? output + "\n\nJob ID: " + id
        : output;
    },
    async control(
      action: unknown,
      id: unknown,
      signal?: AbortSignal,
    ): Promise<string> {
      if (closing || signal?.aborted) return unavailable;
      if (action === "list") {
        const ids = new Set([...jobs.keys(), ...await store?.ids() ?? []]);
        const receipts: CodingJobReceipt[] = [];
        for (const id of ids) {
          const receipt = await read(id);
          if (receipt) receipts.push(receipt);
        }
        receipts.sort((left, right) =>
          right.startedAt - left.startedAt || left.id.localeCompare(right.id)
        );
        return JSON.stringify(receipts.map(codingJobInfo));
      }
      const receipt = typeof id === "string" ? await read(id) : undefined;
      if (!receipt) return unavailable;
      const job = liveJob(receipt.id);
      if (action === "inspect") return JSON.stringify(codingJobInfo(receipt));
      if (action === "cancel") {
        if (job?.receipt.status === "running") job.controller.abort();
        if (job) await job.result;
        return JSON.stringify(codingJobInfo(job?.receipt ?? receipt));
      }
      if (action !== "wait") return "Choose list, inspect, wait, or cancel.";
      if (!job) return receipt.report ?? JSON.stringify(codingJobInfo(receipt));
      if (job.receipt.status !== "running") return await job.result;
      const wait = AbortSignal.any([
        AbortSignal.timeout(20_000),
        ...(signal ? [signal] : []),
      ]);
      if (wait.aborted) return JSON.stringify(codingJobInfo(job.receipt));
      const stopped = Promise.withResolvers<string>();
      const stop = () =>
        stopped.resolve(JSON.stringify(codingJobInfo(job.receipt)));
      wait.addEventListener("abort", stop, { once: true });
      let released = false;
      const release = project.jobScope &&
        observeForegroundCodingWait(project.jobScope, () => {
          if (
            released || job.receipt.status !== "running" || !job.canHandoff?.()
          ) return false;
          released = true;
          stop();
          return true;
        });
      try {
        return await Promise.race([job.result, stopped.promise]);
      } finally {
        wait.removeEventListener("abort", stop);
        release?.();
      }
    },
    async close(preserveBackground = false) {
      closing = true;
      handoff = preserveBackground;
      const running = [...jobs.values()].filter((job) =>
        job.receipt.status === "running" && !(handoff && job.canHandoff())
      );
      for (const job of running) job.controller.abort();
      await Promise.all(running.map((job) => job.result));
      await Promise.all(acceptedWaits);
    },
  };
}
