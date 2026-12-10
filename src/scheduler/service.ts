/**
 * Scheduler service — ties together cron jobs, triggers, and webhooks.
 *
 * Runs a cron tick loop (every 60s), a periodic trigger that reads
 * TRIGGER.md, and handles inbound webhook HTTP requests. Each scheduled
 * execution spawns an isolated orchestrator session via the injected
 * OrchestratorFactory.
 *
 * Types and interfaces live in `service_types.ts`. Domain logic is
 * split across `service_cron.ts`, `service_trigger.ts`,
 * `service_webhooks.ts`, and `service_output.ts`.
 *
 * @module
 */

import { createAgentEventScheduler } from "./service_agent_events.ts";
import { createCronManager } from "./cron/cron.ts";
import type { CronManager } from "./cron/parser.ts";
import { createTrigger } from "./triggers/trigger.ts";
import type { Trigger } from "./triggers/trigger.ts";
import { createWebhookHandler } from "./webhooks/webhooks.ts";
import type { WebhookHandler } from "./webhooks/webhooks.ts";
import { createRateLimiter } from "./webhooks/rate_limiter.ts";
import type { RateLimiter } from "./webhooks/rate_limiter.ts";
import type { ReplayGuard } from "./webhooks/replay_guard.ts";
import {
  createSwappableReplayGuard,
  pruneRateLimiters,
  type SwappableReplayGuard,
  triggerTimerChanged,
} from "./service_reconfigure.ts";
import { createLogger } from "../core/logger/mod.ts";
import type {
  SchedulerService,
  SchedulerServiceConfig,
  WebhookDeliveryResult,
  WebhookRequestContext,
} from "./service_types.ts";
import { resumeCronAdmission, tickCronJobs } from "./service_cron.ts";
import {
  invokeTriggerCallback,
  recoverTriggerAdmissions,
  resumeTriggerAdmission,
} from "./service_trigger.ts";
import {
  runSchedulerOccurrence,
  schedulerExecutionIdentity,
} from "./service_execution.ts";
import {
  dispatchVerifiedWebhook,
  resumeWebhookExecution,
  verifyWebhookRecoveryBody,
  verifyWebhookRequest,
} from "./service_webhooks.ts";

// ─── Barrel re-exports from service_types.ts ─────────────────────────────────

export type {
  OrchestratorCreateOptions,
  OrchestratorFactory,
  SchedulerExecutionIdentity,
  SchedulerService,
  SchedulerServiceConfig,
  WebhookRequestContext,
  WebhookSourceConfig,
} from "./service_types.ts";

// ─── Mutable scheduler state ─────────────────────────────────────────────────

/** Mutable state shared across scheduler lifecycle methods. */
interface SchedulerState {
  cronTickId: ReturnType<typeof setInterval> | undefined;
  trigger: Trigger | undefined;
}

/** Bundled scheduler infrastructure passed to lifecycle helpers. */
interface SchedulerInfra {
  readonly state: SchedulerState;
  /** Replaced by `reconfigure`; each tick and occurrence reads it once. */
  config: SchedulerServiceConfig;
  readonly cronManager: CronManager;
  /** Whether `start` ran and `stop` has not. */
  running: boolean;
}

/** Options for processing an inbound webhook request. */
interface ProcessWebhookOptions {
  readonly config: SchedulerServiceConfig;
  readonly webhookHandler: WebhookHandler;
  readonly sourceId: string;
  readonly body: string;
  readonly context: WebhookRequestContext;
  readonly replayGuard: ReplayGuard;
  readonly getRateLimiter: (sourceId: string) => RateLimiter;
}

// ─── Lifecycle helpers ───────────────────────────────────────────────────────

const log = createLogger("scheduler");

/** Start the cron tick loop (immediate tick + every 60s). */
function startCronLoop(infra: SchedulerInfra): void {
  if (infra.state.cronTickId !== undefined) return;
  const tick = () => {
    tickCronJobs(infra.config, infra.cronManager);
    void recoverTriggerAdmissions(infra.config);
  };
  tick();
  infra.state.cronTickId = setInterval(tick, 60_000);
}

/** Start the trigger timer if enabled and not already running. */
function startTriggerLoop(infra: SchedulerInfra): void {
  const { state, config } = infra;
  if (!config.trigger.enabled || state.trigger !== undefined) return;
  state.trigger = createTrigger({
    intervalMs: config.trigger.intervalMinutes * 60 * 1000,
    callback: () => {
      const interval = config.trigger.intervalMinutes * 60_000;
      const occurrence = `periodic:${interval}:${
        Math.floor(Date.now() / interval)
      }`;
      // Each occurrence runs on the configuration current when it fires.
      const current = infra.config;
      const execution = current.recoverTurn || current.executionTracePath
        ? schedulerExecutionIdentity("trigger", "trigger", occurrence)
        : undefined;
      return runSchedulerOccurrence(
        current,
        execution,
        () => invokeTriggerCallback(current, execution, occurrence),
      );
    },
    classificationCeiling: config.trigger.classificationCeiling,
    quietHours: config.trigger.quietHours,
  });
  state.trigger.start();
}

/** Stop all running cron and trigger timers. */
function stopSchedulerTimers(state: SchedulerState): void {
  if (state.cronTickId !== undefined) {
    clearInterval(state.cronTickId);
    state.cronTickId = undefined;
  }
  if (state.trigger !== undefined) {
    state.trigger.stop();
    state.trigger = undefined;
  }
}

/** Webhook protection state that must survive a reconfigure. */
interface WebhookProtection {
  readonly replayGuard: SwappableReplayGuard;
  readonly rateLimiters: Map<string, RateLimiter>;
}

/**
 * Swap in a new configuration. Occurrences already running keep the config
 * they started with; the next tick, trigger, webhook or resume uses the new
 * one. Only the trigger timer is rebuilt, and only when its settings changed.
 */
function reconfigureScheduler(
  infra: SchedulerInfra,
  next: SchedulerServiceConfig,
  protection: WebhookProtection,
): void {
  const previous = infra.config;
  protection.replayGuard.reconfigure(previous.webhooks, next.webhooks);
  pruneRateLimiters(protection.rateLimiters, previous.webhooks, next.webhooks);
  infra.config = next;
  const retime = triggerTimerChanged(previous.trigger, next.trigger);
  if (retime && infra.state.trigger !== undefined) {
    infra.state.trigger.stop();
    infra.state.trigger = undefined;
  }
  if (retime && infra.running) startTriggerLoop(infra);
  log.info("Scheduler configuration replaced", {
    operation: "reconfigureScheduler",
    triggerRetimed: retime,
    triggerEnabled: next.trigger.enabled,
    webhooksEnabled: next.webhooks.enabled,
    webhookSources: Object.keys(next.webhooks.sources).length,
  });
}

/** Handle an inbound webhook HTTP request end-to-end. */
async function processWebhookRequest(
  options: ProcessWebhookOptions,
): Promise<WebhookDeliveryResult> {
  const {
    config,
    webhookHandler,
    sourceId,
    body,
    context,
    replayGuard,
    getRateLimiter,
  } = options;
  const validation = await verifyWebhookRequest({
    config,
    sourceId,
    body,
    context,
    replayGuard,
    getRateLimiter,
  });
  if (!validation.ok) return validation;
  const dispatched = await dispatchVerifiedWebhook(
    config,
    sourceId,
    body,
    validation.value,
    context.signature,
  );
  if (!dispatched.ok) return dispatched;
  const { delivered, executionId } = dispatched.value;
  if (delivered) {
    await webhookHandler.handleWebhookEvent(validation.value.event);
  }
  return { ok: true, value: undefined, ...(executionId && { executionId }) };
}

// ─── Service assembly ────────────────────────────────────────────────────────

/**
 * Create a scheduler service that manages cron jobs, triggers, and webhooks.
 *
 * The service uses the OrchestratorFactory to spawn isolated sessions
 * for each scheduled execution. Cron jobs are checked every 60 seconds.
 * The trigger reads TRIGGER.md and fires at the configured interval.
 */
export function createSchedulerService(
  initial: SchedulerServiceConfig,
): SchedulerService {
  const eventScheduler = createAgentEventScheduler(initial);
  const cronManager = initial.cronManager ?? createCronManager();
  const webhookHandler = createWebhookHandler();
  const state: SchedulerState = { cronTickId: undefined, trigger: undefined };
  const infra: SchedulerInfra = {
    state,
    config: initial,
    cronManager,
    running: false,
  };

  const replayGuard = createSwappableReplayGuard(initial.webhooks);
  const rateLimiters = new Map<string, RateLimiter>();

  function getRateLimiter(sourceId: string): RateLimiter {
    if (!rateLimiters.has(sourceId)) {
      const { webhooks } = infra.config;
      const source = webhooks.sources[sourceId];
      const rlConfig = source?.rateLimit ?? webhooks.rateLimit ?? {
        perMinute: 60,
        burst: 10,
      };
      rateLimiters.set(sourceId, createRateLimiter(rlConfig));
    }
    return rateLimiters.get(sourceId)!;
  }

  // Keep exact payloads out of model context, journals, and trace records.
  const recoveryBodies = new Map<
    string,
    { body: string; timer: ReturnType<typeof setTimeout> }
  >();
  function clearRecoveryBody(id: string) {
    const staged = recoveryBodies.get(id);
    if (staged) clearTimeout(staged.timer);
    recoveryBodies.delete(id);
    return staged?.body;
  }

  return {
    cronManager,
    webhookHandler,
    start: () => {
      infra.running = true;
      eventScheduler?.start();
      startCronLoop(infra);
      startTriggerLoop(infra);
    },
    stop: () => {
      infra.running = false;
      eventScheduler?.stop();
      stopSchedulerTimers(state);
      for (const id of recoveryBodies.keys()) clearRecoveryBody(id);
    },
    reconfigure: (next) =>
      reconfigureScheduler(infra, next, { replayGuard, rateLimiters }),
    currentTriggerConfig: () => infra.config.trigger,
    async runTrigger() {
      log.info("Forced trigger run requested");
      const config = infra.config;
      const occurrence = config.recoverTurn || config.executionTracePath
        ? `manual:${crypto.randomUUID()}`
        : undefined;
      const execution = occurrence
        ? schedulerExecutionIdentity("trigger", "trigger", occurrence)
        : undefined;
      await runSchedulerOccurrence(
        config,
        execution,
        () => invokeTriggerCallback(config, execution, occurrence),
      );
    },
    stageWebhookRecoveryBody: (id, body) => {
      if (recoveryBodies.size >= 8 && !recoveryBodies.has(id)) return false;
      if (!verifyWebhookRecoveryBody(infra.config, id, body)) return false;
      clearRecoveryBody(id);
      const timer = setTimeout(() => clearRecoveryBody(id), 5 * 60_000);
      Deno.unrefTimer(timer);
      recoveryBodies.set(id, { body, timer });
      return true;
    },
    resumeScheduledExecution: async (id) => {
      const config = infra.config;
      if (/^scheduler-webhook-[a-f0-9]{64}$/.test(id)) {
        const body = clearRecoveryBody(id);
        return body !== undefined &&
          (await resumeWebhookExecution(config, id, body, true)).ok;
      }
      if (/^scheduler-cron-[a-f0-9]{64}$/.test(id)) {
        return resumeCronAdmission(config, cronManager, id);
      }
      if (/^scheduler-trigger-[a-f0-9]{64}$/.test(id)) {
        return resumeTriggerAdmission(config, id);
      }
      return false;
    },
    resumeWebhookExecution: (executionId, body, resumePaused) =>
      resumeWebhookExecution(infra.config, executionId, body, resumePaused),
    handleWebhookRequest: (sourceId, body, context) =>
      processWebhookRequest({
        config: infra.config,
        webhookHandler,
        sourceId,
        body,
        context,
        replayGuard,
        getRateLimiter,
      }),
  };
}
