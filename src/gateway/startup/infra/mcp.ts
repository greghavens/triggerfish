/**
 * MCP server wiring for gateway startup.
 *
 * Connects MCP servers from config, creates the policy gateway and
 * executor, and installs a status-change callback that keeps tool
 * classifications, chat sessions, and Tidepool hosts in sync.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import { resolveConfigSecrets } from "../../../core/secrets/resolver.ts";
import type { ConfiguredMcpServer } from "../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { HookRunner } from "../../../core/policy/hooks/hooks.ts";
import type { SessionState } from "../../../core/types/session.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import type { LineageStore } from "../../../core/session/lineage_types.ts";
import type { ChatSession } from "../../chat.ts";
import type { GatewayServer } from "../../server/server.ts";
import type { A2UIHost } from "../../../tools/tidepool/host/mod.ts";
import {
  canFlowTo,
  parseClassification,
} from "../../../core/types/classification.ts";
import { redactCredentialText } from "../../../core/logger/redactor.ts";
import {
  buildMcpSystemPrompt,
  buildMcpToolClassifications,
  createMcpExecutor,
  createMcpGateway,
  createMcpServerManager,
  getMcpToolDefinitions,
} from "../../../mcp/mod.ts";
import type { McpServerConfig, McpServerManager } from "../../../mcp/mod.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  createMcpCallTracker,
  type McpServerChangePlan,
  planMcpServerChanges,
} from "./mcp_server_plan.ts";
import type { ToolDefinition } from "../../../core/types/tool.ts";

const log = createLogger("startup-mcp");

/** Late-bound references for broadcasting MCP status to UI surfaces. */
export interface McpBroadcastRefs {
  chatSession: ChatSession | null;
  gatewayServer: GatewayServer | null;
  tidepoolHost: A2UIHost | null;
}

/** Return value from wireMcpServers. */
export interface McpWiringResult {
  /** The MCP server manager (for getConnected/getConfiguredCount). */
  readonly manager: McpServerManager;
  /** Tool executor for MCP tools (null-returning if tool doesn't match). */
  readonly executor:
    | ReturnType<typeof createMcpExecutor>
    | undefined;
  /** Live getter for MCP tool definitions (for getExtraTools). */
  readonly getToolDefinitions: () => readonly ToolDefinition[];
  /** Exact live tool grants emitted for a configured, connected server. */
  readonly getConnectorTools: (id: string) => {
    readonly connectionId?: string;
    readonly inventorySourceDigest?: string;
    readonly classification?: ClassificationLevel;
    readonly tools: readonly string[];
  } | undefined;
  readonly readConnectorCatalog: (
    id: string,
    current: () => boolean,
  ) => Promise<string>;
  readonly reconnectHttpConnector: (id: string) => boolean;
  readonly prepareToolRefresh: (
    id: string,
    saved: Record<string, unknown>,
  ) => Promise<ReturnType<McpServerManager["prepareToolRefresh"]>>;
  /** Withdraw model-visible operations until the next configured connection startup. */
  readonly withdrawConnectorTools: (id: string) => Promise<void>;
  /**
   * Replace the configured servers: removed and changed servers disconnect,
   * changed and added servers reconnect, unchanged servers are untouched.
   */
  readonly reconfigureServers: (
    next: Readonly<Record<string, ConfiguredMcpServer>>,
  ) => Promise<McpServerChangePlan>;
  /** Live getter for MCP system prompt section (for getExtraSystemPromptSections). */
  readonly getSystemPrompt: () => string | null;
}

function validMcpSetting(
  value: number | undefined,
  min: number,
  max: number,
): number | undefined {
  return typeof value === "number" && Number.isInteger(value) &&
      value >= min && value <= max
    ? value
    : undefined;
}

/** Convert one configured server to the manager's server config. */
export function toMcpServerConfig(
  id: string,
  serverCfg: ConfiguredMcpServer,
): McpServerConfig {
  let classification: ClassificationLevel | undefined;
  if (serverCfg.classification) {
    const parsed = parseClassification(serverCfg.classification);
    if (parsed.ok) classification = parsed.value;
  }
  return {
    id,
    command: serverCfg.command,
    args: serverCfg.args,
    env: serverCfg.env,
    url: serverCfg.url,
    transport: serverCfg.transport,
    oauth: serverCfg.oauth,
    bearerTokenRef: serverCfg.bearer_token_ref,
    apiKeyRef: serverCfg.api_key_ref,
    additionalInventoryReads: serverCfg.additional_inventory_reads,
    inventoryWriteRequests: serverCfg.inventory_write_requests,
    classification,
    enabled: serverCfg.enabled,
    toolCallTimeoutMs: validMcpSetting(
      serverCfg.tool_call_timeout_ms,
      1_000,
      60_000,
    ),
    maxRetries: validMcpSetting(serverCfg.max_retries, 1, 10),
  };
}

/**
 * Wire MCP servers from config.
 *
 * Starts background connection loops (non-blocking) and installs a
 * status-change callback that updates tool classifications, registers
 * servers with the policy gateway, and broadcasts status to UI surfaces.
 *
 * @param mcpServersConfig - Raw config map from triggerfish.yaml `mcp_servers`
 * @param hookRunner - Policy hook runner for the MCP gateway
 * @param getSession - Live session getter for the MCP executor
 * @param toolClassifications - Mutable map to inject MCP prefixes into (all classifications)
 * @param integrationClassifications - Mutable map for integration-only write-down checks
 * @param broadcastRefs - Late-bound refs for UI status broadcasting
 * @param keychain - Secret store for MCP server env var resolution
 * @returns MCP wiring result with manager, executor, and live getters
 */
export function wireMcpServers(
  mcpServersConfig: Readonly<Record<string, ConfiguredMcpServer>>,
  hookRunner: HookRunner,
  getSession: () => SessionState,
  toolClassifications: Map<string, ClassificationLevel>,
  integrationClassifications: Map<string, ClassificationLevel>,
  broadcastRefs: McpBroadcastRefs,
  keychain: SecretStore,
  lineageStore: LineageStore,
): McpWiringResult {
  const mcpManager = createMcpServerManager();
  const withdrawn = new Set<string>();

  let servers = mcpServersConfig;
  const mcpConfigs = Object.entries(servers).map(([id, serverCfg]) =>
    toMcpServerConfig(id, serverCfg)
  );

  // Create MCP gateway for policy enforcement
  const mcpGateway = createMcpGateway({ hookRunner, lineageStore });

  // Create MCP executor with live getter
  const inFlight = createMcpCallTracker();
  const untracked = createMcpExecutor({
    gateway: mcpGateway,
    getServers: () => mcpManager.getConnected(),
    getSession,
    isServerAvailable: (id) => !withdrawn.has(id),
    getReservedServerIds: () => [...withdrawn],
  });
  const executor = inFlight.track(untracked);

  // Install status-change callback
  mcpManager.onStatusChange((statuses) => {
    // Re-register all currently connected servers with the gateway
    for (const status of statuses) {
      if (status.state === "connected" && status.server) {
        mcpGateway.registerServer({
          uri: `mcp://${status.server.id}`,
          name: status.server.id,
          status: status.server.classification ? "CLASSIFIED" : "UNTRUSTED",
          classification: status.server.classification,
        });
      }
    }

    // Rebuild MCP tool classifications into both maps
    const connectedServers = statuses
      .filter((s) => s.state === "connected" && s.server !== undefined)
      .map((s) => s.server!);
    const mcpClassifications = buildMcpToolClassifications(connectedServers);
    for (const key of [...toolClassifications.keys()]) {
      if (key.startsWith("mcp_")) {
        toolClassifications.delete(key);
      }
    }
    for (const key of [...integrationClassifications.keys()]) {
      if (key.startsWith("mcp_")) {
        integrationClassifications.delete(key);
      }
    }
    for (const [prefix, level] of mcpClassifications) {
      toolClassifications.set(prefix, level);
      integrationClassifications.set(prefix, level);
    }

    // Broadcast MCP status to all UI surfaces
    const mcpConnected = statuses.filter((s) => s.state === "connected").length;
    const mcpConfigured = mcpManager.getConfiguredCount();
    if (broadcastRefs.chatSession !== null) {
      broadcastRefs.chatSession.setMcpStatus?.(mcpConnected, mcpConfigured);
    }
    if (broadcastRefs.gatewayServer !== null) {
      broadcastRefs.gatewayServer.broadcastChatEvent({
        type: "mcp_status",
        connected: mcpConnected,
        configured: mcpConfigured,
      });
    }
    if (broadcastRefs.tidepoolHost !== null) {
      broadcastRefs.tidepoolHost.broadcastMcpStatus(
        mcpConnected,
        mcpConfigured,
      );
    }
  });

  // Start background connection loops
  log.info("Starting MCP server connection loops (background)...");
  mcpManager.startAll(mcpConfigs, keychain);

  const visibleServers = () =>
    mcpManager.getConnected().map((server) =>
      server.classification && !withdrawn.has(server.id)
        ? server
        : { ...server, tools: [] }
    );
  return {
    manager: mcpManager,
    executor,
    getToolDefinitions: () =>
      getMcpToolDefinitions(
        visibleServers(),
        undefined,
        [...withdrawn],
      ) as readonly ToolDefinition[],
    getConnectorTools(id) {
      if (withdrawn.has(id)) return;
      const servers = visibleServers();
      const connector = servers.find((server) => server.id === id);
      if (!connector) return undefined;
      return {
        connectionId: connector.connectionId,
        inventorySourceDigest: connector.inventorySourceDigest,
        classification: connector.classification,
        tools: getMcpToolDefinitions(servers, id, [...withdrawn]).map((
          { name },
        ) => name),
      };
    },
    async readConnectorCatalog(id, current) {
      const connector = visibleServers().find((server) => server.id === id);
      const classification = connector?.classification ?? "INTERNAL";
      if (
        !current() || !connector || connector.inventorySourceDigest ||
        !connector.initialization || withdrawn.has(id) ||
        !canFlowTo(classification, "INTERNAL")
      ) {
        return "Error: The connector catalog is unavailable in this session.";
      }
      const { instructions, capabilities } = connector.initialization;
      const [resources, prompts] = await Promise.all([
        capabilities.resources ? connector.client.listResources() : [],
        capabilities.prompts ? connector.client.listPrompts?.() : [],
      ]);
      if (
        !current() || withdrawn.has(id) || !visibleServers().includes(connector)
      ) {
        return "Error: Connector authority expired.";
      }
      const text = (value: unknown) =>
        typeof value === "string"
          ? redactCredentialText(value.slice(0, 1000))
          : undefined;
      return JSON.stringify({
        _classification: "INTERNAL",
        instructions: text(instructions),
        resources: resources.slice(0, 80).map((entry) => ({
          name: text(entry?.name),
          uri: text(entry?.uri),
          description: text(entry?.description),
        })),
        prompts: prompts?.slice(0, 80).map((entry) => ({
          name: text(entry?.name),
          description: text(entry?.description),
        })),
      });
    },
    reconnectHttpConnector(id) {
      const config = Object.hasOwn(servers, id)
        ? toMcpServerConfig(id, servers[id])
        : undefined;
      if (
        !config || config.enabled === false ||
        config.transport !== "streamable_http" || withdrawn.has(id)
      ) return false;
      mcpManager.reconnectServer(id, keychain);
      return true;
    },
    async prepareToolRefresh(id, saved) {
      if (!Object.hasOwn(servers, id)) return;
      const matchesRuntime = async () => {
        const current = await resolveConfigSecrets(saved, keychain);
        return !withdrawn.has(id) && current.ok &&
          isDeepStrictEqual(current.value, servers[id]);
      };
      if (!await matchesRuntime()) return;
      const refresh = mcpManager.prepareToolRefresh(id);
      if (!refresh) return;
      return (authorize) =>
        refresh(async () => await matchesRuntime() && await authorize());
    },
    async withdrawConnectorTools(id) {
      withdrawn.add(id);
      if (mcpManager.getStatus().some((status) => status.id === id)) {
        await mcpManager.removeServer(id);
      }
    },
    async reconfigureServers(next) {
      const plan = planMcpServerChanges(servers, next);
      servers = next;
      const removals = [...plan.removed, ...plan.changed].filter((id) =>
        mcpManager.getStatus().some((status) => status.id === id)
      ).map((id) =>
        mcpManager.removeServer(id, { beforeDisconnect: inFlight.drain })
      );
      for (const id of [...plan.changed, ...plan.added]) {
        withdrawn.delete(id);
        const serverConfig = toMcpServerConfig(id, next[id]);
        if (serverConfig.enabled !== false) {
          mcpManager.addServer(serverConfig, keychain);
        }
      }
      await Promise.all(removals);
      return plan;
    },
    getSystemPrompt: () =>
      buildMcpSystemPrompt(
        visibleServers().filter(({ id }) => !withdrawn.has(id)),
      ),
  };
}
