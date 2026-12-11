/**
 * Live `scheduler` configuration.
 *
 * The scheduler service config (trigger timing, webhook sources, goal
 * completion, scheduler recovery) and the scheduled goal controller are
 * rebuilt together from one snapshot when `scheduler`, `agent_recovery`,
 * `sentinel` or `github` changes, then handed to the running service with
 * `reconfigure`. The service is never restarted: occurrences already running
 * keep the configuration they started with, replay protection and unchanged
 * rate limits are kept, and the trigger timer is rebuilt only when its own
 * settings changed.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import { createMessageStore } from "../../../../core/conversation/mod.ts";
import { createLogger, type Logger } from "../../../../core/logger/mod.ts";
import { createKeychain } from "../../../../core/secrets/keychain/keychain.ts";
import { createSchedulerService } from "../../../../scheduler/service.ts";
import { liveConfigRegistry } from "../live_config_registry.ts";
import type { StorageProvider } from "../../../../core/storage/provider.ts";
import type { CronManager } from "../../../../scheduler/cron/parser.ts";
import type {
  OrchestratorFactory,
  SchedulerService,
  SchedulerServiceConfig,
} from "../../../../scheduler/service_types.ts";
import { buildExecutionTracePayloadAuthorizer } from "../../factory/agent_recovery.ts";
import { buildManagedScheduledObservationGrant } from "../../factory/managed_scheduled_observation_grant.ts";
import { buildSchedulerConfig } from "../../factory/scheduler_config.ts";
import {
  buildSchedulerGoalCompletion,
  type SchedulerGoalController,
} from "../../factory/scheduler_goal_completion.ts";
import {
  buildSchedulerRecoveryHandlers,
  openSchedulerRecoveryAdmissions,
  type SchedulerRecoveryAdmissions,
} from "../../factory/scheduler_recovery.ts";
import { configuredSentinelWorkflowReader } from "../../factory/sentinel_workflow_source.ts";
import {
  type ConfigKey,
  createLiveSection,
  type LiveSection,
} from "../live_section.ts";

const log = createLogger("live-config");

/** Keys the scheduler configuration is derived from. */
export const SCHEDULER_KEYS: readonly ConfigKey[] = [
  "scheduler",
  "agent_recovery",
  "sentinel",
  "github",
];

/** Service wiring that does not come from triggerfish.yaml. */
export type SchedulerWiring = Omit<
  SchedulerServiceConfig,
  | "orchestratorFactory"
  | "executionTracePath"
  | "triggerMdPath"
  | "trigger"
  | "webhooks"
  | "goalCompletion"
  | "recoverTurn"
  | "recoveryEnabledForSource"
  | "recoveryState"
  | keyof SchedulerRecoveryAdmissions
>;

/** What the live scheduler needs besides the configuration. */
export interface LiveSchedulerDeps {
  readonly baseDir: string;
  readonly storage: StorageProvider;
  readonly cronManager: CronManager;
  /** Read lazily: the factory is created after the first goal controller. */
  readonly factory: () => OrchestratorFactory;
  readonly wiring: SchedulerWiring;
}

/** One snapshot's scheduler configuration and goal controller. */
export interface LiveSchedulerState {
  readonly goals?: SchedulerGoalController;
  readonly service: SchedulerServiceConfig;
}

/** Build the scheduled goal controller; throws on invalid goal settings. */
function buildScheduledGoals(
  config: TriggerFishConfig,
  deps: LiveSchedulerDeps,
): SchedulerGoalController | undefined {
  const { baseDir } = deps;
  const grants = config.scheduler?.goal_completion?.length &&
      config.sentinel?.scheduled_observation_reads?.length
    ? buildManagedScheduledObservationGrant(
      config,
      baseDir,
      deps.cronManager,
      buildExecutionTracePayloadAuthorizer(config, createKeychain()),
      configuredSentinelWorkflowReader(config, baseDir, createKeychain),
    )
    : undefined;
  return buildSchedulerGoalCompletion(
    config,
    baseDir,
    createMessageStore(deps.storage),
    grants,
  );
}

/** Open each admission journal once and reuse it across rebuilds. */
function admissionJournals(baseDir: string) {
  let opened: Required<SchedulerRecoveryAdmissions> | undefined;
  return (recovery: boolean): SchedulerRecoveryAdmissions => {
    opened ??= openSchedulerRecoveryAdmissions(baseDir);
    return recovery ? opened : { cronAdmissions: opened.cronAdmissions };
  };
}

/** Build the full service configuration for one snapshot. */
function buildServiceConfig(
  config: TriggerFishConfig,
  deps: LiveSchedulerDeps,
  parts: {
    goals?: SchedulerGoalController;
    admissions: (recovery: boolean) => SchedulerRecoveryAdmissions;
  },
): SchedulerServiceConfig {
  const base = buildSchedulerConfig(config, deps.baseDir, deps.factory());
  const recovery = config.agent_recovery?.scheduler === true;
  return {
    ...base,
    ...deps.wiring,
    goalCompletion: parts.goals,
    ...buildSchedulerRecoveryHandlers(config, deps.baseDir, createKeychain()),
    ...parts.admissions(recovery),
    webhooks: { ...base.webhooks, replayStorage: deps.storage },
  };
}

/** The running scheduler service and its live configuration. */
export interface LiveSchedulerService {
  readonly service: SchedulerService;
  readonly section: LiveSection<LiveSchedulerState>;
  /** Run a `/goal scheduler` command on the current goal controller. */
  readonly runGoalCommand: SchedulerGoalController["runCommand"];
}

/**
 * Create the scheduler service on the live configuration and register it,
 * so a config change reconfigures the running service in place.
 */
export function createLiveSchedulerService(
  config: TriggerFishConfig,
  deps: LiveSchedulerDeps,
): LiveSchedulerService {
  const section = createLiveScheduler(config, log, deps);
  const service = createSchedulerService(section.current().service);
  section.bind(service);
  liveConfigRegistry(config).track(section);
  return {
    service,
    section,
    runGoalCommand: (...args) =>
      section.current().goals?.runCommand(...args) ??
        Promise.resolve(undefined),
  };
}

/** Track the scheduler configuration and goal controller. */
export function createLiveScheduler(
  config: TriggerFishConfig,
  log: Logger,
  deps: LiveSchedulerDeps,
): LiveSection<LiveSchedulerState> & { bind(service: SchedulerService): void } {
  const admissions = admissionJournals(deps.baseDir);
  let service: SchedulerService | undefined;
  const section = createLiveSection<LiveSchedulerState>({
    name: "scheduler",
    keys: SCHEDULER_KEYS,
    initial: config,
    build(next) {
      const goals = buildScheduledGoals(next, deps);
      return {
        goals,
        service: buildServiceConfig(next, deps, { goals, admissions }),
      };
    },
    onSwap: (next) => service?.reconfigure?.(next.service),
    log,
  });
  return { ...section, bind: (target) => void (service = target) };
}
