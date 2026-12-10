/**
 * Live owner-chat and delegated-subagent recovery executors.
 *
 * The executors depend on `agent_recovery`, `delegated_goal_completion`,
 * `scheduler` goal criteria, Sentinel observation grants and `github`. They
 * are rebuilt when any of those change. Each recovery reads the current
 * executor once when it starts and runs to completion on it.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type { SecretStore } from "../../../../core/secrets/keychain/keychain.ts";
import type { DelegatedObservationSource } from "../../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../../core/types/classification.ts";
import type { OwnerAgentRecoveryExecutor } from "../../../chat_session_config.ts";
import {
  buildExecutionTracePayloadAuthorizer,
  buildWorkflowRecoveryExecutor,
} from "../../factory/agent_recovery.ts";
import { configuredSentinelWorkflowReader } from "../../factory/sentinel_workflow_source.ts";
import {
  type ConfigKey,
  createLiveSection,
  type LiveSection,
} from "../live_section.ts";

/** Keys the recovery executors are derived from. */
export const RECOVERY_KEYS: readonly ConfigKey[] = [
  "agent_recovery",
  "delegated_goal_completion",
  "scheduler",
  "sentinel",
  "github",
];

/** Recovery executors built from one configuration snapshot. */
export interface OwnerRecovery {
  /** The snapshot the executors were built from. */
  readonly config: TriggerFishConfig;
  readonly ownerTurn?: OwnerAgentRecoveryExecutor;
  readonly delegated?: OwnerAgentRecoveryExecutor;
}

/** What the recovery executors need besides the configuration. */
export interface OwnerRecoveryDeps {
  readonly baseDir: string;
  readonly keychain: SecretStore;
  readonly openKeychain: () => SecretStore;
  readonly ownerTaint: () => ClassificationLevel;
}

/** Build the owner-chat executor; throws on invalid recovery settings. */
function buildOwnerTurnRecovery(
  config: TriggerFishConfig,
  deps: OwnerRecoveryDeps,
): OwnerAgentRecoveryExecutor | undefined {
  return buildWorkflowRecoveryExecutor(
    config,
    deps.baseDir,
    deps.keychain,
    deps.ownerTaint,
    undefined,
    true,
    {
      readLiveWorkflow: configuredSentinelWorkflowReader(
        config,
        deps.baseDir,
        deps.openKeychain,
      ),
      authorizeExecutionTracePayload: buildExecutionTracePayloadAuthorizer(
        config,
        deps.keychain,
      ),
    },
  );
}

/** Build the delegated executor for one source, or the default one. */
export function buildDelegatedRecovery(
  config: TriggerFishConfig,
  deps: Pick<OwnerRecoveryDeps, "baseDir" | "keychain">,
  source?: DelegatedObservationSource,
): OwnerAgentRecoveryExecutor | undefined {
  return buildWorkflowRecoveryExecutor(
    config,
    deps.baseDir,
    deps.keychain,
    undefined,
    source,
    false,
    { checklistRole: "delegated" },
  );
}

/** Track the recovery executors; invalid settings keep the running ones. */
export function createLiveOwnerRecovery(
  config: TriggerFishConfig,
  log: Logger,
  deps: OwnerRecoveryDeps,
): LiveSection<OwnerRecovery> {
  return createLiveSection({
    name: "agent_recovery",
    keys: RECOVERY_KEYS,
    initial: config,
    build: (next) => ({
      config: next,
      ownerTurn: buildOwnerTurnRecovery(next, deps),
      delegated: buildDelegatedRecovery(next, deps),
    }),
    log,
  });
}

/** Message when owner-chat recovery is not configured. */
const OWNER_RECOVERY_UNAVAILABLE = "Durable chat execution is unavailable.";

/** Owner-chat recovery that uses the executor current when it starts. */
export function liveOwnerTurnRecovery(
  recovery: LiveSection<OwnerRecovery>,
): OwnerAgentRecoveryExecutor {
  return (...args) => {
    const run = recovery.current().ownerTurn;
    return run
      ? run(...args)
      : Promise.resolve({ ok: false, error: OWNER_RECOVERY_UNAVAILABLE });
  };
}

/** Resolve the delegated executor for a source from the current snapshot. */
export function liveDelegatedRecoveryResolver(
  recovery: LiveSection<OwnerRecovery>,
  deps: Pick<OwnerRecoveryDeps, "baseDir" | "keychain">,
): (
  source: DelegatedObservationSource,
) => OwnerAgentRecoveryExecutor | undefined {
  return (source) => {
    const current = recovery.current();
    return buildDelegatedRecovery(current.config, deps, source) ??
      current.delegated;
  };
}
