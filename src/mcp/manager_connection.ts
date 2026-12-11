/**
 * MCP Manager — connection lifecycle and disconnect logic.
 *
 * Handles single-server connection, bulk connect/disconnect,
 * status change notification, and manager state.
 *
 * @module
 */

import { createLogger } from "../core/logger/mod.ts";
import type { Result } from "../core/types/classification.ts";
import { validateOutboundUrl } from "../core/security/mod.ts";
import type { SecretStore } from "../core/secrets/keychain/keychain.ts";
import type { Transport } from "./client/transport.ts";
import { SSETransport, StdioTransport } from "./client/transport.ts";
import {
  RetainedInventoryHttpTransport,
  retainedInventoryProtocolVersion,
} from "./client/retained_inventory_http.ts";
import {
  isInventoryWrite,
  isRetainedInventoryOperation,
  parseInventoryWriteRequests,
  parseOptionalInventoryReads,
  parseRetainedInventoryEndpoint,
} from "./retained_inventory.ts";
import { fingerprintToolJson } from "../core/mcp_tool_binding.ts";
import { documentationBindingFor } from "./code_documentation.ts";
import { createMcpClient } from "./client/protocol.ts";
import {
  StreamableHttpTransport,
  streamableProtocol,
} from "./client/streamable_http.ts";
import { providerOAuthAccess } from "../agent/providers/gateway_oauth.ts";
import {
  hasOAuthAudience,
  isProviderOAuthConfig,
  modelInventoryURL,
} from "../core/model_connection_config.ts";
import type { McpClient } from "./client/protocol.ts";
import { createMcpServerAdapter, resolveEnvVars } from "./manager_env.ts";
import type {
  ConnectedMcpServer,
  McpServerConfig,
  McpServerStatus,
} from "./manager_types.ts";

// ─── Types ───────────────────────────────────────────────────────────────────

/** Mutable state container for the MCP server manager. */
export interface McpManagerState {
  connected: ConnectedMcpServer[];
  configuredCount: number;
  readonly statusMap: Map<string, McpServerStatus>;
  readonly retryControllers: Map<string, AbortController>;
  readonly statusListeners: Set<(status: readonly McpServerStatus[]) => void>;
}

/** Shared context threaded through connection operations. */
export interface McpConnectionContext {
  readonly secretStore: SecretStore | undefined;
  readonly mcpLog: ReturnType<typeof createLogger>;
  readonly state: McpManagerState;
}

// ─── State factory ───────────────────────────────────────────────────────────

/** Build the initial mutable state for an MCP server manager. */
export function buildMcpManagerState(): McpManagerState {
  return {
    connected: [],
    configuredCount: 0,
    statusMap: new Map(),
    retryControllers: new Map(),
    statusListeners: new Set(),
  };
}

// ─── Command allowlist ───────────────────────────────────────────────────────

/** Commands permitted to run as MCP stdio servers by default. */
export const DEFAULT_ALLOWED_MCP_COMMANDS: ReadonlySet<string> = new Set([
  "npx",
  "node",
  "python3",
  "python",
  "deno",
  "uvx",
]);

/**
 * Enforce the MCP stdio command allowlist.
 *
 * Strips leading path components so /usr/bin/node passes as "node".
 * Per-server additional commands can be permitted via extraAllowed.
 */
export function enforceCommandAllowlist(
  command: string,
  extraAllowed?: readonly string[],
): Result<string, string> {
  const baseName = command.replace(/^.*[/\\]/, "");
  const allowed: ReadonlySet<string> = extraAllowed?.length
    ? new Set([...DEFAULT_ALLOWED_MCP_COMMANDS, ...extraAllowed])
    : DEFAULT_ALLOWED_MCP_COMMANDS;
  if (!allowed.has(baseName)) {
    return {
      ok: false,
      error: `MCP command not in allowlist: "${baseName}". Allowed: ${
        [...allowed].join(", ")
      }`,
    };
  }
  return { ok: true, value: command };
}

// ─── Single-server connection ────────────────────────────────────────────────

/**
 * Validate an MCP server URL against the SSRF denylist (DNS resolution +
 * private-IP check) before any SSE connection is established.
 *
 * Passed to SSETransport as its UrlValidator so config-provided MCP URLs
 * cannot reach private/reserved addresses.
 */
export async function validateMcpServerUrl(
  url: string,
): Promise<Result<void, string>> {
  const log = createLogger("mcp");
  const checked = await validateOutboundUrl(url);
  if (!checked.ok) {
    log.warn("MCP server URL blocked by SSRF check", {
      url,
      reason: checked.error,
    });
    return { ok: false, error: checked.error };
  }
  log.debug("MCP server URL passed SSRF check", { url });
  return { ok: true, value: undefined };
}

/** Create the appropriate transport for an MCP server config. */
function createTransportForConfig(
  cfg: McpServerConfig,
  resolvedEnv: Record<string, string> | undefined,
): Transport {
  if (cfg.command) {
    return new StdioTransport(cfg.command, cfg.args ?? [], resolvedEnv);
  }
  return new SSETransport(cfg.url!, validateMcpServerUrl);
}

/** Assemble a ConnectedMcpServer from a live client and transport. */
function assembleConnectedServer(
  cfg: McpServerConfig,
  client: McpClient,
  transport: Transport,
): ConnectedMcpServer {
  return {
    id: cfg.id,
    connectionId: crypto.randomUUID(),
    classification: cfg.classification,
    tools: [],
    server: createMcpServerAdapter(
      client,
      cfg.classification,
      cfg.classificationCeiling,
    ),
    client,
    transport,
  };
}

/** Connect to a single configured MCP server. Returns ConnectedMcpServer or throws. */
export async function connectOneMcpServer(
  cfg: McpServerConfig,
  ctx: McpConnectionContext,
  signal?: AbortSignal,
): Promise<ConnectedMcpServer> {
  signal?.throwIfAborted();
  const retained = cfg.apiKeyRef === undefined
    ? undefined
    : parseRetainedInventoryEndpoint(
      cfg.id,
      cfg.url,
      cfg.apiKeyRef,
      cfg.classification,
    );
  const reads = parseOptionalInventoryReads(cfg.additionalInventoryReads);
  const writes = parseInventoryWriteRequests(cfg.inventoryWriteRequests);
  if (
    !reads || !writes ||
    ((cfg.additionalInventoryReads !== undefined ||
      cfg.inventoryWriteRequests !== undefined) && !retained)
  ) {
    throw new Error("Invalid retained inventory permissions.");
  }
  const streamable = cfg.transport === "streamable_http";
  const endpoint = streamable ? modelInventoryURL(cfg.url) : undefined;
  if (
    (cfg.oauth || cfg.bearerTokenRef || cfg.transport) && (!streamable ||
      !endpoint || endpoint.protocol !== "https:" || cfg.command ||
      cfg.apiKeyRef ||
      (cfg.oauth !== undefined &&
        (!isProviderOAuthConfig(cfg.oauth) || cfg.bearerTokenRef ||
          !hasOAuthAudience(endpoint.href, cfg.oauth.audience))) ||
      (cfg.bearerTokenRef !== undefined &&
        !/^keychain:[a-zA-Z0-9_.:-]{1,160}$/.test(cfg.bearerTokenRef)) ||
      ((cfg.oauth || cfg.bearerTokenRef) && !ctx.secretStore))
  ) {
    throw new Error("Invalid Streamable HTTP connector settings.");
  }
  // An operator documentation binding needs an authenticated HTTPS connector.
  const documentation = documentationBindingFor(cfg);
  if (documentation === null) {
    throw new Error("Invalid documentation lookup binding.");
  }
  if (
    cfg.apiKeyRef !== undefined &&
    (!retained || cfg.command || cfg.env || cfg.args || !ctx.secretStore)
  ) {
    throw new Error(
      "Retained inventory connector configuration is unavailable.",
    );
  }
  if (cfg.command) {
    const validation = enforceCommandAllowlist(
      cfg.command,
      cfg.allowedCommands,
    );
    if (!validation.ok) {
      const allowlistKind = cfg.allowedCommands?.length
        ? "per-server"
        : "default";
      ctx.mcpLog.warn(
        `MCP server '${cfg.id}': command rejected by ${allowlistKind} allowlist`,
        {
          serverId: cfg.id,
          command: cfg.command,
          allowlistKind,
          reason: validation.error,
        },
      );
      throw new Error(`MCP server '${cfg.id}': ${validation.error}`);
    }
    ctx.mcpLog.debug(
      `MCP server '${cfg.id}': command permitted`,
      { serverId: cfg.id, command: cfg.command },
    );
  }

  const resolvedEnv = cfg.env
    ? await resolveEnvVars(cfg.env, ctx.secretStore)
    : undefined;

  signal?.throwIfAborted();
  const transport = retained
    ? new RetainedInventoryHttpTransport(
      retained.url,
      async () => {
        const key = await ctx.secretStore?.getSecret(retained.secretName);
        return key?.ok ? key.value : undefined;
      },
      cfg.toolCallTimeoutMs ?? 60_000,
      undefined,
      reads,
      writes,
    )
    : streamable && endpoint
    ? new StreamableHttpTransport(
      endpoint,
      validateMcpServerUrl,
      cfg.toolCallTimeoutMs ?? 60_000,
      (cfg.oauth || cfg.bearerTokenRef)
        ? async () => {
          if (cfg.oauth) {
            return await providerOAuthAccess(
              "mcp:" + cfg.id,
              cfg.oauth,
              ctx.secretStore,
            );
          }
          const secret = await ctx.secretStore?.getSecret(
            cfg.bearerTokenRef!.slice(9),
          );
          if (
            !secret?.ok || !secret.value || /[\p{Cc}\p{Cf}]/u.test(secret.value)
          ) {
            throw new Error("Connector credential unavailable.");
          }
          return secret.value;
        }
        : undefined,
    )
    : createTransportForConfig(cfg, resolvedEnv);
  const client = createMcpClient(
    transport,
    cfg.toolCallTimeoutMs ?? 60_000,
    signal,
    retained
      ? retainedInventoryProtocolVersion
      : streamable
      ? streamableProtocol
      : undefined,
  );
  let tools;
  let initialization;
  try {
    initialization = await client.initialize();
    const available = streamable && !initialization.capabilities.tools
      ? []
      : await client.listTools();
    tools = retained
      ? available.filter((tool) =>
        isRetainedInventoryOperation(tool?.name, reads) ||
        (isInventoryWrite(tool?.name) && Object.hasOwn(writes, tool.name))
      )
      : available;
    signal?.throwIfAborted();
  } catch (error) {
    await transport.disconnect().catch(() => {});
    throw error;
  }

  ctx.mcpLog.info(
    `MCP server '${cfg.id}' connected (${tools.length} tools)`,
  );
  const entry = assembleConnectedServer(cfg, client, transport);
  return {
    ...entry,
    tools,
    initialization,
    ...(documentation && {
      documentationBinding: {
        digest: documentation.digest,
        tool: documentation.binding.tool,
      },
    }),
    ...(retained && {
      inventoryWriteRequests: writes,
      inventorySourceDigest: fingerprintToolJson({
        id: cfg.id,
        endpoint: retained.url,
        credentialReference: retained.secretName,
        classification: cfg.classification,
      }),
    }),
  };
}

// ─── Bulk connect ────────────────────────────────────────────────────────────

/** Attempt to connect to all enabled MCP servers sequentially. */
export async function connectAllMcpServers(
  configs: readonly McpServerConfig[],
  ctx: McpConnectionContext,
): Promise<ConnectedMcpServer[]> {
  const results: ConnectedMcpServer[] = [];
  for (const cfg of configs) {
    if (cfg.enabled === false) continue;
    if (!cfg.command && !cfg.url) {
      ctx.mcpLog.warn(
        `MCP server '${cfg.id}': no command or url — skipping`,
      );
      continue;
    }
    try {
      results.push(await connectOneMcpServer(cfg, ctx));
    } catch (err: unknown) {
      ctx.mcpLog.warn(
        `MCP server '${cfg.id}' failed to connect: ${
          formatMcpConnectionError(err)
        }`,
      );
    }
  }
  return results;
}

// ─── Status notification ─────────────────────────────────────────────────────

/** Notify all status listeners and sync the connected array. */
export function notifyMcpStatusListeners(state: McpManagerState): void {
  const statuses = Array.from(state.statusMap.values());
  const log = createLogger("mcp");
  for (const cb of state.statusListeners) {
    try {
      cb(statuses);
    } catch (err: unknown) {
      log.warn(
        "MCP status listener threw — listener errors must not propagate",
        { err },
      );
    }
  }
  state.connected = statuses
    .filter((s) => s.state === "connected" && s.server !== undefined)
    .map((s) => s.server!);
}

// ─── Error formatting ────────────────────────────────────────────────────────

/** Format an MCP connection error with optional stack trace. */
export function formatMcpConnectionError(err: unknown): string {
  return err instanceof Error
    ? `${err.message}${err.stack ? "\n" + err.stack : ""}`
    : String(err);
}

// ─── Disconnect ──────────────────────────────────────────────────────────────

/** Disconnect all transports and mark all servers as disconnected. */
export async function disconnectAllMcpServers(
  state: McpManagerState,
): Promise<void> {
  const log = createLogger("mcp");
  for (const controller of state.retryControllers.values()) controller.abort();
  for (const entry of state.connected) {
    try {
      await entry.transport.disconnect();
    } catch (err: unknown) {
      log.warn(
        `MCP server '${entry.id}': transport disconnect failed`,
        { serverId: entry.id, err },
      );
    }
  }
  markAllMcpServersDisconnected(state);
}

/** Mark every server in the status map as disconnected. */
function markAllMcpServersDisconnected(state: McpManagerState): void {
  for (const [id, status] of state.statusMap.entries()) {
    state.statusMap.set(id, {
      ...status,
      state: "disconnected",
      server: undefined,
    });
  }
  state.connected = [];
  notifyMcpStatusListeners(state);
}
