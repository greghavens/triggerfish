/**
 * Keeps the integrations (Google, GitHub, CalDAV, Notion, X, Obsidian) in
 * step with the live configuration.
 *
 * - Tool-prefix classifications are replaced in place when the file is
 *   committed, so a tightened classification applies to the next tool call.
 * - Executors that hold config (CalDAV, Notion, X, Obsidian) are rebuilt when
 *   their slice changes. A call already running finishes on the executor it
 *   started with; the next call waits for the rebuilt one.
 * - Service availability (which tool groups are offered) is recomputed.
 *
 * An integration classification that is not a classification level rejects
 * the whole file, so no integration ever runs with an unparsed level.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  type ClassificationLevel,
  parseClassification,
} from "../../../core/types/classification.ts";
import { mapToolPrefixClassifications } from "../../../agent/orchestrator/orchestrator_types.ts";
import type { SubsystemExecutor } from "../../tools/executor/executor_types.ts";
import type { ServiceAvailability } from "../../tools/defs/service_availability.ts";
import {
  clearRepoClassificationCache,
  getCachedRepoClassification,
} from "../../../integrations/github/client_http.ts";
import { configSliceChanged, subscribeConfig } from "./config_bus.ts";

const log = createLogger("integration-reload");

/**
 * Build an executor from one configuration; undefined when the integration
 * is not configured there.
 */
export type ExecutorBuilder = (
  config: Readonly<TriggerFishConfig>,
) => Promise<
  | ((
    name: string,
    input: Record<string, unknown>,
  ) => Promise<string | null>)
  | undefined
>;

/** A stable executor whose implementation can be rebuilt in place. */
export interface ReloadableExecutor {
  /** Delegates to the current implementation; null when not configured. */
  readonly executor: SubsystemExecutor;
  /** Rebuild from the given configuration; the next call waits for it. */
  reload(config: Readonly<TriggerFishConfig>): void;
}

/**
 * Build an executor from the startup configuration and return a stable
 * wrapper that can be rebuilt. A failed rebuild is logged and leaves the
 * integration unavailable.
 */
export async function createReloadableExecutor(
  integration: string,
  config: Readonly<TriggerFishConfig>,
  build: ExecutorBuilder,
): Promise<ReloadableExecutor> {
  let current = Promise.resolve(await build(config));
  return {
    async executor(name, input) {
      const implementation = await current;
      return implementation ? await implementation(name, input) : null;
    },
    reload(next) {
      current = build(next).catch((err: unknown) => {
        log.error("Integration executor rebuild failed after config reload", {
          operation: "reloadIntegrationExecutor",
          integration,
          err,
        });
        return undefined;
      });
    },
  };
}

/** Each rebuilt executor and the config slice it is built from. */
export interface ReloadableIntegration {
  readonly name: string;
  readonly select: (config: Readonly<TriggerFishConfig>) => unknown;
  readonly executor: ReloadableExecutor;
}

/**
 * Rebuild each integration executor whose slice changed. The rebuild starts
 * at commit, before any call can see the new configuration.
 */
export function subscribeIntegrationExecutors(
  config: TriggerFishConfig,
  integrations: readonly ReloadableIntegration[],
): () => void {
  return subscribeConfig(config, {
    name: "integrations.executors",
    stage(previous, next) {
      const changed = integrations.filter(({ select }) =>
        configSliceChanged(previous, next, select)
      );
      if (!changed.length) return;
      return {
        commit() {
          for (const { name, executor } of changed) {
            log.info("Integration executor rebuilding after config reload", {
              operation: "reloadIntegrationExecutor",
              integration: name,
            });
            executor.reload(next);
          }
        },
      };
    },
  });
}

/** Throw when a classification value is set but is not a level. */
function requireLevel(key: string, value: unknown): void {
  if (value === undefined) return;
  if (!parseClassification(String(value)).ok) {
    throw new Error(`${key} is not a valid classification`);
  }
}

/** Throw when any integration classification could not be enforced. */
export function validateIntegrationClassifications(
  config: Readonly<TriggerFishConfig>,
): void {
  requireLevel("google.classification", config.google?.classification);
  requireLevel("github.classification", config.github?.classification);
  requireLevel("x.classification", config.x?.classification);
  requireLevel("caldav.classification", config.caldav?.classification);
  requireLevel(
    "notion.classification_floor",
    config.notion?.classification_floor,
  );
  const obsidian = config.plugins?.obsidian;
  requireLevel("plugins.obsidian.classification", obsidian?.classification);
  for (
    const [repo, level] of Object.entries(
      config.github?.classification_overrides ?? {},
    )
  ) requireLevel(`github.classification_overrides.${repo}`, level);
}

/** The config keys the prefix classification map is built from. */
function classificationSlice(config: Readonly<TriggerFishConfig>) {
  return [
    config.google,
    config.github,
    config.caldav,
    config.x,
    config.plugins?.obsidian,
  ];
}

/** Replace the entries one map built from `before` with those from `after`. */
function replacePrefixes(
  target: Map<string, ClassificationLevel>,
  before: ReadonlyMap<string, ClassificationLevel>,
  after: ReadonlyMap<string, ClassificationLevel>,
): void {
  for (const prefix of before.keys()) {
    if (!after.has(prefix)) target.delete(prefix);
  }
  for (const [prefix, level] of after) target.set(prefix, level);
}

/**
 * Keep a pair of prefix classification maps in step with the integration
 * classifications. Plugin and MCP prefixes in the same maps are untouched.
 */
export function subscribeIntegrationClassifications(
  config: TriggerFishConfig,
  maps: {
    readonly all: Map<string, ClassificationLevel>;
    readonly integrations: Map<string, ClassificationLevel>;
  },
): () => void {
  return subscribeConfig(config, {
    name: "integrations.classification",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, classificationSlice)) return;
      validateIntegrationClassifications(next);
      const before = mapToolPrefixClassifications(previous);
      const after = mapToolPrefixClassifications(next);
      return {
        commit() {
          replacePrefixes(maps.all, before.all, after.all);
          replacePrefixes(
            maps.integrations,
            before.integrations,
            after.integrations,
          );
          log.warn("Integration classifications changed by config reload", {
            operation: "reloadIntegrationClassifications",
            classifications: Object.fromEntries(after.integrations),
          });
        },
      };
    },
  });
}

/** Availability keys an integration reload owns. */
const INTEGRATION_SERVICES = [
  "google",
  "github",
  "caldav",
  "notion",
  "x",
  "obsidian",
] as const;

/**
 * Recompute which integrations are available after their config changes,
 * updating the shared availability record in place.
 */
export function subscribeIntegrationAvailability(
  config: TriggerFishConfig,
  availability: ServiceAvailability,
  detect: (config: TriggerFishConfig) => Promise<ServiceAvailability>,
): () => void {
  return subscribeConfig(config, {
    name: "integrations.availability",
    async apply(previous, next) {
      if (!configSliceChanged(previous, next, integrationSlice)) return;
      const detected = await detect(next);
      for (const service of INTEGRATION_SERVICES) {
        Object.assign(availability, { [service]: detected[service] });
      }
    },
  });
}

/** The config keys service availability is detected from. */
function integrationSlice(config: Readonly<TriggerFishConfig>) {
  return [config.caldav, config.notion, config.x, config.plugins?.obsidian];
}

/**
 * Classify a GitHub repo for command resources: the live configured override
 * first, then the level cached from the repo's metadata.
 */
export function createLiveRepoClassifier(
  config: TriggerFishConfig,
): (repoFullName: string) => ClassificationLevel | null {
  return (repoFullName) => {
    const override = config.github?.classification_overrides?.[repoFullName];
    const parsed = override === undefined
      ? undefined
      : parseClassification(override);
    if (parsed?.ok) return parsed.value;
    return getCachedRepoClassification(repoFullName);
  };
}

const repoCacheSubscribed = new WeakSet<object>();

/**
 * Drop cached repo classifications when the overrides change, so every repo
 * is classified from the live overrides at its next call. Once per config.
 */
export function subscribeRepoClassificationOverrides(
  config: TriggerFishConfig,
): void {
  if (repoCacheSubscribed.has(config)) return;
  repoCacheSubscribed.add(config);
  subscribeConfig(config, {
    name: "github.classification_overrides",
    stage(previous, next) {
      const select = (c: Readonly<TriggerFishConfig>) =>
        c.github?.classification_overrides;
      if (!configSliceChanged(previous, next, select)) return;
      return {
        commit() {
          clearRepoClassificationCache();
          log.warn(
            "GitHub repo classification overrides changed by config reload",
            {
              operation: "reloadRepoClassificationOverrides",
              repos: Object.keys(next.github?.classification_overrides ?? {}),
            },
          );
        },
      };
    },
  });
}
