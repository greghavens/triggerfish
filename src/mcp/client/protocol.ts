/**
 * Implements the Model Context Protocol client with initialization, tool invocation, and resource listing.
 *
 * @module
 */

import type { Transport } from "./transport.ts";
import type {
  JsonRpcNotification,
  JsonRpcResponse,
} from "./protocol_jsonrpc.ts";
import {
  formatRequest,
  MCP_ERROR_CODES,
  parseMessage,
} from "./protocol_jsonrpc.ts";

// ─── Barrel re-exports from protocol_jsonrpc.ts ─────────────────

export type {
  JsonRpcError,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from "./protocol_jsonrpc.ts";

export {
  formatRequest,
  formatResponse,
  MCP_ERROR_CODES,
  parseMessage,
} from "./protocol_jsonrpc.ts";

// --- MCP Types ---

/** Server information returned from MCP initialization. */
export interface McpServerInfo {
  readonly name: string;
  readonly version: string;
}

/** MCP server capabilities. */
export interface McpCapabilities {
  readonly tools?: Record<string, unknown>;
  readonly resources?: Record<string, unknown>;
  readonly prompts?: Record<string, unknown>;
}

/** Result of MCP initialization handshake. */
export interface McpInitializeResult {
  readonly protocolVersion: string;
  readonly capabilities: McpCapabilities;
  readonly serverInfo: McpServerInfo;
  readonly instructions?: string;
}

/** MCP tool definition. */
export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/** MCP tool content item. */
export interface McpToolContent {
  readonly type: string;
  readonly text?: string;
  readonly data?: string;
  readonly mimeType?: string;
}

/** MCP tool call result. */
export interface McpToolResult {
  readonly content: readonly McpToolContent[];
  readonly isError?: boolean;
}

/** MCP resource definition. */
export interface McpResource {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

/** Remote prompt metadata, available separately from executable tools. */
export interface McpPrompt {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly {
    name: string;
    description?: string;
    required?: boolean;
  }[];
}

/** A server-defined prompt returned for explicit review or use by the caller. */
export interface McpPromptResult {
  readonly description?: string;
  readonly messages: readonly {
    role: "user" | "assistant";
    content: McpToolContent;
  }[];
}

// --- MCP Client ---

/** MCP Client interface for interacting with MCP servers. */
export interface McpClient {
  /** Perform the MCP initialization handshake. */
  initialize(): Promise<McpInitializeResult>;
  /** List available tools from the MCP server. */
  listTools(): Promise<readonly McpToolDefinition[]>;
  /** Call a tool on the MCP server. */
  callTool(
    name: string,
    args: Record<string, unknown>,
    isCurrent?: () => boolean,
  ): Promise<McpToolResult>;
  /** List available resources from the MCP server. */
  listResources(): Promise<readonly McpResource[]>;
  readResource?(uri: string): Promise<readonly McpToolContent[]>;
  listPrompts?(): Promise<readonly McpPrompt[]>;
  getPrompt?(
    name: string,
    args?: Readonly<Record<string, string>>,
  ): Promise<McpPromptResult>;
}

/**
 * Create an MCP client that communicates via the given transport.
 *
 * @param transport - The transport layer to use for communication
 * @param timeoutMs - Timeout for requests in milliseconds (default 30000)
 */
export function createMcpClient(
  transport: Transport,
  timeoutMs = 30000,
  signal?: AbortSignal,
  protocolVersion = "2024-11-05",
): McpClient {
  const pendingRequests = new Map<
    number,
    {
      resolve: (value: JsonRpcResponse) => void;
      reject: (reason: Error) => void;
    }
  >();

  // Register message handler to dispatch responses to pending requests
  transport.onMessage((msg: string) => {
    let response;
    try {
      response = parseMessage(msg);
    } catch {
      return;
    }
    if (!response || response.jsonrpc !== "2.0") return;
    if ("method" in response) {
      if (
        (typeof response.id === "number" || typeof response.id === "string") &&
        !signal?.aborted
      ) {
        // The client has no authority to initiate elicitation or sampling on its own.
        void transport.send(JSON.stringify({
          jsonrpc: "2.0",
          id: response.id,
          error: {
            code: MCP_ERROR_CODES.METHOD_NOT_FOUND,
            message: "Client method unavailable.",
          },
        })).catch(() => {});
      }
      return;
    }
    if (response.result !== undefined || response.error !== undefined) {
      const pending = pendingRequests.get(response.id);
      if (pending) {
        pendingRequests.delete(response.id);
        pending.resolve(response);
      }
    }
  });

  /**
   * Send a JSON-RPC request and wait for the matching response.
   */
  async function sendRequest(
    method: string,
    params?: Record<string, unknown>,
    isCurrent?: () => boolean,
  ): Promise<JsonRpcResponse> {
    signal?.throwIfAborted();
    const request = formatRequest(method, params);
    const response = Promise.withResolvers<JsonRpcResponse>();
    pendingRequests.set(request.id, response);
    const timer = setTimeout(() => {
      response.reject(
        new Error(`MCP request timed out after ${timeoutMs}ms: ${method}`),
      );
    }, timeoutMs);
    const abort = () => response.reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const [, result] = await Promise.all([
        transport.send(JSON.stringify(request), isCurrent),
        response.promise,
      ]);
      return result;
    } finally {
      clearTimeout(timer);
      pendingRequests.delete(request.id);
      signal?.removeEventListener("abort", abort);
    }
  }

  async function request<T>(
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const response = await sendRequest(method, params);
    if (
      response.error || !response.result || typeof response.result !== "object"
    ) {
      throw new Error(`${method} failed.`);
    }
    return response.result as T;
  }

  async function list<T>(
    method: string,
    property: string,
  ): Promise<readonly T[]> {
    const results: T[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page: Record<string, unknown> = await request(
        method,
        cursor ? { cursor } : {},
      );
      const items = page[property];
      if (!Array.isArray(items) || results.length + items.length > 2048) {
        throw new Error(`Invalid or oversized ${method} result.`);
      }
      results.push(...items);
      if (page.nextCursor === undefined) return results;
      if (
        typeof page.nextCursor !== "string" || !page.nextCursor ||
        page.nextCursor.length > 2048 ||
        cursors.has(page.nextCursor) || cursors.size === 16
      ) throw new Error(`Invalid ${method} pagination.`);
      cursor = page.nextCursor;
      cursors.add(cursor);
    } while (cursor);
    return results;
  }

  return {
    async initialize(): Promise<McpInitializeResult> {
      await transport.connect(signal);

      const response = await sendRequest("initialize", {
        protocolVersion,
        capabilities: {},
        clientInfo: { name: "triggerfish", version: "0.1.0" },
      });

      if (response.error) {
        throw new Error(
          `MCP initialization failed: ${response.error.message}`,
        );
      }

      // Send the required "initialized" notification to complete the handshake.
      const notification: JsonRpcNotification = {
        jsonrpc: "2.0",
        method: "notifications/initialized",
      };
      signal?.throwIfAborted();
      await transport.send(JSON.stringify(notification));

      return response.result as McpInitializeResult;
    },

    async listTools(): Promise<readonly McpToolDefinition[]> {
      const response = await sendRequest("tools/list", {});

      if (response.error) {
        throw new Error(`tools/list failed: ${response.error.message}`);
      }

      const result = response.result as { tools: McpToolDefinition[] };
      return result.tools;
    },

    async callTool(
      name: string,
      args: Record<string, unknown>,
      isCurrent?: () => boolean,
    ): Promise<McpToolResult> {
      const response = await sendRequest("tools/call", {
        name,
        arguments: args,
      }, isCurrent);

      if (response.error) {
        throw new Error(`tools/call failed: ${response.error.message}`);
      }

      return response.result as McpToolResult;
    },

    listResources() {
      return list<McpResource>("resources/list", "resources");
    },

    async readResource(uri) {
      const result = await request<{ contents: McpToolContent[] }>(
        "resources/read",
        { uri },
      );
      if (!Array.isArray(result.contents)) {
        throw new Error("Invalid MCP resource result.");
      }
      return result.contents;
    },

    listPrompts() {
      return list<McpPrompt>("prompts/list", "prompts");
    },

    async getPrompt(name, args) {
      const result = await request<McpPromptResult>("prompts/get", {
        name,
        ...(args && { arguments: args }),
      });
      if (!Array.isArray(result.messages)) {
        throw new Error("Invalid MCP prompt result.");
      }
      return result;
    },
  };
}
