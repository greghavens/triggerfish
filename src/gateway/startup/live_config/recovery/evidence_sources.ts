/**
 * Live Sentinel evidence sources: the GitHub workflow reader, repository
 * visibility reader, dependency review source and the execution-evidence
 * authorizer. They are rebuilt together when `sentinel`, `agent_recovery`
 * or `github` changes, and kept (same objects) when none of them did, so
 * grants compared by identity stay identical across unrelated reloads.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type { SecretStore } from "../../../../core/secrets/keychain/keychain.ts";
import { buildExecutionTracePayloadAuthorizer } from "../../factory/agent_recovery.ts";
import {
  configuredDependencyReview,
  configuredSentinelRepositoryVisibilityReader,
} from "../../factory/sentinel_repository_visibility_source.ts";
import { configuredSentinelWorkflowReader } from "../../factory/sentinel_workflow_source.ts";
import {
  type ConfigKey,
  createLiveSection,
  type LiveSection,
} from "../live_section.ts";

/** Keys the evidence sources are derived from. */
export const EVIDENCE_SOURCE_KEYS: readonly ConfigKey[] = [
  "sentinel",
  "agent_recovery",
  "github",
];

/** Evidence readers built from one configuration snapshot. */
export interface EvidenceSources {
  readonly readLiveWorkflow?: ReturnType<
    typeof configuredSentinelWorkflowReader
  >;
  readonly readRepositoryVisibility?: ReturnType<
    typeof configuredSentinelRepositoryVisibilityReader
  >;
  readonly dependencyReview?: ReturnType<typeof configuredDependencyReview>;
  readonly authorizeExecutionEvidence?: ReturnType<
    typeof buildExecutionTracePayloadAuthorizer
  >;
}

/** Secret access for the evidence readers. */
export interface EvidenceSourceDeps {
  readonly baseDir: string;
  /** Keychain for the execution-evidence authorizer. */
  readonly keychain: SecretStore;
  /** Fresh keychain per read, for the Sentinel GitHub readers. */
  readonly openKeychain: () => SecretStore;
}

/** Build every evidence source from one snapshot. */
export function buildEvidenceSources(
  config: TriggerFishConfig,
  deps: EvidenceSourceDeps,
): EvidenceSources {
  const { baseDir, keychain, openKeychain } = deps;
  return {
    readLiveWorkflow: configuredSentinelWorkflowReader(
      config,
      baseDir,
      openKeychain,
    ),
    readRepositoryVisibility: configuredSentinelRepositoryVisibilityReader(
      config,
      baseDir,
      openKeychain,
    ),
    dependencyReview: configuredDependencyReview(config, baseDir, openKeychain),
    authorizeExecutionEvidence: buildExecutionTracePayloadAuthorizer(
      config,
      keychain,
    ),
  };
}

/** Track the evidence sources; unchanged keys keep the same objects. */
export function createLiveEvidenceSources(
  config: TriggerFishConfig,
  log: Logger,
  deps: EvidenceSourceDeps,
): LiveSection<EvidenceSources> {
  return createLiveSection({
    name: "sentinel_evidence_sources",
    keys: EVIDENCE_SOURCE_KEYS,
    initial: config,
    build: (next) => buildEvidenceSources(next, deps),
    log,
  });
}

type WorkflowReader = NonNullable<EvidenceSources["readLiveWorkflow"]>;
type EvidenceAuthorizer = NonNullable<
  EvidenceSources["authorizeExecutionEvidence"]
>;

/**
 * A workflow reader that uses the current source on each read. With no
 * configured workflow reads it finds no grant, like an unmatched scope.
 */
export function liveWorkflowReader(
  sources: LiveSection<EvidenceSources>,
): WorkflowReader {
  return (request) =>
    sources.current().readLiveWorkflow?.(request) ??
      Promise.resolve(undefined);
}

/**
 * An authorizer that uses the current source on each check. With no
 * configured recovery repositories it denies, as no grant can match.
 */
export function liveExecutionEvidenceAuthorizer(
  sources: LiveSection<EvidenceSources>,
): EvidenceAuthorizer {
  return (payload, prior) =>
    sources.current().authorizeExecutionEvidence?.(payload, prior) ??
      Promise.resolve(false);
}
