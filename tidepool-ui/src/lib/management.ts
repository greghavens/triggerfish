import { isConnected, offTopic, onTopic, send } from "./stores/websocket.svelte.js";

function request<T>(fields: Record<string, unknown>, responseType: string): Promise<T> {
  if (!isConnected()) return Promise.reject(new Error("Connect to the gateway first."));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      offTopic("management", response);
      offTopic("shell", disconnected);
    };
    const response = (message: Record<string, unknown>) => {
      if (message.type !== responseType || message.requestId !== requestId) return;
      cleanup();
      const result = message.result as { error?: unknown } | undefined;
      if (typeof message.error === "string") reject(new Error(message.error));
      else if (typeof result?.error === "string") reject(new Error(result.error));
      else resolve(message.result as T);
    };
    const disconnected = (message: Record<string, unknown>) => {
      if (message.type !== "ws_disconnected") return;
      cleanup();
      reject(new Error("The gateway connection closed."));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("The gateway has not replied. Check the current status before retrying."));
    }, 125_000);
    onTopic("management", response);
    onTopic("shell", disconnected);
    send({ ...fields, requestId, topic: "management" });
  });
}

export function managementCall<T>(panel: "archives" | "cases" | "inventory" | "tools" | "connectors", action: string, fields: Record<string, unknown> = {}) {
  return request<T>({ type: "management_call", panel, args: { ...fields, action } }, "management_result");
}

export function stageProposal(panel: "tools" | "connectors", name: string, fields: { component?: string; source?: string; expected?: string }) {
  return request<{ digest: string }>({ type: "stage_proposal", panel, name, ...fields }, "management_result");
}

export type Approval = {
  id: string;
  tool: string;
  description?: string;
  status: string;
  mcpLifecycle?: { connectorId: string; action: string };
};

export function listApprovals(before?: number) {
  return request<{ records: Approval[]; nextBefore: number | null }>({ type: "approval_inbox_list", ...(before !== undefined && { before }) }, "approval_inbox_result");
}

export function decideApproval(approvalId: string, approved: boolean) {
  return request<Approval>({ type: "approval_inbox_decide", approvalId, approved }, "approval_inbox_result");
}
