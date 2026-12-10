/**
 * Scheduler cron execution — runs cron jobs in isolated orchestrator
 * sessions and records execution history.
 *
 * @module
 */

import { createHash } from "node:crypto";
import type { Result } from "../core/types/classification.ts";
import type {
  SchedulerCronAdmission,
  SchedulerCronAdmissions,
} from "./cron/admissions.ts";
import type { CronJob } from "./cron/parser.ts";
import type { CronManager } from "./cron/parser.ts";
import type {
  SchedulerExecutionIdentity,
  SchedulerServiceConfig,
} from "./service_types.ts";
import { matchesNow, parseCronExpression } from "./cron/cron.ts";
import { createLogger } from "../core/logger/mod.ts";
import { deliverSchedulerOutput } from "./service_output.ts";
import { reportSchedulerGoalEvidence } from "./service_goal_completion.ts";
import {
  canRecoverScheduledSource,
  createScheduledAgent,
  runSchedulerOccurrence,
  schedulerExecutionIdentity,
} from "./service_execution.ts";

const log = createLogger("scheduler");

/** Token usage shape returned by the orchestrator. */
interface TokenUsageResult {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** Options for recording a cron execution result. */
interface CronRecordOptions {
  readonly cronManager: CronManager;
  readonly jobId: string;
  readonly startTime: number;
}

/** Bundled context for executing a single cron job. */
interface CronJobContext {
  readonly config: SchedulerServiceConfig;
  readonly cronManager: CronManager;
  readonly job: CronJob;
  readonly execution?: SchedulerExecutionIdentity;
  readonly closeAdmission?: (succeeded: boolean) => boolean;
}

async function executeSavedWorkflow(
  run: ((name: string) => Promise<string>) | undefined,
  name: string,
): Promise<
  Result<
    { readonly response: string; readonly tokenUsage: TokenUsageResult },
    string
  >
> {
  const failed = {
    ok: false,
    error: "Scheduled workflow did not complete.",
  } as const;
  if (!run) return failed;
  const receipt = await run(name);
  if (!receipt.startsWith("{")) return failed;
  if (JSON.parse(receipt).status !== "completed") return failed;
  return {
    ok: true,
    value: {
      response: "Scheduled workflow completed.",
      tokenUsage: { inputTokens: 0, outputTokens: 0 },
    },
  };
}

/** Log token usage from an orchestrator result. */
export function logSchedulerTokenUsage(
  source: string,
  result: Result<
    {
      readonly response: string;
      readonly tokenUsage: TokenUsageResult;
    },
    string
  >,
): void {
  if (!result.ok) return;
  const { inputTokens, outputTokens } = result.value.tokenUsage;
  log.info(
    `[${source}] Token usage — input: ${inputTokens}, output: ${outputTokens}, total: ${
      inputTokens + outputTokens
    }`,
  );
}

/** Record a cron execution result in the cron manager. */
function recordCronExecution(
  opts: CronRecordOptions,
  result: Result<{ readonly response: string }, string>,
): void {
  opts.cronManager.recordExecution({
    jobId: opts.jobId,
    executedAt: new Date(),
    durationMs: performance.now() - opts.startTime,
    success: result.ok,
    error: result.ok ? undefined : result.error,
  });
}

/** Record a failed cron execution from an unhandled error. */
function recordCronFailure(opts: CronRecordOptions, err: unknown): void {
  opts.cronManager.recordExecution({
    jobId: opts.jobId,
    executedAt: new Date(),
    durationMs: performance.now() - opts.startTime,
    success: false,
    error: err instanceof Error ? err.message : String(err),
  });
}

/** Execute a single cron job in an isolated session. */
async function executeCronJob(ctx: CronJobContext): Promise<boolean> {
  const { config, cronManager, job } = ctx;
  log.info(`Executing cron job: ${job.id}`);
  const startTime = performance.now();
  const recordOpts: CronRecordOptions = {
    cronManager,
    jobId: job.id,
    startTime,
  };
  try {
    // The job's classification ceiling is an enforced read ceiling for the
    // session, not just an output gate (SCHEDULER-1).
    const workflow = job.workflowName;
    const runtime = workflow
      ? await config.orchestratorFactory.create(`cron-workflow:${job.id}`, {
        savedWorkflowClassification: job.classificationCeiling,
        cronJobId: job.id,
      })
      : await createScheduledAgent(
        config,
        "cron",
        { ceiling: job.classificationCeiling, cronJobId: job.id },
        ctx.execution,
        { kind: "cron", sourceId: job.id },
      );
    const { orchestrator, session, getSessionTaint } = runtime;
    const result = workflow
      ? await executeSavedWorkflow(runtime.runSavedWorkflow, workflow)
      : await orchestrator.executeAgentTurn({
        session,
        message: job.task,
        targetClassification: job.classificationCeiling,
      });
    if (ctx.closeAdmission && !ctx.closeAdmission(result.ok)) return false;
    if (
      !workflow && ctx.execution &&
      canRecoverScheduledSource(config, ctx.execution) &&
      !result.ok
    ) return false;
    if (config.goalCompletion) {
      await reportSchedulerGoalEvidence(config.goalCompletion, {
        kind: "cron",
        sourceId: job.id,
        sessionId: session.id,
        classification: getSessionTaint(),
      });
    }
    logSchedulerTokenUsage(`cron:${job.id}`, result);
    await deliverSchedulerOutput({
      config,
      result,
      // Live taint after the turn — the session snapshot is stale (GATEWAY-1).
      sessionTaint: getSessionTaint(),
      source: `cron:${job.id}`,
    });
    recordCronExecution(recordOpts, result);
    return result.ok;
  } catch (err) {
    if (ctx.closeAdmission && !ctx.closeAdmission(false)) return false;
    recordCronFailure(recordOpts, err);
    return false;
  }
}

/** Unix-minute bucket used as a cron occurrence key. */
function cronMinuteBucket(epochMs: number): number {
  return Math.floor(epochMs / 60_000);
}

/** Whether a recovery state forbids starting another cron attempt. */
function isCronRecoveryBlocked(state: string | undefined): boolean {
  return state === "paused" || state === "busy";
}

function promptDigest(job: CronJob): string {
  const source = job.workflowName
    ? JSON.stringify(
      job.runAt === undefined
        ? [job.task, job.workflowName]
        : [job.task, job.workflowName, job.runAt],
    )
    : job.task;
  return createHash("sha256").update(source).digest("hex");
}

function matchesAdmission(
  admission: SchedulerCronAdmission,
  job: CronJob | undefined,
): job is CronJob {
  if (
    !job?.enabled || admission.jobId !== job.id ||
    admission.classificationCeiling !== job.classificationCeiling ||
    admission.promptSha256 !== promptDigest(job)
  ) return false;
  if (job.runAt !== undefined) {
    return admission.occurrence === cronMinuteBucket(job.runAt);
  }
  const schedule = parseCronExpression(job.expression);
  return schedule.ok &&
    matchesNow(schedule.value, new Date(admission.occurrence * 60_000));
}

async function executeCronAdmission(
  config: SchedulerServiceConfig,
  cronManager: CronManager,
  admissions: SchedulerCronAdmissions,
  id: string,
  resumePaused = false,
): Promise<boolean> {
  const state = config.recoveryState?.(id);
  if (resumePaused ? state !== "paused" : isCronRecoveryBlocked(state)) {
    return false;
  }
  const claim = admissions.claim(id);
  if (!claim) return false;
  const { admission } = claim;
  const execution = schedulerExecutionIdentity(
    "cron",
    admission.jobId,
    admission.occurrence,
  );
  const currentJob = () =>
    cronManager.list().find(({ id }) => id === admission.jobId);
  const job = currentJob();
  if (
    job && !job.workflowName && !canRecoverScheduledSource(config, execution)
  ) {
    admissions.release(claim);
    return false;
  }
  if (id !== execution.id || !matchesAdmission(admission, job)) {
    if (resumePaused) admissions.release(claim);
    else admissions.finish(claim);
    return false;
  }
  if (job.workflowName) {
    // A workflow may have already performed side effects when interrupted.
    // Claim its occurrence once and leave deliberate retries to the operator.
    if (resumePaused) {
      admissions.release(claim);
      return false;
    }
    if (job.runAt !== undefined) {
      try {
        if (!await cronManager.claimOnce?.(job)) {
          admissions.finish(claim);
          return false;
        }
      } catch (error) {
        admissions.release(claim);
        throw error;
      }
    }
    if (!admissions.finish(claim)) return false;
    return await executeCronJob({ config, cronManager, job, execution });
  }
  return await executeCronJob({
    config,
    cronManager,
    job,
    execution: resumePaused
      ? { ...execution, resumeOnly: true, resumePaused: true }
      : execution,
    closeAdmission: (succeeded) => {
      if (!succeeded) {
        if (isCronRecoveryBlocked(config.recoveryState?.(id))) {
          admissions.release(claim);
          return false;
        }
      }
      return admissions.finish(claim) &&
        matchesAdmission(admission, currentJob());
    },
  });
}

function dueCronOccurrence(job: CronJob, now: Date): number | undefined {
  if (job.runAt !== undefined) {
    return job.runAt <= now.getTime() ? cronMinuteBucket(job.runAt) : undefined;
  }
  const schedule = parseCronExpression(job.expression);
  return schedule.ok && matchesNow(schedule.value, now)
    ? cronMinuteBucket(now.getTime())
    : undefined;
}

export async function resumeCronAdmission(
  config: SchedulerServiceConfig,
  cronManager: CronManager,
  id: string,
): Promise<boolean> {
  const admissions = config.cronAdmissions;
  if (!config.recoverTurn || !admissions) return false;
  return await executeCronAdmission(config, cronManager, admissions, id, true);
}

/** Check all cron jobs against the current time and fire matching ones. */
export function tickCronJobs(
  config: SchedulerServiceConfig,
  cronManager: CronManager,
  now = new Date(),
): void {
  const admissions = config.cronAdmissions;
  const due = new Map<string, SchedulerCronAdmission>();
  for (const job of cronManager.list()) {
    if (!job.enabled) continue;
    const occurrence = dueCronOccurrence(job, now);
    if (occurrence !== undefined) {
      const requiresAdmission = !!job.workflowName ||
        canRecoverScheduledSource(config, {
          kind: "cron",
          sourceId: job.id,
        });
      const execution = requiresAdmission || config.executionTracePath ||
          (config.recoverTurn && admissions)
        ? schedulerExecutionIdentity("cron", job.id, occurrence)
        : undefined;
      if (requiresAdmission && admissions && execution) {
        const admission = {
          id: execution.id,
          jobId: job.id,
          occurrence,
          promptSha256: promptDigest(job),
          classificationCeiling: job.classificationCeiling,
        };
        try {
          admissions.admit(admission);
          due.set(admission.id, admission);
        } catch {
          log.warn("Durable cron occurrence could not be admitted");
        }
        continue;
      }
      try {
        if (execution && config.recoverTurn && admissions?.has(execution.id)) {
          continue;
        }
      } catch {
        log.warn("Prior cron admission could not be verified");
        continue;
      }
      void runSchedulerOccurrence(
        config,
        execution,
        async () => {
          if (job.runAt !== undefined && !await cronManager.claimOnce?.(job)) {
            return;
          }
          await executeCronJob({ config, cronManager, job, execution });
        },
      );
    }
  }
  if (!admissions) return;
  try {
    for (
      const pending of admissions.available((id, { jobId }) => {
        const job = cronManager.list().find(({ id }) => id === jobId);
        if (job?.runAt !== undefined && job.runAt > now.getTime()) return false;
        if (!job || job.workflowName) return true;
        if (
          !canRecoverScheduledSource(config, { kind: "cron", sourceId: jobId })
        ) return false;
        return !isCronRecoveryBlocked(config.recoveryState?.(id));
      })
    ) due.set(pending.id, pending);
  } catch {
    log.warn("Durable cron admissions could not be read");
  }
  for (const candidate of due.values()) {
    void executeCronAdmission(config, cronManager, admissions, candidate.id)
      .catch(() => log.warn("Durable cron occurrence could not be recovered"));
  }
}
