/**
 * Keeps the running MCP servers in step with the live configuration.
 *
 * A reload compares the configured servers by id: a removed or changed
 * server disconnects (its tools leave the tool list and the classification
 * maps at once), a changed or added server reconnects with its new settings,
 * and an unchanged server keeps its connection. A server without a valid
 * classification still connects as UNTRUSTED and exposes no tools, exactly as
 * at startup. A server entry that could not be applied rejects the file.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import type {
  ConfiguredMcpServer,
  TriggerFishConfig,
} from "../../../core/config_types.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { parseClassification } from "../../../core/types/classification.ts";
import { configSliceChanged, subscribeConfig } from "../services/config_bus.ts";

const log = createLogger("mcp-reload");

/** Server ids grouped by how a reload affects them. */
export interface McpServerChangePlan {
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly string[];
}

type ServerMap = Readonly<Record<string, ConfiguredMcpServer>>;

/** Compare two server maps by id. */
export function planMcpServerChanges(
  previous: ServerMap,
  next: ServerMap,
): McpServerChangePlan {
  const has = (map: ServerMap, id: string) => Object.hasOwn(map, id);
  return {
    added: Object.keys(next).filter((id) => !has(previous, id)).sort(),
    removed: Object.keys(previous).filter((id) => !has(next, id)).sort(),
    changed: Object.keys(next).filter((id) =>
      has(previous, id) && !isDeepStrictEqual(previous[id], next[id])
    ).sort(),
  };
}

/** The configured servers, from `mcp.servers` or the legacy `mcp_servers`. */
export function configuredMcpServers(
  config: Readonly<TriggerFishConfig>,
): ServerMap {
  return config.mcp?.servers ?? config.mcp_servers ?? {};
}

/** Throw when one server entry could not be applied safely. */
function requireValidServer(id: string, server: unknown): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`MCP server id is invalid: ${id}`);
  }
  if (!server || typeof server !== "object" || Array.isArray(server)) {
    throw new Error(`MCP server ${id} must be a mapping`);
  }
  const { classification, enabled } = server as Record<string, unknown>;
  if (
    classification !== undefined &&
    !parseClassification(String(classification)).ok
  ) throw new Error(`MCP server ${id} has an invalid classification`);
  if (enabled !== undefined && typeof enabled !== "boolean") {
    throw new Error(`MCP server ${id} enabled must be true or false`);
  }
}

/** Throw when the configured servers could not be applied safely. */
export function validateMcpServers(servers: unknown): void {
  if (!servers || typeof servers !== "object" || Array.isArray(servers)) {
    throw new Error("MCP servers must be a mapping of server ids");
  }
  for (const [id, server] of Object.entries(servers)) {
    requireValidServer(id, server);
  }
}

/** The running MCP wiring a reload reconfigures. */
export interface ReconfigurableMcpServers {
  readonly reconfigureServers: (
    next: ServerMap,
  ) => Promise<McpServerChangePlan>;
}

/** Log the outcome of one reconfiguration. */
function reportReconfiguration(pending: Promise<McpServerChangePlan>): void {
  pending.then((plan) =>
    log.warn("MCP servers reconfigured by config reload", {
      operation: "reloadMcpServers",
      ...plan,
    })
  ).catch((err: unknown) =>
    log.error("MCP server reconfiguration failed after config reload", {
      operation: "reloadMcpServers",
      err,
    })
  );
}

/**
 * Reconnect only the MCP servers whose entries changed. Removed and changed
 * servers leave the tool list when the file is committed, before any call
 * can see the new configuration; calls already running on them finish
 * before their connection closes.
 */
export function subscribeMcpServers(
  config: TriggerFishConfig,
  wiring: ReconfigurableMcpServers,
): () => void {
  return subscribeConfig(config, {
    name: "mcp",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, configuredMcpServers)) return;
      const servers = configuredMcpServers(next);
      validateMcpServers(servers);
      return {
        commit: () => reportReconfiguration(wiring.reconfigureServers(servers)),
      };
    },
  });
}

/** Longest wait for running MCP calls before a connection closes. */
const MAX_DRAIN_MS = 60_000;

/** Counts running MCP calls so a connection closes only after they settle. */
export interface McpCallTracker {
  /** Wrap an executor so each call is counted while it runs. */
  track<A extends unknown[], R>(
    executor: (...args: A) => Promise<R>,
  ): (...args: A) => Promise<R>;
  /** Resolve once every call running now has settled (never rejects). */
  drain(): Promise<void>;
}

/** Create a tracker of running MCP calls. */
export function createMcpCallTracker(): McpCallTracker {
  const running = new Set<Promise<unknown>>();
  return {
    track: (executor) => (...args) => {
      const call = executor(...args);
      running.add(call);
      call.then(() => running.delete(call), () => running.delete(call));
      return call;
    },
    async drain() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cap = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, MAX_DRAIN_MS);
      });
      await Promise.race([Promise.allSettled([...running]), cap]);
      clearTimeout(timer);
    },
  };
}
