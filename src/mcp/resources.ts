/** Policy-bound access to advertised text resources over configured MCP connections. */
import type { HookRunner } from "../core/policy/hooks/hooks.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  parseClassification,
} from "../core/types/classification.ts";
import type { SessionState } from "../core/types/session.ts";
import type { ToolExecutionContext } from "../core/types/tool.ts";
import type { McpResourceGrant } from "./gateway/gateway.ts";
import type { ConnectedMcpServer } from "./manager_types.ts";
import { retainedInventoryConnectorId } from "./retained_inventory.ts";

const serverPattern = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/;
const reservedServers = new Set([
  retainedInventoryConnectorId,
  "sentinel",
  "operator",
  "triggerfish-control",
]);
const deniedSchemes = new Set([
  "file",
  "ui",
  "skill",
  "data",
  "blob",
  "javascript",
  "http",
  "ssh",
  "ftp",
  "unix",
  "about",
  "jar",
]);
const maxEntries = 24;
const maxServers = 8;
const maxContentBytes = 24_000;
const unavailable = "Error: The MCP resource is unavailable.";
const encoder = new TextEncoder();

type Operation = McpResourceGrant["operation"];
type Grant = { operation: Operation; uri?: string };
type Entry = {
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
  readonly template?: true;
};
type Connector = ConnectedMcpServer & {
  readonly connectionId: string;
  readonly classification: ClassificationLevel;
};
type Catalog = {
  readonly server: Connector;
  readonly entries: readonly Entry[];
};

export interface McpResourceDeliveryAuthority {
  readonly current: () => boolean;
  readonly authorize: () => Promise<boolean>;
}

export interface McpResourceAuthority {
  readonly classification: ClassificationLevel;
  readonly session: () => SessionState;
  readonly current: () => boolean;
  readonly reauthorize: () => Promise<void>;
  readonly retainDeliveryAuthority?: (
    source: McpResourceDeliveryAuthority,
  ) => void;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function advertisedUri(value: unknown): value is string {
  if (
    typeof value !== "string" || value.length > 512 ||
    !/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i.test(value) ||
    /[%\\?#{}\s\p{Cc}\p{Cf}]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(value) ||
    redactCredentialText(value) !== value
  ) return false;
  const url = URL.parse(value);
  return !!url?.hostname && !url.username && !url.password &&
    !deniedSchemes.has(url.protocol.slice(0, -1));
}

const maxTemplateVariables = 8;
const templateValue = "[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}";

/**
 * Splits a simple path template into literal segments around `{name}`
 * placeholders. The first literal must contain the scheme, authority and a
 * path slash. With two or more placeholders, every literal between adjacent
 * placeholders must begin with "/" so each value (which never contains "/")
 * binds to exactly one path position and matching stays unambiguous.
 */
function templateParts(value: string) {
  const match = /^(\w[\w+.-]*:\/\/[^/{}]+\/[^{}]*)\{/.exec(value);
  if (!match) return;
  const literals = [match[1]];
  const names: string[] = [];
  const rest = /\{([a-zA-Z][a-zA-Z0-9_]{0,63})\}([^{}]*)/y;
  rest.lastIndex = match[1].length;
  while (rest.lastIndex < value.length) {
    const part = rest.exec(value);
    if (!part || names.includes(part[1])) return;
    names.push(part[1]);
    literals.push(part[2]);
    if (names.length > maxTemplateVariables) return;
  }
  if (
    !names.length ||
    literals.slice(1, -1).some((literal) => !literal.startsWith("/")) ||
    !advertisedUri(literals.join("example"))
  ) return;
  return { literals };
}

function escapeLiteral(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

function matches(uri: string, entry: Entry) {
  if (!entry.template) return uri === entry.uri;
  const parts = templateParts(entry.uri);
  if (!parts) return false;
  const pattern = new RegExp(
    "^" + parts.literals.map(escapeLiteral).join(`(?:${templateValue})`) +
      "$",
  );
  return pattern.test(uri);
}

function metadata(value: unknown, max: number) {
  return typeof value === "string" && value.trim() && value.length <= max &&
      !/[\p{Cc}\p{Cf}]/u.test(value) && redactCredentialText(value) === value
    ? value
    : undefined;
}

function declaredAtOrBelow(
  entry: Record<string, unknown>,
  ceiling: ClassificationLevel,
) {
  const audience = record(entry.annotations)?.audience;
  if (
    audience !== undefined &&
    (!Array.isArray(audience) || !audience.includes("assistant"))
  ) return false;
  return [
    entry.classification,
    record(entry._meta)?.classification,
    record(entry.annotations)?.classification,
  ]
    .every((input) => {
      if (input === undefined) return true;
      if (typeof input !== "string") return false;
      const level = parseClassification(input);
      return level.ok && canFlowTo(level.value, ceiling);
    });
}

function textMime(value: unknown): value is string {
  return typeof value === "string" &&
    /^(?:text\/[a-z0-9.+-]+|application\/(?:json|xml|yaml|toml|markdown))(?:;\s*charset=utf-8)?$/i
      .test(value);
}

function parseEntry(
  value: unknown,
  template: boolean,
  ceiling: ClassificationLevel,
): Entry | undefined {
  const item = record(value);
  if (
    !item || !declaredAtOrBelow(item, ceiling) ||
    item.mimeType !== undefined && !textMime(item.mimeType)
  ) return;
  const uri = template ? item.uriTemplate : item.uri;
  if (
    typeof uri !== "string" || uri.length > 512 ||
    !(template ? templateParts(uri) : advertisedUri(uri))
  ) return;
  const name = metadata(item.name, 128);
  if (!name) return;
  return {
    uri,
    name,
    description: metadata(item.description, 240),
    mimeType: item.mimeType as string | undefined,
    ...(template && { template: true as const }),
  };
}

export function createMcpResourceReader(options: {
  /** Already-configured authenticated resource connections only. */
  readonly connections: () => readonly ConnectedMcpServer[];
  readonly authorize: (grant: McpResourceGrant) => Promise<boolean>;
  readonly hookRunner: HookRunner;
}) {
  function eligible(ceiling: ClassificationLevel): Connector[] {
    return options.connections().filter((server): server is Connector =>
      !!server.connectionId && server.classification !== undefined &&
      serverPattern.test(server.id) &&
      !reservedServers.has(server.id.toLowerCase()) &&
      !server.inventorySourceDigest &&
      !!server.initialization?.capabilities.resources &&
      !!server.client.readResource && canFlowTo(server.classification, ceiling)
    );
  }

  return {
    available: (classification: ClassificationLevel) =>
      eligible(classification).length > 0,
    forSession(authority: McpResourceAuthority) {
      const advertised = new Map<string, Catalog>();
      const identities = new WeakMap<
        Connector,
        Pick<Connector, "connectionId" | "classification" | "client">
      >();
      const current = (server: Connector) => {
        const taint = authority.session().taint;
        if (
          !authority.current() ||
          !eligible(authority.classification).includes(server) ||
          !canFlowTo(taint, authority.classification) ||
          !canFlowTo(server.classification, taint)
        ) return false;
        const original = identities.get(server);
        if (original) {
          return original.connectionId === server.connectionId &&
            original.classification === server.classification &&
            original.client === server.client;
        }
        identities.set(server, {
          connectionId: server.connectionId,
          classification: server.classification,
          client: server.client,
        });
        return true;
      };
      const operationCurrent = (context?: ToolExecutionContext) =>
        authority.current() && !context?.signal?.aborted &&
        context?.isDispatchCurrent?.() !== false;
      async function grant(server: Connector, entry: Grant) {
        return current(server) && await options.authorize({
          serverUri: "mcp://" + server.id,
          serverClassification: server.classification,
          workspaceClassification: authority.classification,
          session: authority.session(),
          operation: entry.operation,
          resourceUri: entry.uri,
        }) && current(server);
      }
      async function contextAllows(server: Connector, text: string) {
        if (!current(server) || redactCredentialText(text) !== text) {
          return false;
        }
        const fields = {
          source_type: "MCP_RESOURCE",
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
            !result.allowed || result.action !== "ALLOW" || !current(server)
          ) return false;
        }
        return true;
      }

      async function discover(
        server: Connector,
        context?: ToolExecutionContext,
      ) {
        const resources: Entry[] = [];
        const grants: Grant[] = [];
        const live = () => current(server) && operationCurrent(context);
        for (
          const operation of [
            "resources/list",
            "resources/templates/list",
          ] as const
        ) {
          if (
            (operation === "resources/templates/list" &&
              !server.client.listResourceTemplates) ||
            !live() || !await grant(server, { operation }) || !live()
          ) continue;
          let raw: readonly unknown[];
          try {
            raw = operation === "resources/list"
              ? await server.client.listResources(live)
              : await server.client.listResourceTemplates!(live);
          } catch {
            continue;
          }
          if (!live() || !Array.isArray(raw)) continue;
          const entries = raw.flatMap((row: unknown) => {
            const entry = parseEntry(
              row,
              operation === "resources/templates/list",
              server.classification,
            );
            return entry ? [entry] : [];
          }).slice(0, maxEntries - resources.length);
          if (
            !entries.length ||
            !await contextAllows(server, JSON.stringify(entries))
          ) continue;
          resources.push(...entries);
          grants.push({ operation });
          if (resources.length >= maxEntries) break;
        }
        return { entries: resources, grants };
      }

      function bind(
        context: ToolExecutionContext,
        sources: readonly {
          server: Connector;
          grants: readonly Grant[];
          text: string;
        }[],
        result: string,
        publish?: () => void,
      ) {
        const deliveryCurrent = () =>
          sources.every(({ server }) => current(server));
        const authorize = async () => {
          try {
            await authority.reauthorize();
            for (const { server, grants, text } of sources) {
              for (const entry of grants) {
                if (!await grant(server, entry)) return false;
              }
              if (!await contextAllows(server, text)) return false;
            }
            return deliveryCurrent();
          } catch {
            return false;
          }
        };
        context.bindResponseSource!(
          deliveryCurrent,
          authorize,
        );
        context.afterApprovedResponse!(async (approved) => {
          if (
            approved !== result ||
            !deliveryCurrent()
          ) return;
          publish?.();
          authority.retainDeliveryAuthority?.({
            current: deliveryCurrent,
            authorize,
          });
        });
      }

      const execute = async (
        tool: "list_mcp_resources" | "read_mcp_resource",
        args: Readonly<Record<string, unknown>>,
        context?: ToolExecutionContext,
      ): Promise<string> => {
        if (
          !context?.bindResponseSource || !context.afterApprovedResponse ||
          !operationCurrent(context)
        ) {
          return unavailable;
        }
        try {
          await authority.reauthorize();
          const { server: id, uri } = args;
          if (tool === "list_mcp_resources") {
            if (
              Object.keys(args).some((key) => key !== "server") ||
              (id !== undefined &&
                (typeof id !== "string" || !serverPattern.test(id)))
            ) return unavailable;
            const resources = [];
            const templates = [];
            const sources = [];
            const catalogs: Catalog[] = [];
            let remaining = maxEntries;
            for (
              const server of eligible(authority.classification).filter((
                { id: name },
              ) => id === undefined || id === name).slice(0, maxServers)
            ) {
              advertised.delete(server.id);
              const discovered = await discover(server, context);
              const entries = discovered.entries.slice(0, remaining);
              if (
                !entries.length || !operationCurrent(context) ||
                !current(server)
              ) continue;
              catalogs.push({ server, entries });
              sources.push({
                server,
                grants: discovered.grants,
                text: JSON.stringify(entries),
              });
              for (const { uri, template, ...metadata } of entries) {
                const info = { ...metadata, server: server.id };
                if (template) templates.push({ ...info, uriTemplate: uri });
                else resources.push({ ...info, uri });
              }
              remaining -= entries.length;
              if (!remaining) break;
            }
            if (!operationCurrent(context)) return unavailable;
            const result = JSON.stringify({ resources, templates });
            if (sources.length) {
              bind(context, sources, result, () => {
                for (const catalog of catalogs) {
                  if (advertised.size >= maxServers) {
                    advertised.delete(advertised.keys().next().value!);
                  }
                  advertised.set(catalog.server.id, catalog);
                }
              });
            }
            return result;
          }
          if (
            Object.keys(args).some((key) =>
              key !== "server" && key !== "uri"
            ) ||
            typeof id !== "string" || !serverPattern.test(id) ||
            !advertisedUri(uri)
          ) return unavailable;
          const catalog = advertised.get(id);
          if (
            !catalog || !catalog.entries.some((entry) => matches(uri, entry)) ||
            !current(catalog.server)
          ) return unavailable;
          const { server } = catalog;
          const live = () => current(server) && operationCurrent(context);
          const read: Grant = { operation: "resources/read", uri };
          if (!live() || !await grant(server, read)) return unavailable;
          const refreshed = await discover(server, context);
          if (
            !refreshed.entries.some((entry) => matches(uri, entry)) ||
            !live() || !await grant(server, read) || !live()
          ) return unavailable;
          const parts = await server.client.readResource!(uri, live);
          if (
            !live() || !await grant(server, read) || !live() ||
            !Array.isArray(parts) || !parts.length || parts.length > 8
          ) return unavailable;
          const content = [];
          let bytes = 0;
          for (const part of parts) {
            const data = record(part);
            if (
              !data || data.uri !== uri || typeof data.text !== "string" ||
              data.blob !== undefined ||
              !data.text.isWellFormed() ||
              /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\p{Cf}]/u.test(data.text) ||
              !declaredAtOrBelow(data, server.classification) ||
              data.mimeType !== undefined && !textMime(data.mimeType)
            ) return unavailable;
            bytes += encoder.encode(data.text).length;
            if (bytes > maxContentBytes) return unavailable;
            content.push({
              type: "text" as const,
              uri,
              text: data.text,
              mimeType: data.mimeType,
            });
          }
          const text = JSON.stringify({
            server: server.id,
            uri,
            contents: content,
          });
          if (
            encoder.encode(text).length > maxContentBytes ||
            !await contextAllows(server, text) || !live() ||
            !await grant(server, read) || !live()
          ) return unavailable;
          bind(context, [{
            server,
            grants: [...refreshed.grants, read],
            text,
          }], text);
          return text;
        } catch {
          return unavailable;
        }
      };
      return async (
        tool: Parameters<typeof execute>[0],
        args: Parameters<typeof execute>[1],
        context?: ToolExecutionContext,
      ) => {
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
            execute(tool, args, { ...context, signal }),
            stopped.promise,
          ]);
        } finally {
          signal.removeEventListener("abort", abort);
        }
      };
    },
  };
}
