/**
 * Scheduler service configuration builder.
 *
 * Transforms the YAML config's scheduler section into a typed
 * SchedulerServiceConfig with sensible defaults.
 * @module
 */

import { join } from "@std/path";
import type { TriggerFishConfig } from "../../../core/config.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type {
  OrchestratorFactory,
  SchedulerServiceConfig,
  WebhookSourceConfig,
} from "../../../scheduler/service_types.ts";

/** Build webhook sources map from config. */
function buildWebhookSources(
  config: TriggerFishConfig,
): Record<string, WebhookSourceConfig> {
  const sources: Record<string, WebhookSourceConfig> = {};
  const webhookSources = config.scheduler?.webhooks?.sources;
  if (!webhookSources) return sources;

  for (const [id, src] of Object.entries(webhookSources)) {
    sources[id] = {
      secret: src.secret,
      classification: src.classification as ClassificationLevel,
      allowBodySignature: src.allow_body_signature === true,
    };
  }
  return sources;
}

/** Determine whether triggers are enabled from config. */
export function resolveSchedulerTriggerConfig(
  config: TriggerFishConfig,
): SchedulerServiceConfig["trigger"] {
  const trigger = config.scheduler?.trigger;
  const intervalMinutes = trigger?.interval_minutes ?? 30;
  return {
    enabled: (trigger?.enabled ?? true) && intervalMinutes !== 0,
    intervalMinutes,
    quietHours: {
      start: trigger?.quiet_hours?.start ?? 22,
      end: trigger?.quiet_hours?.end ?? 7,
    },
    classificationCeiling: (trigger?.classification_ceiling ??
      "CONFIDENTIAL") as ClassificationLevel,
  };
}

/**
 * Build a SchedulerServiceConfig from the YAML config with defaults.
 */
export function buildSchedulerConfig(
  config: TriggerFishConfig,
  baseDir: string,
  factory: OrchestratorFactory,
): SchedulerServiceConfig {
  const sched = config.scheduler;

  return {
    orchestratorFactory: factory,
    executionTracePath: join(baseDir, "execution-traces.db"),
    triggerMdPath: join(baseDir, "TRIGGER.md"),
    trigger: resolveSchedulerTriggerConfig(config),
    webhooks: {
      enabled: sched?.webhooks?.enabled ?? false,
      sources: buildWebhookSources(config),
      maxAgeMs: sched?.webhooks?.max_age_ms,
      replayGuardSize: sched?.webhooks?.replay_guard_size,
    },
  };
}
