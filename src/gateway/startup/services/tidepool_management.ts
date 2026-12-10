/** @module gateway/startup/services/tidepool_management */

import { AsyncLocalStorage } from "node:async_hooks";
import { captureOwnerSocket } from "../../../core/owner_socket.ts";
import { isCustomToolName } from "../../../core/custom_tool_intent.ts";
import { validMcpConnectorProposalSource } from "../../tools/executor/mcp_connector_proposal.ts";
import { stageTidepoolProposal } from "./tidepool_proposal_store.ts";
import type { ChatEventSender } from "../../../core/types/chat_event.ts";
import {
  type ApprovalInboxSocketService,
  routeApprovalInboxSocketRequest,
} from "../../approval_inbox_socket.ts";

const connectorActions: Record<string, readonly string[]> = {
  list: [],
  status: ["server_id"],
  tools: ["server_id"],
  catalog: ["server_id"],
  refresh_tools: ["server_id"],
  creation_status: ["server_id"],
  lifecycle_status: ["server_id"],
  add: ["server_id", "lifecycle_revision"],
  replace: ["server_id", "lifecycle_revision"],
  enable: ["server_id", "lifecycle_revision"],
  disable: ["server_id", "lifecycle_revision"],
  remove: ["server_id", "lifecycle_revision"],
  update: ["server_id", "tool_call_timeout_ms", "max_retries"],
};
const customToolActions: Record<string, readonly string[]> = {
  catalog: [],
  list: [],
  inspect: ["name"],
  status: ["name"],
  test: ["name", "revision"],
  apply: ["name", "revision"],
  retire: ["name", "revision"],
};
const categoryActions: Record<string, readonly string[]> = {
  run_categories: ["offset"],
  create_run_category: ["title", "requestId"],
  rename_run_category: ["categoryId", "expectedVersion", "title", "requestId"],
  delete_run_category: ["categoryId", "expectedVersion", "requestId"],
  categorize_runs: ["categoryId", "expectedVersion", "runTargets", "requestId"],
  clear_run_categories: ["runTargets", "requestId"],
};

type Confirm = (message: string) => Promise<boolean>;
const confirmation = new AsyncLocalStorage<Confirm>();

export function currentManagementConfirmation(): Confirm | undefined {
  return confirmation.getStore();
}

export function withManagementConfirmation<T>(
  prompt: Confirm,
  execute: () => T,
): T {
  return confirmation.run(prompt, execute);
}

export type TidepoolManagementCall = Readonly<{
  name: "operator_runs" | "mcp_manage" | "custom_tool_manage";
  args: Record<string, unknown>;
}>;

export function managementUsesConfirmation(
  call: TidepoolManagementCall,
): boolean {
  const { action } = call.args;
  return call.name === "mcp_manage"
    ? action === "update" || action === "refresh_tools"
    : call.name === "operator_runs" && typeof action === "string" &&
      action !== "run_categories" && Object.hasOwn(categoryActions, action);
}

type ExecuteManagement = (
  call: TidepoolManagementCall,
  signal: AbortSignal,
  sendEvent: ChatEventSender,
) => Promise<unknown>;

function managementCall(
  panel: unknown,
  raw: unknown,
): TidepoolManagementCall | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const args = raw as Record<string, unknown>;
  const { action } = args;
  if (typeof action !== "string") return;
  if (panel === "cases") {
    if (
      action === "list" &&
      Object.keys(args).every((key) => ["action", "offset"].includes(key))
    ) {
      return {
        name: "operator_runs",
        args: { ...args, kind: "sentinel", limit: 6 },
      };
    }
    if (
      Object.hasOwn(categoryActions, action) &&
      Object.keys(args).every((key) =>
        key === "action" || categoryActions[action].includes(key)
      )
    ) {
      if (
        Array.isArray(args.runTargets) &&
        args.runTargets.some((target) =>
          !target || typeof target !== "object" || target.kind !== "sentinel"
        )
      ) return;
      return { name: "operator_runs", args };
    }
    return;
  }
  if (panel === "inventory") {
    if (
      action === "list_companies" &&
      Object.keys(args).every((key) => ["action", "cursor"].includes(key))
    ) {
      return { name: "operator_runs", args };
    }
    return;
  }
  if (panel === "archives") {
    if (
      action === "archive_catalog" &&
      Object.keys(args).every((key) =>
        ["action", "query", "archiveStatus", "restoreStatus", "cursor", "limit"]
          .includes(key)
      )
    ) return { name: "operator_runs", args };
    return;
  }
  const actions = panel === "connectors"
    ? connectorActions
    : panel === "tools"
    ? customToolActions
    : undefined;
  if (
    !actions || !Object.hasOwn(actions, action) ||
    Object.keys(args).some((key) =>
      key !== "action" && !actions[action].includes(key)
    )
  ) return;
  return {
    name: panel === "connectors" ? "mcp_manage" : "custom_tool_manage",
    args,
  };
}

export function projectManagementResult(
  call: TidepoolManagementCall,
  value: unknown,
): unknown {
  if (call.name !== "mcp_manage" || !value || typeof value !== "object") {
    return value;
  }
  const result = value as Record<string, unknown>;
  const safeServer = (
    {
      id,
      classification,
      transport,
      enabled,
      configured,
      reachable,
      tool_call_timeout_ms,
      max_retries,
    }: Record<string, unknown>,
  ) => ({
    id,
    classification,
    transport,
    enabled,
    configured,
    reachable,
    tool_call_timeout_ms,
    max_retries,
  });
  if (call.args.action === "list" && Array.isArray(result.servers)) {
    return { servers: result.servers.map(safeServer) };
  }
  return call.args.action === "status" && !result.error
    ? safeServer(result)
    : value;
}

export function createTidepoolManagementHandler(
  execute: ExecuteManagement,
  inbox?: ApprovalInboxSocketService,
  readCatalog?: () =>
    | readonly { name: string; description: string }[]
    | undefined,
  proposalBase?: string,
) {
  return async (
    message: Record<string, unknown>,
    socket: WebSocket,
  ): Promise<void> => {
    const current = captureOwnerSocket();
    if (!current()) return;
    const send = (event: Record<string, unknown>) => {
      if (current() && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(event));
      }
    };
    const { topic: _topic, ...request } = message;
    if (
      routeApprovalInboxSocketRequest(
        request,
        inbox && {
          list(limit, before) {
            if (!current()) throw new Error("Owner socket closed.");
            return inbox.list(limit, before);
          },
          decide(id, decision) {
            if (!current()) throw new Error("Owner socket closed.");
            return inbox.decide(id, decision);
          },
          isWaiting: (signal) => inbox.isWaiting(signal),
        },
        (reply) => send({ ...reply, topic: "management" }),
      )
    ) return;
    const { requestId, panel } = request;
    if (typeof requestId !== "string" || !/^[a-z\d-]{1,80}$/i.test(requestId)) {
      return;
    }
    const reply = {
      topic: "management",
      type: "management_result",
      requestId,
      panel,
    };
    if (
      request.type === "management_call" && panel === "tools" && request.args &&
      typeof request.args === "object" &&
      Object.keys(request.args).length === 1 &&
      (request.args as Record<string, unknown>).action === "system_catalog"
    ) {
      const tools = readCatalog?.();
      send(
        tools
          ? { ...reply, result: { tools } }
          : { ...reply, error: "Tool catalog unavailable." },
      );
      return;
    }
    if (
      request.type === "stage_proposal" && proposalBase &&
      (panel === "tools" || panel === "connectors")
    ) {
      const { name, source, component, expected } = request;
      const validDigest = expected === undefined ||
        typeof expected === "string" && /^[a-f0-9]{64}$/.test(expected);
      try {
        if (!validDigest) throw new Error("Invalid proposal revision.");
        const custom = panel === "tools";
        let draft: string;
        if (
          custom && isCustomToolName(name) &&
          (component === "config" || component === "providers" ||
            component === "skills")
        ) {
          draft = JSON.stringify({ name, component });
        } else if (
          !custom && typeof name === "string" && typeof source === "string" &&
          validMcpConnectorProposalSource(source, name)
        ) {
          draft = source;
        } else {throw new Error(
            "Invalid proposal. Check the identifier and configuration fields.",
          );}
        const digest = stageTidepoolProposal(
          proposalBase,
          custom ? "custom-tool-proposals" : "mcp-proposals",
          `${name}.${custom ? "json" : "yaml"}`,
          draft,
          expected,
          current,
        );
        send({ ...reply, result: { digest } });
      } catch (error) {
        send({
          ...reply,
          error: error instanceof Error
            ? error.message
            : "Could not save proposal.",
        });
      }
      return;
    }
    const call = managementCall(panel, request.args);
    if (request.type !== "management_call" || !call) {
      send({ ...reply, error: "Invalid management action." });
      return;
    }
    const lifetime = new AbortController();
    const cancel = () => lifetime.abort();
    socket.addEventListener("close", cancel, { once: true });
    try {
      const result = await execute(
        call,
        lifetime.signal,
        (event) => send({ ...event, topic: "chat" }),
      );
      send({ ...reply, result: projectManagementResult(call, result) });
    } catch {
      send({
        ...reply,
        error: "The management action was blocked or is unavailable.",
      });
    } finally {
      socket.removeEventListener("close", cancel);
    }
  };
}
