/**
 * MCP handshake, resource, prompt, and tool contracts.
 *
 * @module
 */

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

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceContent extends McpToolContent {
  readonly uri?: string;
  readonly blob?: string;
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
  listResources(isCurrent?: () => boolean): Promise<readonly McpResource[]>;
  listResourceTemplates?(
    isCurrent?: () => boolean,
  ): Promise<readonly McpResourceTemplate[]>;
  readResource?(
    uri: string,
    isCurrent?: () => boolean,
  ): Promise<readonly McpResourceContent[]>;
  listPrompts?(): Promise<readonly McpPrompt[]>;
  getPrompt?(
    name: string,
    args?: Readonly<Record<string, string>>,
  ): Promise<McpPromptResult>;
}
