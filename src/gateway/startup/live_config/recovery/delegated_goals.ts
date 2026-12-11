/**
 * Live `delegated_goal_completion`.
 *
 * The goal controller is rebuilt when the goal list, the Sentinel
 * observation grants it binds, agent recovery or GitHub settings change.
 * Each delegated orchestrator reads the controller once when it is created,
 * so a running subagent or team member keeps the goals it started with.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import { createMessageStore } from "../../../../core/conversation/mod.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type { SecretStore } from "../../../../core/secrets/keychain/keychain.ts";
import type { StorageProvider } from "../../../../core/storage/provider.ts";
import { buildExecutionTracePayloadAuthorizer } from "../../factory/agent_recovery.ts";
import { buildDelegatedGoalCompletion } from "../../factory/delegated_goal_completion.ts";
import { buildManagedDelegatedObservationGrant } from "../../factory/managed_delegated_observation_grant.ts";
import { configuredSentinelWorkflowReader } from "../../factory/sentinel_workflow_source.ts";
import {
  type ConfigKey,
  createLiveSection,
  type LiveSection,
} from "../live_section.ts";

/** Keys the delegated goal controller is derived from. */
export const DELEGATED_GOAL_KEYS: readonly ConfigKey[] = [
  "delegated_goal_completion",
  "sentinel",
  "agent_recovery",
  "github",
];

/** The delegated goal controller, absent when no goals are configured. */
export type DelegatedGoals = ReturnType<typeof buildDelegatedGoalCompletion>;

/** What the delegated goal controller needs besides the configuration. */
export interface DelegatedGoalDeps {
  readonly baseDir: string;
  readonly storage?: StorageProvider;
  readonly keychain: SecretStore;
  /**
   * The live `models` section. The observation grant compares team members
   * against the current primary model, which is not one of this section's
   * keys; without it the snapshot's `models` is used.
   */
  readonly readModels?: () => TriggerFishConfig["models"];
}

/** The grant's view of a snapshot, with `models` read live when possible. */
function withLiveModels(
  config: TriggerFishConfig,
  readModels?: () => TriggerFishConfig["models"],
): Pick<TriggerFishConfig, "sentinel" | "models" | "agent_recovery"> {
  return {
    sentinel: config.sentinel,
    agent_recovery: config.agent_recovery,
    get models() {
      return readModels?.() ?? config.models;
    },
  };
}

/** Build the controller for one snapshot; throws on invalid goals. */
export function buildDelegatedGoals(
  config: TriggerFishConfig,
  deps: DelegatedGoalDeps,
): DelegatedGoals {
  const { baseDir, storage, keychain } = deps;
  return buildDelegatedGoalCompletion(
    baseDir,
    config.delegated_goal_completion,
    storage ? createMessageStore(storage) : undefined,
    config.delegated_goal_completion?.length
      ? buildManagedDelegatedObservationGrant(
        withLiveModels(config, deps.readModels),
        baseDir,
        storage,
        buildExecutionTracePayloadAuthorizer(config, keychain),
        configuredSentinelWorkflowReader(config, baseDir, () => keychain),
      )
      : undefined,
  );
}

/** Track the delegated goal controller. */
export function createLiveDelegatedGoals(
  config: TriggerFishConfig,
  log: Logger,
  deps: DelegatedGoalDeps,
): LiveSection<DelegatedGoals> {
  return createLiveSection({
    name: "delegated_goal_completion",
    keys: DELEGATED_GOAL_KEYS,
    initial: config,
    build: (next) =>
      buildDelegatedGoals(next, {
        readModels: () => config.models,
        ...deps,
      }),
    log,
  });
}
