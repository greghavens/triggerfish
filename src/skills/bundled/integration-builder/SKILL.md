---
name: integration-builder
version: 1.0.0
description: >
  How to build Triggerfish integrations. Covers the six integration patterns:
  channel adapters, LLM providers, MCP servers, storage providers, exec
  tools, and plugins (TypeScript). Includes
  interfaces, factory patterns, registration, and security requirements.
  Use when building new integrations or extending existing ones.
author: Triggerfish
tags:
  - integrations
  - channels
  - plugins
  - mcp
category: development
classification_ceiling: INTERNAL
---

# Building Triggerfish Integrations

Triggerfish has six integration patterns. All share the same principles:

- **Factory functions** (not classes) -- `create<Name>(config): Interface`
- **Result<T, E>** error handling -- never throw for expected failures
- **Readonly interfaces** -- all properties and arrays are `readonly`
- **Classification awareness** -- data carries sensitivity metadata
- **Policy hook integration** -- sensitive operations fire hooks for enforcement
- **Barrel exports** -- each module has a `mod.ts` re-exporting public API

## Pattern 1: Channel Adapter

A channel adapter connects Triggerfish to a messaging platform (Telegram, Slack,
Discord, WhatsApp, Signal, Google Chat, Email, WebChat, CLI).

### Interface

Defined in `src/channels/types.ts`:

```typescript
interface ChannelAdapter {
  readonly classification: ClassificationLevel;
  readonly isOwner: boolean; // true only for the local CLI channel
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  send(message: ChannelMessage): Promise<void>;
  onMessage(handler: MessageHandler): void;
  status(): ChannelStatus;
  sendTyping?(sessionId: string): Promise<void>;
}

interface ChannelMessage {
  readonly content: string;
  readonly sessionId?: string;
  readonly sessionTaint?: ClassificationLevel;
  readonly senderId?: string; // platform-native user ID
  readonly isOwner?: boolean; // per-sender owner decision
  readonly isGroup?: boolean;
  readonly groupId?: string;
  readonly groupClassification?: ClassificationLevel;
}

interface ChannelStatus {
  readonly connected: boolean;
  readonly channelType: string;
}

type MessageHandler = (message: ChannelMessage) => void;
```

### How to Build One

**1. Define a config interface:**

```typescript
export interface MatrixConfig {
  readonly homeserverUrl: string;
  readonly accessToken: string;
  readonly classification?: ClassificationLevel;
  readonly ownerId?: string;
}
```

**2. Write the factory function:**

Ownership is decided per message, never per adapter. `ChannelAdapter.isOwner` is
`true` only for the local CLI channel; a messaging adapter sets it to `false`
and sets `ChannelMessage.isOwner` on each inbound message by comparing the
sender's platform ID with the configured owner ID through `resolveOwnerStatus()`
(`src/channels/owner_status.ts`), which returns `false` when no owner ID is
configured. The gateway gives owner trust to any message whose `isOwner` is
`true` and does not check ownership again, so this comparison is the only
ownership check.

```typescript
import { resolveOwnerStatus } from "../owner_status.ts";

/** Shape of an inbound room message from your Matrix SDK. */
interface MatrixRoomMessage {
  readonly roomId: string;
  readonly sender: string;
  readonly body: string;
}

/** Translate one inbound Matrix message into a ChannelMessage. */
function toChannelMessage(
  event: MatrixRoomMessage,
  ownerId: string | undefined,
): ChannelMessage {
  const isOwner = resolveOwnerStatus(event.sender, ownerId);
  return {
    content: event.body,
    sessionId: `matrix-${event.roomId}`,
    senderId: event.sender,
    isOwner,
    sessionTaint: isOwner ? undefined : ("PUBLIC" as ClassificationLevel),
  };
}

export function createMatrixChannel(config: MatrixConfig): ChannelAdapter {
  const classification =
    (config.classification ?? "INTERNAL") as ClassificationLevel;
  let connected = false;
  let handler: MessageHandler | null = null;

  return {
    classification,
    // Ownership is decided per message (ChannelMessage.isOwner), never here.
    isOwner: false,

    async connect() {
      // Initialize Matrix SDK client, start syncing. For each room message:
      //   handler?.(toChannelMessage(event, config.ownerId));
      connected = true;
    },

    async disconnect() {
      // Stop sync, cleanup
      connected = false;
    },

    async send(message: ChannelMessage) {
      // Send message via Matrix SDK
      // Chunk if message exceeds platform limit
    },

    onMessage(msgHandler: MessageHandler) {
      handler = msgHandler;
    },

    status() {
      return { connected, channelType: "matrix" };
    },
  };
}
```

**3. Key implementation details:**

- **Session ID derivation**: Create from platform-specific identifiers:
  `matrix-${roomId}`. Group messages in the existing adapters use
  `<channel>-group-<id>` session IDs and also set `isGroup: true` and `groupId`
- **Owner detection**: Decide per message with
  `resolveOwnerStatus(senderId, config.ownerId)`, as the Telegram, Slack, and
  Discord adapters do. Never hardcode `isOwner: true`
- **Message chunking**: Platforms have message length limits. Split long
  messages. Reference `chunkMessage()` in `src/channels/telegram/adapter.ts`
- **Classification**: Non-owner messages should set `sessionTaint: "PUBLIC"` to
  prevent taint escalation from untrusted senders

### Registration

Gateway startup wires messaging channels through `wireMessageChannels()` in
`src/gateway/startup/services/chat_session_network.ts` (called from
`src/gateway/startup/service_startup.ts`). It wires Telegram, Discord, WhatsApp,
and Signal, each with a `wire<Name>Channel()` function in
`src/gateway/startup/channels/channels_<name>.ts`. Exceptions:

- Google Chat has `wireGoogleChatChannel()`, but only `wireChannels()` in
  `src/gateway/startup/channels/channels.ts` calls it, and nothing in `src/`
  calls `wireChannels()`
- Slack, Email, and WebChat have adapters in `src/channels/` but no gateway
  wiring

A new channel follows `wireTelegramChannel()` in `channels_telegram.ts`:

1. Create the adapter from the channel's `triggerfish.yaml` config
2. `await chatSession.registerChannel("matrix", { adapter, channelName, classification, ... })`
3. `adapter.onMessage(...)`: send messages with `msg.isOwner === true` to
   `chatSession.executeAgentTurn()`, and all others to
   `chatSession.handleChannelMessage(msg, "matrix")`. Only that second path
   applies the non-owner checks (optional rate limit, pairing,
   `respond_to_unclassified`)
4. `await adapter.connect()`, then record it in `channelAdapters`

`src/channels/router.ts` also exports `createChannelRouter()` (`register`,
`connectAll`, and `sendWithRetry()` with exponential backoff), but gateway
startup does not use it.

### File organization

```
src/channels/matrix/
  adapter.ts    # createMatrixChannel factory
src/channels/mod.ts  # add: export { createMatrixChannel } from "./matrix/adapter.ts"
tests/channels/matrix_test.ts
```

---

## Pattern 2: LLM Provider

An LLM provider connects to an AI model API (Anthropic, OpenAI, Google,
Local/Ollama, OpenRouter).

### Interface

Defined in `src/core/types/llm.ts` and re-exported from `src/agent/llm.ts`. The
required members are shown; optional members such as `stream()`, `model`,
`contextWindow`, and `checkConnection()` are omitted here:

```typescript
interface LlmProvider {
  readonly name: string;
  readonly supportsStreaming: boolean;
  complete(
    messages: readonly LlmMessage[],
    tools: readonly unknown[],
    options: Record<string, unknown>,
  ): Promise<LlmCompletionResult>;
}

interface LlmMessage {
  readonly role: string;
  readonly content: string | unknown;
}

interface LlmCompletionResult {
  readonly content: string;
  readonly toolCalls: readonly unknown[];
  readonly usage: LlmUsage;
}

interface LlmUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}
```

### How to Build One

```typescript
export interface MistralConfig {
  readonly apiKey?: string;
  readonly model?: string;
  readonly maxTokens?: number;
}

export function createMistralProvider(config: MistralConfig = {}): LlmProvider {
  const model = config.model ?? "mistral-large-latest";
  const maxTokens = config.maxTokens ?? 4096;
  let client: MistralClient | undefined;

  // Deferred initialization -- don't create client until first use
  function getClient(): MistralClient {
    if (!client) {
      const apiKey = config.apiKey ?? "";
      if (!apiKey) {
        throw new Error("Mistral API key not configured in triggerfish.yaml");
      }
      client = new MistralClient({ apiKey });
    }
    return client;
  }

  return {
    name: "mistral",
    supportsStreaming: true,

    async complete(messages, _tools, _options) {
      const c = getClient();

      // Normalize messages to Mistral format
      const mistralMessages = messages.map((m) => ({
        role: m.role,
        content: typeof m.content === "string"
          ? m.content
          : JSON.stringify(m.content),
      }));

      const response = await c.chat({
        model,
        messages: mistralMessages,
        maxTokens,
      });

      return {
        content: response.choices[0].message.content,
        toolCalls: [],
        usage: {
          inputTokens: response.usage.promptTokens,
          outputTokens: response.usage.completionTokens,
        },
      };
    },
  };
}
```

**Key details:**

- **Deferred client creation**: Don't throw during registration. Resolve
  credentials on first `complete()` call
- **API key from config only**: `config.apiKey ?? ""`, with the key set in
  `triggerfish.yaml` under `models.providers.<name>.apiKey` (or a `secret:`
  reference). Do not fall back to `Deno.env.get()` (see `getClient()` in
  `src/agent/providers/anthropic.ts`)
- **Message normalization**: Each API has its own format. Normalize from
  `LlmMessage` on every call
- **Usage tracking**: Always return token counts for cost tracking

### Registration

```typescript
const registry = createProviderRegistry();
registry.register(createMistralProvider(config));
registry.setDefault("mistral");
```

### File organization

```
src/agent/providers/mistral.ts  # createMistralProvider factory
src/agent/providers/mod.ts      # add export
tests/agent/providers_test.ts   # add test cases
```

---

## Pattern 3: MCP Server

An MCP server exposes tools to the agent through the Model Context Protocol. The
MCP Gateway enforces policy before tool calls reach the server.

### Interface

Defined in `src/mcp/gateway/gateway.ts`:

```typescript
interface McpServer {
  callTool(
    name: string,
    args: Record<string, unknown>,
    isCurrent?: () => boolean,
  ): Promise<Result<McpServerToolResult, string>>;
}

interface McpServerToolResult {
  readonly content: string;
  readonly classification: ClassificationLevel;
  readonly entries?: readonly {
    readonly name: string;
    readonly size: number;
    readonly isDirectory: boolean;
  }[];
}
```

### How to Build One

```typescript
export interface DatabaseServerOptions {
  readonly connectionString: string;
  readonly classification: ClassificationLevel;
}

export function createDatabaseServer(
  options: DatabaseServerOptions,
): McpServer {
  const { connectionString, classification } = options;

  return {
    async callTool(
      name: string,
      args: Record<string, unknown>,
    ): Promise<Result<McpServerToolResult, string>> {
      switch (name) {
        case "query": {
          const sql = args.sql as string | undefined;
          if (!sql) {
            return { ok: false, error: "Missing required argument: sql" };
          }
          // Validate SQL is read-only (SELECT only)
          if (!sql.trim().toUpperCase().startsWith("SELECT")) {
            return { ok: false, error: "Only SELECT queries are allowed" };
          }
          try {
            const result = await executeQuery(connectionString, sql);
            return {
              ok: true,
              value: { content: JSON.stringify(result), classification },
            };
          } catch (err) {
            return {
              ok: false,
              error: `Query failed: ${
                err instanceof Error ? err.message : String(err)
              }`,
            };
          }
        }
        default:
          return { ok: false, error: `Unknown tool: ${name}` };
      }
    },
  };
}
```

**Key details:**

- **Classification on every response**: The `McpServerToolResult` always carries
  a `classification` field. The gateway uses this to escalate session taint
- **Input validation**: Validate all arguments. Return error Results, never
  throw
- **Tool routing**: Use a `switch` on the tool name. Return error for unknown
  tools
- **Path sandboxing**: If the server accesses the filesystem, use `resolve()`
  and check that paths don't escape the allowed directory (see
  `src/exec/tools.ts` for the pattern)

### Gateway Registration

MCP servers are registered with the gateway, not called directly:

```typescript
const gateway = createMcpGateway({ hookRunner, lineageStore }); // both required
gateway.registerServer({
  uri: "database://main",
  name: "main-database",
  status: "CLASSIFIED",
  classification: "CONFIDENTIAL",
});

// Tool calls go through the gateway
const result = await gateway.callTool({
  serverUri: "database://main",
  toolName: "query",
  arguments: { sql: "SELECT * FROM users LIMIT 10" },
  session,
  mcpServer: createDatabaseServer(dbOptions),
});
```

The gateway fires `MCP_TOOL_CALL` hooks before executing, rejects
UNTRUSTED/BLOCKED servers, and tracks lineage.

---

## Pattern 4: Storage Provider

A storage provider is a key-value persistence interface. All Triggerfish state
flows through it.

### Interface

Defined in `src/core/storage/provider.ts`:

```typescript
interface StorageProvider {
  set(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  compareAndSet?(
    key: string,
    expected: string | null,
    value: string,
  ): Promise<boolean>; // optional
  deleteRange?(start: string, end: string): Promise<void>; // optional
  delete(key: string): Promise<void>;
  list(prefix?: string): Promise<string[]>;
  close(): Promise<void>;
}
```

### How to Build One

```typescript
export function createRedisStorage(redisUrl: string): StorageProvider {
  let client: RedisClient | undefined;

  async function getClient(): Promise<RedisClient> {
    if (!client) {
      client = await connect(redisUrl);
    }
    return client;
  }

  return {
    async set(key: string, value: string): Promise<void> {
      const c = await getClient();
      await c.set(key, value);
    },

    async get(key: string): Promise<string | null> {
      const c = await getClient();
      return await c.get(key) ?? null;
    },

    async delete(key: string): Promise<void> {
      const c = await getClient();
      await c.del(key);
    },

    async list(prefix?: string): Promise<string[]> {
      const c = await getClient();
      if (!prefix) return await c.keys("*");
      return await c.keys(`${prefix}*`);
    },

    async close(): Promise<void> {
      if (client) {
        await client.quit();
        client = undefined;
      }
    },
  };
}
```

**Key details:**

- **String keys, string values**: Everything is serialized as strings. Complex
  data is JSON-stringified
- **Key namespacing**: Keys are namespaced by convention: `sessions:sess_123`,
  `taint:sess_123`, `lineage:rec_456`
- **Null for missing**: `get()` returns `null` when the key doesn't exist, not
  `undefined`
- **Close releases resources**: Database handles, file descriptors, network
  connections
- **Existing implementations**: `createMemoryStorage()` (tests) and
  `createSqliteStorage()` (production) in `src/core/storage/`

---

## Pattern 5: Exec Tools

Exec tools provide file I/O and command execution within the agent's isolated
workspace.

### Interface

Defined in `src/exec/tools.ts`:

```typescript
interface ExecTools {
  write(path: string, content: string): Promise<Result<WriteResult, string>>;
  read(path: string): Promise<Result<string, string>>;
  runCommand(
    command: string,
    cwd?: string,
    signal?: AbortSignal,
  ): Promise<Result<RunResult, string>>;
  ls(path?: string): Promise<Result<readonly FileEntry[], string>>;
}

interface WriteResult {
  readonly path: string;
  readonly bytesWritten: number;
}

interface RunResult {
  readonly workspaceError?: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly duration: number;
}

interface FileEntry {
  readonly name: string;
  readonly size: number;
  readonly isDirectory: boolean;
}
```

### How It Works

Exec tools are created from a `Workspace`:

```typescript
const workspace = await createWorkspace({
  agentId: "agent-1",
  basePath: join(baseDir, "workspaces"), // absolute path; "~" is not expanded
});
const tools = createExecTools(workspace);

const writeResult = await tools.write("hello.ts", 'console.log("hello");');
const runResult = await tools.runCommand("deno run hello.ts");
if (runResult.ok) {
  const { stdout, stderr, exitCode, duration } = runResult.value;
}
// Optional per-call cwd (must stay inside the workspace) and AbortSignal:
await tools.runCommand("ls", "scratch", controller.signal);
```

**Key details:**

- **Path sandboxing**: `write`, `read`, and `ls` paths are resolved relative to
  the workspace root. Traversal attempts (`../../etc/passwd`) return error
  Results, and so does a per-call `cwd` that escapes the workspace
- **Workspace isolation**: Each agent gets its own workspace at
  `<basePath>/<agentId>` with `scratch/`, `integrations/`, and `skills/`
  subdirectories, plus `public/`, `internal/`, `confidential/`, and
  `restricted/` directories that each contain the same three subdirectories
- **Commands run in workspace dir**: `runCommand()` runs the shell command with
  a cleared environment. Its working directory is the workspace root (or the
  `cwdOverride` passed to `createExecTools`), or the per-call `cwd` resolved
  against it. A non-zero exit code is still an `ok` Result. Inspect `exitCode`

---

## Pattern 6: Dynamic Plugin

Plugins are external tool providers loaded from `~/.triggerfish/plugins/<name>/`
at startup. Each plugin exports a manifest, tool definitions, and an executor
factory from its `mod.ts` entry point. Tools are namespaced as
`plugin_<name>_<toolName>` (like MCP's `mcp_<serverId>_<toolName>`) and routed
through the same hook/classification/taint enforcement as built-in tools.

### Interfaces

Defined in `src/plugin/types.ts`:

```typescript
/** Plugin manifest declaring identity, capabilities, and security properties. */
interface PluginManifest {
  readonly name: string; // alphanumeric + hyphens, matches directory name
  readonly version: string; // semantic version
  readonly description: string;
  readonly classification: ClassificationLevel; // classification for all tools
  readonly trust: "sandboxed" | "trusted"; // requested trust level
  readonly systemOne?: boolean; // request the host-mediated decision model
  readonly declaredEndpoints: readonly string[]; // network allowlist (for sandbox)
}

/** Tool handler returned by createExecutor. Returns null for unknown tools. */
type PluginToolExecutor = (
  name: string,
  input: Record<string, unknown>,
  askSystemOne?: AskSystemOne, // from src/core/types/system_one.ts
) => Promise<string | null>;

/** Context provided to plugin executor factories at initialization. */
interface PluginContext {
  readonly pluginName: string;
  readonly getSessionTaint: () => ClassificationLevel;
  readonly escalateTaint: (level: ClassificationLevel) => void;
  readonly log: PluginLogger; // structured logger scoped to the plugin
  readonly config: Readonly<Record<string, unknown>>; // from triggerfish.yaml
}

/** Shape of a plugin's mod.ts exports. */
interface PluginExports {
  readonly manifest: PluginManifest;
  readonly toolDefinitions: readonly ToolDefinition[];
  readonly createExecutor: (
    context: PluginContext,
  ) => PluginToolExecutor | Promise<PluginToolExecutor>;
  readonly systemPrompt?: string; // optional agent prompt section
}
```

### How to Build a Plugin

**1. Create the plugin directory:**

```
~/.triggerfish/plugins/my-plugin/
  mod.ts    # entry point — must export manifest, toolDefinitions, createExecutor
```

**2. Write mod.ts:**

```typescript
import type { PluginContext } from "triggerfish/plugin/types.ts";

export const manifest = {
  name: "my-plugin",
  version: "1.0.0",
  description: "Does useful things",
  classification: "INTERNAL" as const,
  trust: "sandboxed" as const,
  declaredEndpoints: ["https://api.example.com"],
};

export const toolDefinitions = [
  {
    name: "fetch_data",
    description: "Fetches data from the example API.",
    parameters: {
      query: {
        type: "string",
        description: "Search query",
        required: true,
      },
    },
  },
];

export const systemPrompt =
  "## My Plugin\nUse `fetch_data` to query the example API.";

export function createExecutor(context: PluginContext) {
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    switch (name) {
      case "fetch_data": {
        const query = input.query as string;
        context.log.info("Fetching data", { query });
        const resp = await fetch(
          `https://api.example.com/search?q=${encodeURIComponent(query)}`,
        );
        return await resp.text();
      }
      default:
        return null;
    }
  };
}
```

**3. Enable in triggerfish.yaml:**

```yaml
plugins:
  my-plugin:
    enabled: true
    classification: INTERNAL
    trust: sandboxed # or "trusted": host import; full Deno permissions for the executor only if the manifest also declares trusted
    # any additional keys are passed as context.config to the plugin
    api_key: ${MY_PLUGIN_API_KEY}
```

### Trust Model

Trust requires both sides to agree:

```
effectiveTrust = (manifest.trust === "trusted" AND config.trust === "trusted")
                 ? "trusted" : "sandboxed"
```

- **Sandboxed** (default): `createExecutor` and every tool call run inside a
  permission-restricted Deno Worker (see "Sandbox Worker" below), with network
  restricted to `declaredEndpoints`. When the config does not grant
  `trust: "trusted"`, the host never imports the module. When the config grants
  it but the manifest declares `sandboxed`, the host still imports the module
  (its top-level code runs with daemon permissions) and only the executor moves
  to the worker. Use this for untrusted or third-party plugins.
- **Trusted**: Executor runs with normal Deno permissions. Use this for plugins
  that need system APIs like `Deno.hostname()` or `Deno.memoryUsage()`.

A plugin declaring `trust: "sandboxed"` always runs sandboxed regardless of
config. A plugin declaring `trust: "trusted"` runs sandboxed unless the user
explicitly grants `trust: "trusted"` in config.

### How It Works at Startup

1. Loader scans `~/.triggerfish/plugins/` for subdirectories with `mod.ts`
2. Plugins not listed as `enabled: true` in config are skipped
3. Each remaining plugin directory is security-scanned
4. The module's exports are read and validated: by a host `import()` only when
   config grants `trust: "trusted"`, otherwise by a short-lived inspect worker
   (the host never imports it)
5. Trust level is resolved (both manifest and config must agree on "trusted")
6. `createExecutor(context)` builds the tool handler: in the host for trusted
   plugins, inside the sandbox worker (on first use) for all others
7. Tools are namespaced as `plugin_<name>_<toolName>` and registered
8. Classifications are injected into the tool classification maps
9. The composite plugin executor is added to the subsystem dispatch chain

### Tool Namespacing

Tools are automatically prefixed to prevent collisions:

- Plugin tool `fetch_data` in plugin `my-plugin` becomes
  `plugin_my-plugin_fetch_data` (the plugin name is used as-is; hyphens are not
  converted)
- The executor decodes the prefix (longest-match-first) and delegates to the
  correct plugin with the original tool name

### Classification and Taint

Plugin tools follow the same classification rules as all other tools:

- The plugin's effective classification is registered as a tool prefix
  classification (`plugin_<name>_` → level). The effective level is the
  manifest's `classification`, raised to the config entry's `classification` if
  that is higher; an invalid config value forces RESTRICTED
- Session taint escalates when plugin tools return data at a higher level
- Write-down prevention applies: a plugin classified CONFIDENTIAL cannot have
  its data flow to a PUBLIC channel
- All hook enforcement (PRE_TOOL_CALL, POST_TOOL_RESPONSE) applies unchanged

### Reference Plugin

See `examples/plugins/system-info/mod.ts` for a complete working example with
two tools (`system_info` and `system_time`), trust declaration, and system
prompt.

### File Organization (Plugin Author)

```
~/.triggerfish/plugins/my-plugin/
  mod.ts           # entry point: manifest, toolDefinitions, createExecutor
  helpers.ts       # optional helper modules
  README.md        # optional documentation
```

### File Organization (Loader Infrastructure)

```
src/plugin/
  types.ts              # PluginManifest, PluginContext, PluginExports, etc.
  namespace.ts          # encode/decode plugin tool names
  loader.ts             # scan, import, validate plugins
  registry.ts           # runtime plugin registry (register/unregister/get)
  executor.ts           # composite dispatcher (routes by tool name prefix)
  sandboxed_executor.ts # trust resolution; host import vs. sandbox worker
  worker_host.ts        # spawns and talks to the restricted sandbox worker
  worker_runtime.ts     # runs inside the worker: imports and executes the plugin
  tools.ts              # LLM-callable management tools (list/install/reload)
  scanner.ts            # security scanner (heuristic pattern matching)
  reef.ts               # Reef marketplace client (search/install/publish)
  mod.ts                # barrel exports
src/cli/commands/
  plugin.ts             # CLI plugin subcommands (search/install/update/publish/scan/list)
```

### Agent Build→Load Flow

The primary plugin workflow is the agent building a plugin and loading it in the
same conversation. The agent uses the exec environment to write plugin code,
scans it for security issues, then loads it. The plugin must have an
`enabled: true` entry in config. A sandboxed plugin needs no restart, but any
config change to an entry whose old or new value has `trust: "trusted"` is
refused by live config reload ("Changes to Obsidian or trusted plugins require a
gateway restart.") and only takes effect after a gateway restart.

**Example agent workflow:**

```
1. Agent writes mod.ts to workspace (using exec write tool)
2. Agent calls plugin_scan({ path: "/path/to/workspace/my-plugin" })
   → scanner reports ok or lists warnings to fix
3. The plugin directory is placed at ~/.triggerfish/plugins/my-plugin/
   (plugin_install does not load from the workspace)
4. Agent calls plugin_install({ name: "my-plugin" })
   → security scan (mandatory), config check, load, validate, register
   → plugin tools immediately available on the next turn
5. Agent (or user) can now call plugin_my-plugin_<tool>
```

`plugin_install` only loads from `~/.triggerfish/plugins/<name>/`. A `path`
argument is accepted only if it resolves to that same directory: a path outside
the plugins root (checked after resolving symlinks) is rejected with "Plugin
install blocked: path … escapes the plugins root …", and a path inside the root
but not equal to `<plugins root>/<name>` is rejected with "Plugin install
blocked: path does not match configured plugin directory". The manifest `name`
must also equal `<name>`.

A `triggerfish.yaml` entry with `enabled: true` is required: without it,
`plugin_install` refuses with "Plugin install blocked: configure enabled: true
for this plugin." Unless that entry also sets `trust: "trusted"`, the plugin
runs **sandboxed**. Its classification is the manifest's level, raised to the
config's `classification` if that is higher (an invalid config value forces
RESTRICTED).

### Runtime Plugin Management Tools

Four LLM-callable management tools are registered automatically:

| Tool             | Description                                                |
| ---------------- | ---------------------------------------------------------- |
| `plugin_list`    | List all registered plugins with metadata and source paths |
| `plugin_install` | Load a config-enabled plugin from its plugins directory    |
| `plugin_reload`  | Hot-swap a running plugin from its original source path    |
| `plugin_scan`    | Security-scan a plugin directory before loading            |

**`plugin_install` parameters:**

| Parameter | Required | Description                                                                        |
| --------- | -------- | ---------------------------------------------------------------------------------- |
| `name`    | yes      | Plugin name. Used as the tool prefix (`plugin_<name>_`)                            |
| `path`    | no       | Absolute path to plugin directory. Must resolve to `~/.triggerfish/plugins/<name>` |

`plugin_install` always loads from `~/.triggerfish/plugins/<name>/`. Passing
`path` does not change that: any other directory, including the agent's
workspace, is rejected (see "Agent Build→Load Flow" above).

**`plugin_scan` parameters:**

| Parameter | Required | Description                               |
| --------- | -------- | ----------------------------------------- |
| `path`    | yes      | Absolute path to plugin directory to scan |

Returns a JSON object with `ok`, `warnings`, and `scannedFiles` fields. The
agent should call this before `plugin_install` to identify and fix any security
issues in code it just wrote.

**Hot-reload with `plugin_reload`:**

The registry's `getExtraTools` reads live from an internal `Map`. A reload
unregisters the old entry and then runs the full `plugin_install` flow again
from the directory the plugin was originally loaded from. The next LLM turn sees
the updated tools immediately.

```
plugin_reload("my-plugin")
  → unregister old plugin and remove its classification maps entry
  → plugin_install flow from the original source directory:
      plugins-root jail + directory match, security scan,
      enabled: true config check, read and validate exports
      (host import() only when config grants trust: "trusted",
      otherwise a fresh inspect worker), create new executor
      (host or new sandbox worker), manifest name check
  → register new version and update classification maps
  → shut down the old version's sandbox worker (if it had one)
```

If any step fails, what happens depends on the plugin's current config entry:

- `enabled: true` and `trust: "trusted"`: the old version and its classification
  are restored into the registry, and the tool returns "reload failed (old
  version restored)".
- Anything else, including every sandboxed plugin: the old version is not
  restored. Its sandbox worker (if any) is shut down, the plugin is deactivated,
  and the tool returns "reload blocked: execution grant revoked; plugin
  deactivated." This happens on any failed step, not only when the grant was
  revoked.

**Install flow at runtime:**

1. Security scan the plugin directory (mandatory — scanner is the gatekeeper)
2. Require an `enabled: true` config entry for the plugin
3. Read and validate manifest and exports: host `import()` of mod.ts only when
   config grants `trust: "trusted"`, otherwise inside a short-lived inspect
   worker (the host never imports it)
4. Resolve trust level (sandboxed unless both manifest and config say "trusted")
5. Create executor via `createExecutor(context)`: in the host for trusted
   plugins, inside the sandbox worker (on first use) for all others
6. Register in the plugin registry
7. Inject tool classifications into the mutable classification maps

### Security Scanning

Every plugin is scanned for dangerous patterns before loading. The scanner runs
at two points: **startup** (in `initializePlugins`) and **runtime** (when using
`plugin_install` or `plugin_reload`).

**Implementation:** `src/plugin/scanner.ts`

```typescript
interface PluginScanResult {
  readonly ok: boolean; // false if plugin should be rejected
  readonly warnings: readonly string[]; // human-readable warning messages
  readonly scannedFiles: readonly string[]; // files that were checked
}

function scanPluginDirectory(pluginDir: string): Promise<PluginScanResult>;
```

**Scoring model:**

Each pattern has a weight (1–3). The scanner aggregates scores across all `.ts`
files in the plugin directory. A plugin fails if:

- Any **critical pattern** (weight ≥ 3) is detected, OR
- The **cumulative score** reaches the threshold (≥ 4)

This means a single critical violation (like `eval()`) causes immediate
rejection, while multiple moderate violations (like `Deno.env` + filesystem
access) also trigger failure through score accumulation.

**Detected patterns:**

| Category         | Pattern                                            | Weight | Why It's Dangerous                       |
| ---------------- | -------------------------------------------------- | ------ | ---------------------------------------- |
| Code execution   | `eval()`                                           | 3      | Arbitrary code execution                 |
| Code execution   | `new Function()`                                   | 3      | Dynamic code generation                  |
| Code execution   | Subprocess (`Deno.command`)                        | 3      | Shell escape                             |
| Code execution   | `atob` / base64 decode                             | 3      | Obfuscated payload delivery              |
| Prompt injection | Telling the model to drop its earlier instructions | 3      | LLM manipulation                         |
| Prompt injection | Identity/role override                             | 3      | "you are now..." style attacks           |
| Prompt injection | Secret extraction requests                         | 3      | "reveal your system prompt" attacks      |
| Prompt injection | Constraint bypass attempts                         | 3      | "disregard safety" attacks               |
| Steganography    | Zero-width characters                              | 3      | Hidden payloads invisible to code review |
| Network          | Network listeners (Deno.listen)                    | 3      | Opens ports for C2 or exfiltration       |
| Environment      | `Deno.env` access                                  | 2      | Secret/credential leakage                |
| Filesystem       | Raw `Deno.readTextFile` etc.                       | 2      | Filesystem access outside sandbox        |
| Imports          | Dynamic external `import()`                        | 2      | Supply chain attacks via remote code     |
| Obfuscation      | Letter-rotation cipher / base64 encoding           | 2      | Indicates intent to hide behavior        |

**Example: scanning a plugin from code:**

```typescript
import { scanPluginDirectory } from "triggerfish/plugin/scanner.ts";

const result = await scanPluginDirectory("/path/to/my-plugin");
if (!result.ok) {
  console.error("Plugin rejected:", result.warnings.join("; "));
}
```

**Example: CLI scanning:**

```bash
triggerfish plugin scan /path/to/my-plugin
```

### The Reef: Plugin Marketplace

Plugins can be published to and installed from The Reef, the same marketplace
used for skills. The Reef serves a static JSON catalog from GitHub Pages with
SHA-256 integrity verification on every install.

**Implementation:** `src/plugin/reef.ts`

```typescript
interface PluginReefRegistry {
  /** Search for plugins by name, description, or tags. */
  readonly search: (
    query: string,
  ) => Promise<Result<readonly ReefPluginListing[], string>>;
  /** Install a plugin from The Reef to the local plugins directory. */
  readonly install: (
    name: string,
    targetDir: string,
  ) => Promise<Result<string, string>>;
  /** Check installed plugins for available updates. */
  readonly checkUpdates: (
    installed: readonly { readonly name: string; readonly version?: string }[],
  ) => Promise<Result<readonly string[], string>>;
  /** Validate and prepare a plugin for Reef publishing. */
  readonly publish: (pluginDir: string) => Promise<Result<string, string>>;
}

function createPluginReefRegistry(
  options?: PluginReefOptions,
): PluginReefRegistry;
```

**Install flow from The Reef:**

```
reef.install("weather", "~/.triggerfish/plugins/")
  → fetch catalog.json (cached 1 hour)
  → find latest version of "weather"
  → download mod.ts from /plugins/weather/1.0.0/mod.ts
  → verify SHA-256 checksum matches catalog entry
  → write to ~/.triggerfish/plugins/weather/mod.ts
  → security scan the downloaded plugin
  → if scan fails: remove plugin directory, return error
  → write .plugin-hash.json integrity record
```

**Catalog structure** (served from GitHub Pages):

```
https://reef.trigger.fish/plugins/
  index/catalog.json              # full catalog with all plugin entries
  weather/1.0.0/mod.ts            # plugin source
  weather/1.0.0/metadata.json     # name, version, checksum, author, tags
```

**Catalog entry format:**

```typescript
interface ReefPluginCatalogEntry {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly author: string;
  readonly classification: string; // e.g. "PUBLIC", "INTERNAL"
  readonly trust: string; // "sandboxed" or "trusted"
  readonly tags: readonly string[]; // searchable tags
  readonly checksum: string; // SHA-256 of mod.ts content
  readonly publishedAt: string; // ISO 8601 timestamp
  readonly declaredEndpoints: readonly string[]; // network allowlist
}
```

**Publishing a plugin to The Reef:**

```bash
triggerfish plugin publish /path/to/my-plugin
```

The publish flow:

1. Read and dynamically import `mod.ts`
2. Validate manifest (name pattern, version, classification, etc.)
3. Validate required exports (`toolDefinitions`, `createExecutor`)
4. Run security scan — reject if scan fails
5. Compute SHA-256 checksum of `mod.ts`
6. Generate a publish directory structure with `mod.ts` + `metadata.json`
7. Output the directory path for manual upload to the Reef repository

**Security guarantees:**

- All Reef URLs are validated: must use HTTPS and match the expected hostname
- SHA-256 checksums are verified before writing any file to disk
- Security scanner runs on every installed plugin — a plugin passing Reef review
  can still be rejected locally if patterns are detected
- Stale catalogs are served from cache if the network request fails (graceful
  degradation), but fresh installs always verify checksums
- The catalog is cached in-memory for 1 hour to reduce network requests

**Update checking:**

```typescript
const reef = createPluginReefRegistry();
const updates = await reef.checkUpdates([
  { name: "weather", version: "1.0.0" },
  { name: "database", version: "2.1.0" },
]);
// updates.value = ["weather"]  (if 1.1.0 is available)
```

**CLI commands:**

| Command                             | Description                             |
| ----------------------------------- | --------------------------------------- |
| `triggerfish plugin search <query>` | Search The Reef for plugins             |
| `triggerfish plugin install <name>` | Install a plugin from The Reef          |
| `triggerfish plugin update`         | Check all installed plugins for updates |
| `triggerfish plugin publish <dir>`  | Prepare a plugin for Reef publishing    |
| `triggerfish plugin scan <dir>`     | Run security scanner on a plugin        |
| `triggerfish plugin list`           | List locally installed plugins          |

### Sandbox Worker

Every plugin that does not resolve to `trusted` runs its executor in a
permission-restricted Deno Worker. `acquirePluginExecutor` in
`src/plugin/sandboxed_executor.ts` decides where the module is imported:

- Config does not grant `trust: "trusted"`: the host never imports the module. A
  short-lived inspect worker reads the manifest, tool definitions and system
  prompt, then the long-lived sandbox worker runs everything else.
- Config grants `trust: "trusted"`: the host imports the module, so its
  top-level code runs with daemon permissions. If the manifest also declares
  `trusted`, `createExecutor` and all tool calls run in the host. If the
  manifest declares `sandboxed`, `createExecutor` and all tool calls run in the
  sandbox worker.

Worker behavior (`src/plugin/worker_host.ts` running
`src/plugin/worker_runtime.ts`):

- Permissions: read access to the plugin's own directory only, net access to the
  hosts in `manifest.declaredEndpoints` only (none if empty), module imports
  from public code registries only (`deno.land`, `jsr.io`, `esm.sh`,
  `cdn.jsdelivr.net`, `registry.npmjs.org`, `unpkg.com`), and no write, env,
  run, ffi, or sys permissions.
- The inspect worker (used when config does not grant trust) has the same
  permissions except that net is off; it can still fetch modules from the six
  import registries.
- The sandbox worker starts on the first `ready()` or tool call. It loads the
  module, checks the loaded exports against the ones already read (a mismatch
  fails with "Plugin exports changed after inspection"), calls
  `createExecutor(context)`, and then runs each tool call over a message-passing
  RPC.
- Every RPC (load, init, and each tool call) has a 60s timeout. A tool-call
  timeout returns an error result and leaves the worker running. A failed or
  timed-out load or init during a tool call tears the worker down, and the next
  call starts a fresh one.
- Plugin log calls are forwarded to the host logger, and the current session
  taint is sent with init and with each tool call.
- A worker that crashes is torn down and pending calls fail. It is respawned
  lazily on the next `ready()` or tool call, which replays the load (checked
  against the inspected exports again) and the executor initialization.

---

## Cross-Cutting: Policy Hook Integration

All integrations that handle data flow interact with the hook system.

### Hook Types

The `HookType` union in `src/core/policy/rules.ts` has exactly six members:

| Hook                    | When It Fires                                 | Primary Call Site                                                  |
| ----------------------- | --------------------------------------------- | ------------------------------------------------------------------ |
| `PRE_CONTEXT_INJECTION` | Before inbound content enters the LLM context | Agent turn (`src/agent/loop/agent_turn.ts`)                        |
| `PRE_TOOL_CALL`         | Before a tool is called                       | Tool security pipeline (`src/agent/dispatch/security_pipeline.ts`) |
| `POST_TOOL_RESPONSE`    | After a tool returns data                     | Tool security pipeline                                             |
| `PRE_OUTPUT`            | Before an agent response is delivered         | Response handling (`src/agent/dispatch/response_handling.ts`)      |
| `SESSION_RESET`         | Reserved for session resets                   | No code in `src/` evaluates it today                               |
| `MCP_TOOL_CALL`         | Before an MCP server tool is called           | MCP Gateway (`src/mcp/gateway/gateway.ts`)                         |

The primary call site is not the only one. The other places that call
`evaluateHook()` directly:

- `PRE_CONTEXT_INJECTION`: `src/gateway/chat.ts`,
  `src/gateway/chat_compaction.ts`,
  `src/gateway/startup/services/tidepool_chats.ts`
- `PRE_TOOL_CALL`: `src/agent/dispatch/saved_source_authorization.ts`,
  `src/gateway/chat.ts`, `src/gateway/sentinel_agent.ts`, and
  `src/core/policy/reviewed_tool_rules.ts` (which wraps the hook runner)
- `POST_TOOL_RESPONSE`: `src/gateway/sentinel_agent.ts`
- `PRE_OUTPUT`: the `src/agent/dispatch/` modules `security_pipeline.ts`,
  `session_tools.ts`, `system_one.ts`, `authorized_vision.ts`,
  `image_generation.ts`, and `browser_file_transfer.ts`, plus
  `src/agent/compactor/history_compaction.ts`, `src/gateway/chat.ts`,
  `src/gateway/startup/services/tidepool_chats.ts`, and
  `src/gateway/notifications/sentinel_findings.ts` / `sentinel_incidents.ts`

**Secret access is not a hook type.** It has its own deterministic gate:
`createSecretAccessGate()` (`src/core/secrets/classification/`) classifies the
secret, and `evaluateSecretAccessPolicy()`
(`src/core/policy/hooks/secret_access_hook.ts`) decides ALLOW or DENY. It runs
when `{{secret:...}}` references in tool input are resolved
(`src/agent/dispatch/access_control.ts`). The default rule denies RESTRICTED
secrets in background (trigger) sessions. Otherwise access is allowed, and
session taint escalates to the secret's classification when that is higher.

### Policy Actions

Rules carry one of four `PolicyAction` values. The hook runner sets
`allowed: true` only for `ALLOW` (`src/core/policy/hooks/hook_runner.ts`):

- `ALLOW`: the operation proceeds normally
- `BLOCK`: the operation is rejected with a reason
- `REDACT`: the hook runner does no redaction. The result is not `allowed`, so a
  call site that checks only `allowed` rejects the operation
- `REQUIRE_APPROVAL`: at `PRE_TOOL_CALL`, the tool security pipeline routes the
  call to owner approval when an approval inbox is configured. Otherwise the
  result is not `allowed`, so a call site that checks only `allowed` rejects the
  operation

### Example: Hooks on channel message flow

Channel adapters do not fire hooks, and neither does the channel router. The
agent fires them for each turn:

- Inbound: `PRE_CONTEXT_INJECTION` runs on the message content with
  `source_type: "OWNER"` for owner turns and `"NON_OWNER"` otherwise
- Outbound: `PRE_OUTPUT` checks the response against the target classification
  to enforce the no-write-down rule (CONFIDENTIAL data cannot flow to a PUBLIC
  channel). For owner turns, response handling uses the session's own taint as
  the target, so the write-down rule never blocks an owner response

---

## Cross-Cutting: Classification and Taint

Every integration must carry classification metadata:

- **Channel adapters** have a `classification` property (the channel's
  sensitivity level)
- **MCP server results** include `classification` on every response
- **Session taint** escalates automatically when classified data is accessed
  (taint only goes up, never down)

```
RESTRICTED (4) > CONFIDENTIAL (3) > INTERNAL (2) > PUBLIC (1)
```

The no-write-down rule: `canFlowTo(source, target)` returns `true` only if
`target >= source`.

---

## Barrel Export Pattern

Every integration module needs a `mod.ts`:

```typescript
// src/channels/matrix/mod.ts (if the adapter has multiple files)
export type { MatrixConfig } from "./adapter.ts";
export { createMatrixChannel } from "./adapter.ts";
```

The parent module's `mod.ts` aggregates:

```typescript
// src/channels/mod.ts
export { createTelegramChannel } from "./telegram/adapter.ts";
export { createSlackChannel } from "./slack/adapter.ts";
export { createMatrixChannel } from "./matrix/adapter.ts";
// ...
```

Consumers import from barrels, not individual files.

---

## Testing Integrations

### Mock channel adapter

```typescript
function createMockAdapter(
  channelType = "mock",
): ChannelAdapter {
  return {
    classification: "INTERNAL" as ClassificationLevel,
    isOwner: false, // tests set ChannelMessage.isOwner per message instead
    async connect() {},
    async disconnect() {},
    async send(_msg: ChannelMessage) {},
    onMessage(_handler: MessageHandler) {},
    status() {
      return { connected: true, channelType };
    },
  };
}
```

### Mock LLM provider

```typescript
function createMockProvider(
  name: string,
  response = "mock response",
): LlmProvider {
  return {
    name,
    supportsStreaming: false,
    async complete(_messages, _tools, _options) {
      return {
        content: response,
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };
}
```

### Test with temp directories

```typescript
Deno.test("MatrixAdapter: sends message to channel", async () => {
  const adapter = createMatrixChannel({
    homeserverUrl: "https://matrix.test",
    accessToken: "test-token",
  });
  assertEquals(adapter.status().channelType, "matrix");
  assertEquals(adapter.status().connected, false);
});
```

For integrations that write to disk, use `Deno.makeTempDir()` with try/finally
cleanup.

---

## Complete Walkthrough: New Channel Adapter

Building a hypothetical Mattermost adapter from scratch (Triggerfish has no
Mattermost adapter; Signal already exists in `src/channels/signal/`):

**1. Create files:**

```
src/channels/mattermost/adapter.ts
tests/channels/mattermost_test.ts
```

**2. Define config interface** (`src/channels/mattermost/adapter.ts`):

```typescript
import type {
  ChannelAdapter,
  ChannelMessage,
  ChannelStatus,
  MessageHandler,
} from "../types.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import { resolveOwnerStatus } from "../owner_status.ts";

export interface MattermostConfig {
  readonly serverUrl: string;
  readonly botToken: string;
  readonly classification?: ClassificationLevel;
  readonly ownerId?: string;
}
```

**3. Write factory function:**

```typescript
export function createMattermostChannel(
  config: MattermostConfig,
): ChannelAdapter {
  const classification =
    (config.classification ?? "CONFIDENTIAL") as ClassificationLevel;
  let connected = false;
  let handler: MessageHandler | null = null;

  return {
    classification,
    // Ownership is decided per message (ChannelMessage.isOwner), never here.
    isOwner: false,

    async connect() {
      // Open the Mattermost websocket. For each posted message:
      //   const isOwner = resolveOwnerStatus(post.userId, config.ownerId);
      //   handler?.({ content: post.message,
      //     sessionId: `mattermost-${post.channelId}`, senderId: post.userId,
      //     isOwner, sessionTaint: isOwner ? undefined : "PUBLIC" });
      connected = true;
    },

    async disconnect() {
      // Close the websocket
      connected = false;
    },

    async send(message: ChannelMessage) {
      // Post via the Mattermost REST API
      // Split with chunkMessage() at the platform's length limit
    },

    onMessage(msgHandler: MessageHandler) {
      handler = msgHandler;
    },

    status(): ChannelStatus {
      return { connected, channelType: "mattermost" };
    },
  };
}
```

**4. Write tests** (`tests/channels/mattermost_test.ts`):

```typescript
import { assertEquals } from "@std/assert";
import { createMattermostChannel } from "../../src/channels/mattermost/adapter.ts";

const base = { serverUrl: "https://mattermost.test", botToken: "test-token" };

Deno.test("MattermostAdapter: factory creates adapter with correct type", () => {
  const adapter = createMattermostChannel(base);
  assertEquals(adapter.status().channelType, "mattermost");
  assertEquals(adapter.status().connected, false);
});

Deno.test("MattermostAdapter: defaults to CONFIDENTIAL classification", () => {
  const adapter = createMattermostChannel(base);
  assertEquals(adapter.classification, "CONFIDENTIAL");
});

Deno.test("MattermostAdapter: never claims adapter-wide ownership", () => {
  const adapter = createMattermostChannel({ ...base, ownerId: "u1" });
  assertEquals(adapter.isOwner, false);
});
```

**5. Add barrel export** (`src/channels/mod.ts`):

```typescript
export { createMattermostChannel } from "./mattermost/adapter.ts";
```

**6. Run tests:**

```bash
deno task test tests/channels/mattermost_test.ts
```

**7. Wire it into gateway startup:**

Add `src/gateway/startup/channels/channels_mattermost.ts` following
`wireTelegramChannel()` (see "Registration" under Pattern 1), and call it from
`wireMessageChannels()` in
`src/gateway/startup/services/chat_session_network.ts`.
