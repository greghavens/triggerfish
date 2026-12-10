/**
 * Live team-member recovery settings.
 *
 * `agent_recovery.team`, background checklists, team observation grants and
 * delegated goal criteria are read from the accepted snapshot whenever a
 * member is spawned or a recovery starts. Disabling team recovery makes new
 * members non-recoverable and refuses new recoveries; a recovery already
 * running keeps the executor it started with.
 *
 * @module
 */

import { join } from "@std/path";
import { createHash } from "node:crypto";
import {
  selectSentinelTeamObservationRead,
  sentinelLocalObservationKind,
  type TriggerFishConfig,
} from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type { SecretStore } from "../../../../core/secrets/keychain/keychain.ts";
import type { AgentRecoveryExecutor } from "../../../../core/agent_recovery.ts";
import { buildWorkflowRecoveryExecutor } from "../../factory/agent_recovery.ts";
import type { TeamRecoveryOptions } from "../../factory/team_recovery.ts";
import { createLiveSection, type LiveSection } from "../live_section.ts";
import { liveConfigRegistry } from "../live_config_registry.ts";
import { RECOVERY_KEYS } from "./owner_recovery.ts";

/** Team recovery decisions derived from one snapshot. */
export interface TeamRecoverySettings {
  readonly config: TriggerFishConfig;
  readonly run?: AgentRecoveryExecutor;
  readonly checklists: boolean;
  readonly goalProof: boolean;
  /** Whether any form of team recovery is on. */
  readonly enabled: boolean;
}

/** What team recovery needs besides the configuration. */
export interface TeamRecoveryDeps {
  readonly baseDir: string;
  readonly keychain: SecretStore;
}

/** True when team observation grants name a local Sentinel observation. */
function hasLocalTeamEvidence(config: TriggerFishConfig): boolean {
  return config.agent_recovery?.team === true &&
    config.sentinel?.team_observation_reads?.some(({ observation_id }) =>
        sentinelLocalObservationKind(observation_id)
      ) === true;
}

/** True when an operator goal accepts a committed team observation. */
function hasTeamObservationGoal(config: TriggerFishConfig): boolean {
  return config.delegated_goal_completion?.some(({ policy, criteria }) =>
    policy === "operator" &&
    criteria.some(({ kind, tool }) =>
      kind === "team" && tool === "read_committed_observation"
    )
  ) === true;
}

/** Derive the team recovery settings; throws on invalid recovery config. */
export function buildTeamRecoverySettings(
  config: TriggerFishConfig,
  deps: TeamRecoveryDeps,
): TeamRecoverySettings {
  const team = config.agent_recovery?.team === true;
  const run = team
    ? buildWorkflowRecoveryExecutor(config, deps.baseDir, deps.keychain)
    : undefined;
  const local = hasLocalTeamEvidence(config);
  const checklists = team &&
    config.agent_recovery?.background_checklists === true;
  const goalProof = (run !== undefined || local) &&
    hasTeamObservationGoal(config);
  return {
    config,
    run,
    checklists,
    goalProof,
    enabled: run !== undefined || local || checklists,
  };
}

/** Track the team recovery settings. */
export function createLiveTeamRecovery(
  config: TriggerFishConfig,
  log: Logger,
  deps: TeamRecoveryDeps,
): LiveSection<TeamRecoverySettings> {
  return createLiveSection({
    name: "agent_recovery.team",
    keys: RECOVERY_KEYS,
    initial: config,
    build: (next) => buildTeamRecoverySettings(next, deps),
    log,
  });
}

/** Digest of the primary model a recovered member must still use. */
function primaryProfileBinding(read: () => TriggerFishConfig): string {
  const { provider, model } = read().models.primary;
  return createHash("sha256").update(JSON.stringify([provider, model]))
    .digest("hex");
}

/** Bind an isolated team delivery to its observation grant. */
function bindTeamObservationRun(
  settings: TeamRecoverySettings,
  deps: TeamRecoveryDeps,
  source: Parameters<NonNullable<TeamRecoveryOptions["bindObservationRun"]>>,
): AgentRecoveryExecutor | undefined {
  const [teamSource, authorizeObservationScope] = source;
  return buildWorkflowRecoveryExecutor(
    settings.config,
    deps.baseDir,
    deps.keychain,
    undefined,
    teamSource,
    false,
    {
      authorizeObservationScope,
      ...((settings.checklists || settings.goalProof) &&
        { checklistRole: "team" }),
    },
  );
}

/**
 * Create, register and return live team recovery options for the shared
 * gateway config. The primary-model binding reads the live config.
 */
export function registerLiveTeamRecovery(
  config: TriggerFishConfig,
  log: Logger,
  deps: TeamRecoveryDeps,
): TeamRecoveryOptions {
  const registry = liveConfigRegistry(config);
  const settings = registry.track(createLiveTeamRecovery(config, log, deps));
  return liveTeamRecoveryOptions(settings, deps, registry.read);
}

/**
 * Team recovery options whose fields read the current settings on each use.
 * The primary-model binding follows the live config, so a changed primary
 * fails closed for members created before it.
 */
export function liveTeamRecoveryOptions(
  settings: LiveSection<TeamRecoverySettings>,
  deps: TeamRecoveryDeps,
  readConfig: () => TriggerFishConfig,
): TeamRecoveryOptions {
  return {
    path: join(deps.baseDir, "team-recovery.db"),
    enabled: () => settings.current().enabled,
    get profileBinding() {
      return primaryProfileBinding(readConfig);
    },
    get run() {
      return settings.current().run;
    },
    get exactChecklists() {
      return settings.current().checklists;
    },
    get observationGoalProof() {
      return settings.current().goalProof;
    },
    observationGrant: (source) =>
      selectSentinelTeamObservationRead(
        settings.current().config.sentinel?.team_observation_reads,
        source,
      ),
    bindObservationRun: (...source) =>
      bindTeamObservationRun(settings.current(), deps, source),
  };
}
