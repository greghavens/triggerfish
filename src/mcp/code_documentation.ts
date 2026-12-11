/**
 * Operator-bound documentation lookups over an authenticated MCP connector.
 *
 * A static, operator-reviewed binding names one exact tool (by name and
 * definition fingerprint) on one configured HTTPS connector and credential.
 * Discovery metadata is untrusted: it only has to match the reviewed
 * fingerprint. Every call and every delivery re-checks the connection
 * identity, binding digest, credential, explicit policy approval and the
 * caller's authority, then dispatches through the shared MCP executor.
 *
 * @module
 */

import type { HookRunner } from "../core/policy/hooks/hooks.ts";
import type { DocumentationLookupConfig } from "../core/config_types.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  documentationBindingDigest,
  fingerprintToolJson,
} from "../core/mcp_tool_binding.ts";
import { modelInventoryURL } from "../core/model_connection_config.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { SessionState } from "../core/types/session.ts";
import type {
  ToolDefinition,
  ToolExecutionContext,
} from "../core/types/tool.ts";
import { providerOAuthSecretName } from "../agent/providers/gateway_oauth.ts";
import type { McpDocumentationGrant } from "./gateway/gateway.ts";
import {
  decodeMcpToolName,
  getMcpToolDefinitions,
  type McpSharedExecutor,
  type McpToolDef,
} from "./executor.ts";
import type { ConnectedMcpServer, McpServerConfig } from "./manager_types.ts";
import type { McpResourceDeliveryAuthority } from "./resources.ts";
import { retainedInventoryConnectorId } from "./retained_inventory.ts";

const unavailable = "Error: The MCP documentation is unavailable.";
const serverPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const toolPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const argumentPattern = /^[a-z][a-z0-9_]{0,31}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const reservedServers = [
  retainedInventoryConnectorId,
  "sentinel",
  "operator",
  "triggerfish-control",
];

function usesReservedServerName(id: string): boolean {
  const name = id.toLowerCase();
  return reservedServers.some((reserved) => name === reserved || name.startsWith(reserved + "_"));
}
// Arguments that could carry a location or command are never query or fixed arguments.
const deniedArgument =
  /^(?:url|uri|urls|href|link|host|hostname|domain|origin|endpoint|server|address|ip|port|path|paths|file|files|filename|dir|directory|cwd|command|cmd|shell|script|exec|program|args|argv|env)$/;
// Tool names suggesting mutation, execution or arbitrary retrieval are refused.
const deniedTool =
  /(?:^|[_.-])(?:create|update|delete|remove|write|set|put|post|patch|send|exec|execute|run|eval|deploy|install|push|publish|merge|move|rename|upload|download|fetch|browse|navigate|open|shell|command|admin|grant|revoke|scan|exploit|attack)(?:$|[_.-])/i;
const encoder = new TextEncoder();

/** Parsed operator-reviewed documentation binding. */
export interface McpDocumentationBinding {
  readonly tool: string;
  readonly toolSha256: string;
  readonly queryArgument: string;
  readonly description: string;
  readonly fixedArguments: Readonly<Record<string, string>>;
  readonly maxQueryChars: number;
  readonly maxResultBytes: number;
}

/** A binding together with the identity digest of its connector and credential. */
export interface BoundDocumentation {
  readonly binding: McpDocumentationBinding;
  readonly digest: string;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Plain structured text: no location, path, shell syntax or credential. */
function plainText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 &&
    value.length <= max && value.isWellFormed() &&
    !/[\p{Cc}\p{Cf}]/u.test(value) &&
    !/[\\/`$%~|<>]|:\/\/|\.\.|^\s*-/.test(value) &&
    redactCredentialText(value) === value;
}

function boundedInteger(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
): number | undefined {
  if (value === undefined) return fallback;
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= min && value <= max
    ? value
    : undefined;
}

/** Parse static operator config. Returns undefined for any invalid binding. */
export function parseDocumentationLookup(
  raw: DocumentationLookupConfig | undefined,
): McpDocumentationBinding | undefined {
  const value = record(raw);
  if (
    !value ||
    Object.keys(value).some((key) =>
      ![
        "reviewed",
        "tool",
        "tool_sha256",
        "query_argument",
        "description",
        "fixed_arguments",
        "max_query_chars",
        "max_result_bytes",
      ].includes(key)
    ) ||
    value.reviewed !== true ||
    typeof value.tool !== "string" || !toolPattern.test(value.tool) ||
    deniedTool.test(value.tool) ||
    typeof value.tool_sha256 !== "string" ||
    !digestPattern.test(value.tool_sha256) ||
    typeof value.query_argument !== "string" ||
    !argumentPattern.test(value.query_argument) ||
    deniedArgument.test(value.query_argument) ||
    typeof value.description !== "string" || !value.description.trim() ||
    value.description.length > 240 || !value.description.isWellFormed() ||
    /[\p{Cc}\p{Cf}]/u.test(value.description) ||
    redactCredentialText(value.description) !== value.description
  ) return;
  const fixed = value.fixed_arguments === undefined
    ? {}
    : record(value.fixed_arguments);
  if (
    !fixed || Object.keys(fixed).length > 4 ||
    Object.entries(fixed).some(([key, item]) =>
      !argumentPattern.test(key) || deniedArgument.test(key) ||
      key === value.query_argument || !plainText(item, 128)
    )
  ) return;
  const maxQueryChars = boundedInteger(value.max_query_chars, 1, 512, 256);
  const maxResultBytes = boundedInteger(
    value.max_result_bytes,
    256,
    24_000,
    16_000,
  );
  if (maxQueryChars === undefined || maxResultBytes === undefined) return;
  return Object.freeze({
    tool: value.tool,
    toolSha256: value.tool_sha256,
    queryArgument: value.query_argument,
    description: value.description as string,
    fixedArguments: Object.freeze({ ...fixed as Record<string, string> }),
    maxQueryChars,
    maxResultBytes,
  });
}

/**
 * Resolve the binding for an authenticated Streamable HTTP connector config.
 * undefined: no binding configured. null: a binding is configured but the
 * connector cannot carry it (not HTTPS, not authenticated, invalid binding).
 */
export function documentationBindingFor(
  cfg: McpServerConfig,
): BoundDocumentation | null | undefined {
  if (cfg.documentationLookup === undefined) return undefined;
  const binding = parseDocumentationLookup(cfg.documentationLookup);
  const endpoint = modelInventoryURL(cfg.url);
  const credential = cfg.oauth
    ? cfg.bearerTokenRef ? undefined : "oauth:" +
      providerOAuthSecretName("mcp:" + cfg.id, cfg.oauth)
    : cfg.bearerTokenRef;
  if (
    !binding || !endpoint || endpoint.protocol !== "https:" ||
    cfg.transport !== "streamable_http" || cfg.command || cfg.apiKeyRef ||
    cfg.additionalInventoryReads !== undefined ||
    cfg.inventoryWriteRequests !== undefined ||
    !credential || !cfg.classification || !serverPattern.test(cfg.id) ||
    (!cfg.oauth && !/^keychain:[a-zA-Z0-9_.:-]{1,160}$/.test(credential)) ||
    usesReservedServerName(cfg.id)
  ) return null;
  return {
    binding,
    digest: documentationBindingDigest({
      id: cfg.id,
      endpoint: endpoint.href,
      credential,
      classification: cfg.classification,
      binding,
    }),
  };
}

/** The live discovered definition must be exactly the reviewed one, and inert. */
export function matchesDocumentationTool(
  definition: unknown,
  binding: McpDocumentationBinding,
): boolean {
  const tool = record(definition);
  if (
    !tool || tool.name !== binding.tool ||
    fingerprintToolJson(tool) !== binding.toolSha256
  ) return false;
  const schema = record(tool.inputSchema);
  const properties = record(schema?.properties);
  if (!schema || schema.type !== "object" || !properties) return false;
  const allowed = new Set([
    binding.queryArgument,
    ...Object.keys(binding.fixedArguments),
  ]);
  if (
    Object.keys(properties).some((key) => !allowed.has(key)) ||
    [...allowed].some((key) => record(properties[key])?.type !== "string")
  ) return false;
  const required = schema.required;
  if (
    required !== undefined &&
    (!Array.isArray(required) ||
      required.some((key) => typeof key !== "string" || !allowed.has(key)))
  ) return false;
  const annotations = record(tool.annotations);
  return !annotations ||
    (annotations.readOnlyHint !== false &&
      annotations.destructiveHint !== true);
}

type Connector = ConnectedMcpServer & {
  readonly connectionId: string;
  readonly classification: ClassificationLevel;
  readonly documentationBinding: {
    readonly digest: string;
    readonly tool: string;
  };
};

/** Session authority supplied by the Code runtime for each turn. */
export interface McpDocumentationAuthority {
  readonly classification: ClassificationLevel;
  readonly session: () => SessionState;
  readonly current: () => boolean;
  /** The current reviewed agent profile still permits the lookup tool. */
  readonly permitted: (name: string) => boolean;
  readonly reauthorize: () => Promise<void>;
  readonly retainDeliveryAuthority?: (
    source: McpResourceDeliveryAuthority,
  ) => void;
}

export function createMcpDocumentationLookup(options: {
  /** Already-configured, connected, authenticated connectors only. */
  readonly connections: () => readonly ConnectedMcpServer[];
  /** All connected and reserved IDs used by the shared MCP dispatcher. */
  readonly serverIds: () => readonly string[];
  /** Static operator binding for a configured connector, if any. */
  readonly binding: (id: string) => BoundDocumentation | undefined;
  /** Whether the connector's configured credential is still present. */
  readonly credentialCurrent: (id: string) => Promise<boolean>;
  /** Explicit policy approval through the MCP gateway. */
  readonly authorize: (grant: McpDocumentationGrant) => Promise<boolean>;
  /** The shared MCP executor. */
  readonly execute: McpSharedExecutor;
  readonly hookRunner: HookRunner;
}) {
  function resolve(server: ConnectedMcpServer) {
    const bound = options.binding(server.id);
    if (
      !bound || !server.documentationBinding ||
      server.documentationBinding.digest !== bound.digest ||
      server.documentationBinding.tool !== bound.binding.tool
    ) return;
    const matching = server.tools.filter(({ name }) =>
      name === bound.binding.tool
    );
    return matching.length === 1 &&
        matchesDocumentationTool(matching[0], bound.binding)
      ? bound
      : undefined;
  }

  function eligible(ceiling: ClassificationLevel): Connector[] {
    return options.connections().filter((server): server is Connector =>
      !!server.connectionId && server.classification !== undefined &&
      serverPattern.test(server.id) &&
      !usesReservedServerName(server.id) &&
      !server.inventorySourceDigest && !!resolve(server) &&
      canFlowTo(server.classification, ceiling)
    );
  }

  return {
    forSession(authority: McpDocumentationAuthority) {
      const serverIds = options.serverIds();
      const catalog = new Map<string, {
        server: Connector;
        bound: BoundDocumentation;
        client: Connector["client"];
        adapter: Connector["server"];
        classification: ClassificationLevel;
        definition: ToolDefinition & Pick<McpToolDef, "mcpTarget">;
      }>();
      for (const server of eligible(authority.classification)) {
        const bound = resolve(server)!;
        const tools = server.tools.filter(({ name }) =>
          name === bound.binding.tool
        );
        const [entry] = getMcpToolDefinitions(
          [{ ...server, tools }],
          server.id,
          serverIds,
        );
        if (!entry || !authority.permitted(entry.name)) continue;
        catalog.set(entry.name, {
          server,
          bound,
          client: server.client,
          adapter: server.server,
          classification: server.classification,
          definition: {
            ...entry,
            description: bound.binding.description,
            parameters: {
              [bound.binding.queryArgument]: {
                type: "string",
                required: true,
                description:
                  "Plain-text documentation question. Do not include paths, URLs, commands or secrets.",
              },
            },
          },
        });
      }

      type Entry = NonNullable<ReturnType<typeof catalog.get>>;
      const current = (
        { server, bound, definition, client, adapter, classification }: Entry,
      ) => {
        const taint = authority.session().taint;
        return authority.current() && authority.permitted(definition.name) &&
          decodeMcpToolName(definition.name, options.serverIds())?.serverId === server.id &&
          eligible(authority.classification).includes(server) &&
          canFlowTo(taint, authority.classification) &&
          server.client === client && server.server === adapter &&
          server.classification === classification &&
          canFlowTo(classification, authority.classification) &&
          server.connectionId === definition.mcpTarget.connectionId &&
          resolve(server)?.digest === bound.digest;
      };
      const operationCurrent = (context?: ToolExecutionContext) =>
        authority.current() && !context?.signal?.aborted &&
        context?.isDispatchCurrent?.() !== false;
      async function grant(entry: Entry, query: string) {
        const { server, bound } = entry;
        return current(entry) &&
          await options.credentialCurrent(server.id) && current(entry) &&
          await options.authorize({
            serverUri: "mcp://" + server.id,
            serverClassification: server.classification,
            toolName: bound.binding.tool,
            bindingDigest: bound.digest,
            query,
            workspaceClassification: authority.classification,
            session: authority.session(),
          }) && current(entry);
      }
      async function contextAllows(entry: Entry, text: string) {
        const { server } = entry;
        if (!current(entry) || redactCredentialText(text) !== text) {
          return false;
        }
        const fields = {
          source_type: "MCP_DOCUMENTATION",
          source_classification: server.classification,
          server_uri: "mcp://" + server.id,
          target_classification: authority.classification,
        };
        for (const hook of ["PRE_CONTEXT_INJECTION", "PRE_OUTPUT"] as const) {
          const result = await options.hookRunner.evaluateHook(hook, {
            session: authority.session(),
            input: { ...fields, destination: "model", content: text },
            auditInput: fields,
          });
          if (
            !result.allowed || result.action !== "ALLOW" || !current(entry)
          ) return false;
        }
        return true;
      }

      const execute = async (
        entry: Entry,
        args: Readonly<Record<string, unknown>>,
        context?: ToolExecutionContext,
      ): Promise<string> => {
        if (
          !context?.bindResponseSource || !context.afterApprovedResponse ||
          !operationCurrent(context)
        ) return unavailable;
        try {
          const { server, bound, definition } = entry;
          const query = args[bound.binding.queryArgument];
          if (
            Object.keys(args).length !== 1 ||
            !Object.hasOwn(args, bound.binding.queryArgument) ||
            !plainText(query, bound.binding.maxQueryChars)
          ) return unavailable;
          await authority.reauthorize();
          const live = () => current(entry) && operationCurrent(context);
          if (!live() || !await grant(entry, query) || !live()) {
            return unavailable;
          }
          const lineage: ((text: string) => Promise<void>)[] = [];
          const output = await options.execute(
            definition.name,
            {
              ...bound.binding.fixedArguments,
              [bound.binding.queryArgument]: query,
            },
            {
              signal: context.signal,
              isDispatchCurrent: live,
              // Provenance is recorded only for a delivered, approved result.
              afterApprovedResponse: (persist) => lineage.push(persist),
            },
            authority.session(),
            definition.mcpTarget,
          );
          if (
            !live() || typeof output !== "string" || output === "(no output)" ||
            output.startsWith("Error:") || !output.isWellFormed() ||
            /(?![\t\r\n])[\p{Cc}\p{Cf}]/u.test(output) ||
            encoder.encode(output).length > bound.binding.maxResultBytes
          ) return unavailable;
          await authority.reauthorize();
          const text = JSON.stringify({
            source: "mcp://" + server.id,
            tool: bound.binding.tool,
            documentation: output,
          });
          if (
            !await contextAllows(entry, text) || !live() ||
            !await grant(entry, query) || !live()
          ) return unavailable;
          const deliveryCurrent = () => current(entry);
          const authorize = async () => {
            try {
              await authority.reauthorize();
              return await grant(entry, query) &&
                await contextAllows(entry, text) && deliveryCurrent();
            } catch {
              return false;
            }
          };
          context.bindResponseSource(deliveryCurrent, authorize);
          context.afterApprovedResponse(async (approved) => {
            if (approved !== text || !deliveryCurrent()) return;
            for (const persist of lineage) await persist(approved);
            authority.retainDeliveryAuthority?.({
              current: deliveryCurrent,
              authorize,
            });
          });
          return text;
        } catch {
          return unavailable;
        }
      };
      return {
        tools: [...catalog.values()].map(({ definition }) => definition),
        available(name: string) {
          const entry = catalog.get(name);
          return !!entry && current(entry);
        },
        async execute(
          name: string,
          args: Readonly<Record<string, unknown>>,
          context?: ToolExecutionContext,
        ) {
          const entry = catalog.get(name);
          if (!entry || !current(entry)) return unavailable;
          const timeout = AbortSignal.timeout(20_000);
          const signal = context?.signal
            ? AbortSignal.any([context.signal, timeout])
            : timeout;
          if (signal.aborted) return unavailable;
          const stopped = Promise.withResolvers<string>();
          const abort = () => stopped.resolve(unavailable);
          signal.addEventListener("abort", abort, { once: true });
          try {
            return await Promise.race([
              execute(entry, args, { ...context, signal }),
              stopped.promise,
            ]);
          } finally {
            signal.removeEventListener("abort", abort);
          }
        },
      };
    },
  };
}
