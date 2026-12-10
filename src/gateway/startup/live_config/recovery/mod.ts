/**
 * Live recovery settings: evidence sources, owner/delegated/team recovery
 * executors and delegated goal completion.
 * @module
 */

export {
  buildEvidenceSources,
  createLiveEvidenceSources,
  EVIDENCE_SOURCE_KEYS,
  type EvidenceSourceDeps,
  type EvidenceSources,
  liveExecutionEvidenceAuthorizer,
  liveWorkflowReader,
} from "./evidence_sources.ts";
export {
  buildDelegatedRecovery,
  createLiveOwnerRecovery,
  liveDelegatedRecoveryResolver,
  liveOwnerTurnRecovery,
  type OwnerRecovery,
  type OwnerRecoveryDeps,
  RECOVERY_KEYS,
} from "./owner_recovery.ts";
export {
  buildTeamRecoverySettings,
  createLiveTeamRecovery,
  liveTeamRecoveryOptions,
  registerLiveTeamRecovery,
  type TeamRecoveryDeps,
  type TeamRecoverySettings,
} from "./team_recovery.ts";
export {
  buildDelegatedGoals,
  createLiveDelegatedGoals,
  DELEGATED_GOAL_KEYS,
  type DelegatedGoalDeps,
  type DelegatedGoals,
} from "./delegated_goals.ts";
