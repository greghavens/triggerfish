/**
 * The live sections shared by the main chat session and the Sentinel
 * runtime: evidence sources, owner/delegated recovery executors and Sentinel
 * settings. Created once per gateway configuration and registered with its
 * live-config registry.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config_types.ts";
import type { Logger } from "../../../core/logger/mod.ts";
import {
  createKeychain,
  type SecretStore,
} from "../../../core/secrets/keychain/keychain.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import { liveConfigRegistry } from "./live_config_registry.ts";
import type { LiveSection } from "./live_section.ts";
import {
  createLiveEvidenceSources,
  type EvidenceSources,
} from "./recovery/evidence_sources.ts";
import {
  createLiveOwnerRecovery,
  type OwnerRecovery,
} from "./recovery/owner_recovery.ts";
import {
  createLiveSentinelSettings,
  type SentinelSettingReaders,
  sentinelSettingReaders,
} from "./sentinel/sentinel_settings.ts";

/** Shared live sections of one gateway. */
export interface GatewayLiveSections {
  readonly evidence: LiveSection<EvidenceSources>;
  readonly recovery: LiveSection<OwnerRecovery>;
  readonly sentinel: SentinelSettingReaders;
}

/** What the shared sections need besides the configuration. */
export interface GatewayLiveSectionDeps {
  readonly baseDir: string;
  readonly log: Logger;
  readonly keychain: SecretStore;
  readonly providers: LlmProviderRegistry;
  readonly ownerTaint: () => ClassificationLevel;
}

const created = new WeakMap<TriggerFishConfig, GatewayLiveSections>();

/** Build and register the shared sections. */
function registerGatewaySections(
  config: TriggerFishConfig,
  deps: GatewayLiveSectionDeps,
): GatewayLiveSections {
  const registry = liveConfigRegistry(config);
  const access = {
    baseDir: deps.baseDir,
    keychain: deps.keychain,
    openKeychain: createKeychain,
  };
  return {
    evidence: registry.track(
      createLiveEvidenceSources(config, deps.log, access),
    ),
    recovery: registry.track(
      createLiveOwnerRecovery(config, deps.log, {
        ...access,
        ownerTaint: deps.ownerTaint,
      }),
    ),
    sentinel: sentinelSettingReaders(
      registry.track(
        createLiveSentinelSettings(config, deps.log, deps.providers),
      ),
    ),
  };
}

/** The shared live sections for this gateway config, created on first use. */
export function gatewayLiveSections(
  config: TriggerFishConfig,
  deps: GatewayLiveSectionDeps,
): GatewayLiveSections {
  let sections = created.get(config);
  if (!sections) {
    sections = registerGatewaySections(config, deps);
    created.set(config, sections);
  }
  return sections;
}
