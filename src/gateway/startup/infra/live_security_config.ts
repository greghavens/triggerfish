/**
 * Filesystem path classification and tool floor overrides that follow the
 * live configuration.
 *
 * Every path classifier and tool floor check reads the objects built here on
 * each call, and a config reload replaces their contents in place, so a
 * changed `filesystem` or `tools` section applies to the next tool call. A
 * call already running keeps the decision it was given. An entry that is not
 * a valid classification rejects the whole file.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../core/config.ts";
import type { createLogger } from "../../../core/logger/mod.ts";
import {
  createToolFloorRegistry,
  type ToolFloorRegistry,
} from "../../../core/security/tool_floors.ts";
import {
  type ClassificationLevel,
  parseClassification,
} from "../../../core/types/classification.ts";
import { buildFilesystemPathMap } from "../bootstrap.ts";
import { configSliceChanged, subscribeConfig } from "../services/config_bus.ts";

/** A classification level, or a getter for the live one. */
export type ClassificationSource =
  | ClassificationLevel
  | (() => ClassificationLevel);

/** The level a source holds right now. */
export function currentClassification(
  source: ClassificationSource,
): ClassificationLevel {
  return typeof source === "function" ? source() : source;
}

/** Filesystem and tool-floor security that follows the live configuration. */
export interface LiveSecurityConfig {
  /** Path pattern classifications; replaced in place on reload. */
  readonly fsPathMap: Map<string, ClassificationLevel>;
  /** The default classification of unmapped paths, read on each use. */
  readonly fsDefault: () => ClassificationLevel;
  /** Tool floors with the live enterprise overrides. */
  readonly toolFloorRegistry: ToolFloorRegistry;
}

/** Throw when any value of a level map is not a classification. */
function requireLevels(
  section: string,
  entries: Readonly<Record<string, unknown>> | undefined,
): void {
  for (const [key, value] of Object.entries(entries ?? {})) {
    if (!parseClassification(String(value)).ok) {
      throw new Error(`${section} has an invalid classification for ${key}`);
    }
  }
}

/** Validate the filesystem section and parse its classifications. */
function parseFilesystemSection(filesystem: TriggerFishConfig["filesystem"]) {
  requireLevels("filesystem.paths", filesystem?.paths);
  const scalars = { default: filesystem?.default };
  requireLevels(
    "filesystem",
    filesystem?.default === undefined ? undefined : scalars,
  );
  return buildFilesystemPathMap(
    filesystem as Record<string, unknown> | undefined,
  );
}

/** The valid floor overrides of a tools section. */
function toolFloorOverrides(
  tools: TriggerFishConfig["tools"],
): Map<string, ClassificationLevel> {
  const overrides = new Map<string, ClassificationLevel>();
  for (const [tool, level] of Object.entries(tools?.floors ?? {})) {
    const parsed = parseClassification(level);
    if (parsed.ok) overrides.set(tool, parsed.value);
  }
  return overrides;
}

/** Replace a map's entries in place, keeping the new order. */
function replaceEntries<K, V>(target: Map<K, V>, source: ReadonlyMap<K, V>) {
  target.clear();
  for (const [key, value] of source) target.set(key, value);
}

/** Warn when unmapped paths default to PUBLIC. */
function warnPublicDefault(
  fsDefault: ClassificationLevel,
  log: Pick<ReturnType<typeof createLogger>, "warn">,
): void {
  if (fsDefault !== "PUBLIC") return;
  log.warn(
    "filesystem.default is set to PUBLIC — all unmapped paths are accessible at PUBLIC level",
    { operation: "filesystemSecurity", fsDefault },
  );
}

/** Mutable state behind a live security config. */
interface SecurityState {
  readonly fsPathMap: Map<string, ClassificationLevel>;
  fsDefault: ClassificationLevel;
  readonly floors: Map<string, ClassificationLevel>;
}

/** Subscribe the filesystem section: next call uses the new classifications. */
function subscribeFilesystem(
  config: TriggerFishConfig,
  state: SecurityState,
  log: Pick<ReturnType<typeof createLogger>, "warn" | "info">,
): void {
  subscribeConfig(config, {
    name: "filesystem",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.filesystem)) return;
      const parsed = parseFilesystemSection(next.filesystem);
      return {
        commit() {
          replaceEntries(state.fsPathMap, parsed.fsPathMap);
          state.fsDefault = parsed.fsDefault;
          warnPublicDefault(parsed.fsDefault, log);
          log.info("Filesystem path classification reloaded", {
            operation: "filesystemSecurity",
            fsDefault: parsed.fsDefault,
            patterns: parsed.fsPathMap.size,
          });
        },
      };
    },
  });
}

/** Subscribe the tools section: next call uses the new floor overrides. */
function subscribeToolFloors(
  config: TriggerFishConfig,
  state: SecurityState,
  log: Pick<ReturnType<typeof createLogger>, "info">,
): void {
  subscribeConfig(config, {
    name: "tools",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.tools)) return;
      requireLevels("tools.floors", next.tools?.floors);
      const floors = toolFloorOverrides(next.tools);
      return {
        commit() {
          replaceEntries(state.floors, floors);
          log.info("Tool floor overrides reloaded", {
            operation: "toolFloorSecurity",
            tools: [...floors.keys()].sort(),
          });
        },
      };
    },
  });
}

/**
 * Build filesystem and tool-floor security from the live configuration and
 * keep it in step with every reload.
 */
export function createLiveSecurityConfig(
  config: TriggerFishConfig,
  log: Pick<ReturnType<typeof createLogger>, "warn" | "info">,
): LiveSecurityConfig {
  const fs = buildFilesystemPathMap(
    config.filesystem as Record<string, unknown> | undefined,
  );
  warnPublicDefault(fs.fsDefault, log);
  const state: SecurityState = {
    fsPathMap: fs.fsPathMap,
    fsDefault: fs.fsDefault,
    floors: toolFloorOverrides(config.tools),
  };
  subscribeFilesystem(config, state, log);
  subscribeToolFloors(config, state, log);
  return {
    fsPathMap: state.fsPathMap,
    fsDefault: () => state.fsDefault,
    toolFloorRegistry: createToolFloorRegistry(state.floors),
  };
}
