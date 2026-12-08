import {
  applyCanvasMessage,
  changeCanvasOutput,
  loadCanvasWorkspace,
} from "../canvas_workspace.ts";
/**
 * Tide Pool host for A2UI (Agent-to-UI) protocol.
 *
 * This module re-exports all host-related types and provides the
 * `createA2UIHost` factory. The implementation is split across:
 * - `host_legacy.ts` — callback-based TidepoolHost
 * - `host_types.ts` — A2UIHost interface and state types
 * - `host_broadcast.ts` — socket broadcast helpers
 * - `host_chat.ts` — chat message dispatch
 * - `host_server.ts` — WebSocket upgrade and HTTP routing
 *
 * @module
 */

import { chatResults } from "../../../core/conversation/chat_results.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import { authenticatedChatEndpoint } from "../../../core/owner_socket.ts";
import type { ComponentTree } from "../components.ts";
import type {
  CanvasMessage,
  CanvasRenderComponentMessage,
} from "../canvas_protocol.ts";
import { buildTidepoolHtml } from "../ui.ts";
import type {
  A2UIHost,
  A2UIHostOptions,
  A2UIHostState,
  TopicHandler,
} from "./host_types.ts";
import { broadcastJsonToClients } from "./host_broadcast.ts";
import { routeHostRequest } from "./host_server.ts";
import { closeAllClientSockets } from "./host_server.ts";

// Re-export all public types so existing imports keep working
export type { TidepoolHost, TidepoolHostOptions } from "../host_legacy.ts";
export { createTidepoolHost } from "../host_legacy.ts";
export type { A2UIHost, A2UIHostOptions } from "./host_types.ts";

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a new A2UI WebSocket host.
 *
 * The host uses `Deno.serve()` to listen for WebSocket upgrade requests.
 * When a client connects it immediately receives the current component
 * tree (if one has been set). Subsequent `sendCanvas()` and `broadcast()`
 * calls push messages to every connected client. Disconnected clients are
 * cleaned up automatically.
 *
 * When a `chatSession` is provided via options, the host also handles
 * incoming chat messages from browser clients and serves the Tidepool
 * HTML chat + canvas interface on HTTP requests.
 */
export function createA2UIHost(options?: A2UIHostOptions): A2UIHost {
  const chatSession = options?.chatSession;

  const pending = new Map<
    string,
    { chatId: string; endpoint?: object; finish: (loaded: boolean) => void }
  >();
  const state: A2UIHostState = {
    canvasStls: options?.canvasStls,
    clients: new Set<WebSocket>(),
    server: null,
    currentTree: null,
    resolvedPort: 0,
    cachedHtml: null,
    sessionKey: options?.sessionKey ?? null,
    onAuthenticatedConnect: options?.onAuthenticatedConnect,
    lastMcpConnected: -1,
    lastMcpConfigured: 0,
    socketCleanupCallbacks: [],
    canvasRenders: [],
    acknowledgeCanvas(socket, id, chatId) {
      const receipt = pending.get(id);
      if (
        receipt?.chatId === chatId &&
        (!receipt.endpoint || receipt.endpoint === socket)
      ) {
        receipt.finish(true);
      }
    },
  };

  let workspace = loadCanvasWorkspace(null);
  let writes = Promise.resolve();
  let canvasOwner = chatSession?.ownerContextId?.();
  function projectWorkspace() {
    state.canvasRenders = workspace.active.map((item) => ({
      ...item,
      id: item.message.id,
      label: item.message.label,
    }));
    const last = workspace.active.findLast((item) =>
      item.message.type === "canvas_render_component"
    )?.message;
    state.currentTree = last?.type === "canvas_render_component"
      ? last.tree
      : null;
  }
  function saveWorkspace() {
    projectWorkspace();
    if (!options?.storage || !canvasOwner) return Promise.resolve();
    const key = "tidepool:owner-canvas:" + canvasOwner;
    const snapshot = JSON.stringify(workspace);
    writes = writes.catch(() => {}).then(() =>
      options.storage!.set(key, snapshot)
    );
    return writes;
  }
  function syncCanvasOwner() {
    const id = chatSession?.ownerContextId?.();
    if (id === canvasOwner) return;
    canvasOwner = id;
    workspace = loadCanvasWorkspace(null);
    projectWorkspace();
    broadcastJsonToClients(
      state.clients,
      JSON.stringify({ type: "canvas_clear" }),
    );
  }
  async function manageCanvasOutput(input: Record<string, unknown>, worker?: Parameters<NonNullable<A2UIHost["manageCanvasOutput"]>>[1]) {
    syncCanvasOwner();
    if (worker && worker.sessionId !== canvasOwner) return "Worker chat unavailable.";
    const { result, event } = changeCanvasOutput(
      workspace,
      input,
      worker?.taint ?? chatSession?.sessionTaint ?? "PUBLIC",
    );
    if (event) {
      const saved = saveWorkspace();
      broadcastJsonToClients(state.clients, JSON.stringify(event));
      await saved;
    }
    return result;
  }
  state.removeCanvasOutput = (id) =>
    manageCanvasOutput({ action: "delete", id });
  state.readChatResults = async (selected) => {
    if (!chatSession?.ownerContextId || !authenticatedChatEndpoint()) return;
    syncCanvasOwner();
    const id = canvasOwner;
    const entries = await chatSession.loadChatHistory();
    if (chatSession.ownerContextId() !== id || !authenticatedChatEndpoint()) {
      return;
    }
    return chatResults(
      state.canvasRenders.filter((render) =>
        canFlowTo(render.taint ?? "PUBLIC", chatSession.sessionTaint)
      ).map((render) => render.message),
      entries.filter((entry) =>
        canFlowTo(entry.taint ?? "PUBLIC", chatSession.sessionTaint)
      ),
      selected,
    );
  };
  return {
    registerProjectHandler(handler) {
      state.projectHandler = handler;
    },
    manageCanvasOutput,
    ownerCanvasSnapshot(session) {
      syncCanvasOwner();
      return session === canvasOwner ? JSON.stringify(workspace) : null;
    },
    getCanvasTree: () => state.currentTree,
    get port() {
      return state.resolvedPort;
    },
    async start(port: number): Promise<void> {
      if (options?.storage && canvasOwner) {
        workspace = loadCanvasWorkspace(
          await options.storage.get("tidepool:owner-canvas:" + canvasOwner),
        );
        projectWorkspace();
      }
      state.cachedHtml = buildTidepoolHtml();
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(state.cachedHtml),
      );
      state.uiRevision = new Uint8Array(digest).toHex();
      const ready = Promise.withResolvers<void>();

      state.server = Deno.serve(
        {
          port,
          hostname: "127.0.0.1",
          onListen(addr) {
            state.resolvedPort = addr.port;
            ready.resolve();
          },
        },
        (request) => routeHostRequest(request, state, chatSession),
      );

      await ready.promise;
    },

    async stop(): Promise<void> {
      await writes;
      closeAllClientSockets(state.clients);

      if (state.server) {
        await state.server.shutdown();
        state.server = null;
      }
      state.resolvedPort = 0;
      state.currentTree = null;
      state.cachedHtml = null;
      state.canvasRenders = [];
    },

    waitForCanvasDisplay(id, chatId) {
      const endpoint = authenticatedChatEndpoint();
      if (
        !state.sessionKey || !state.clients.size ||
        (endpoint && !state.clients.has(endpoint as WebSocket))
      ) return Promise.resolve(false);
      return new Promise<boolean>((resolve) => {
        const finish = (loaded: boolean) => {
          clearTimeout(timer);
          pending.delete(id);
          resolve(loaded);
        };
        const timer = setTimeout(() => finish(false), 2000);
        pending.set(id, { chatId, endpoint, finish });
      });
    },

    sendCanvas(message: CanvasMessage): void {
      syncCanvasOwner();
      applyCanvasMessage(workspace, message, chatSession?.sessionTaint);
      void saveWorkspace().catch((error) =>
        console.error("Saving owner Canvas failed", error)
      );
      broadcastJsonToClients(state.clients, JSON.stringify(message));
    },

    broadcast(tree: ComponentTree): void {
      syncCanvasOwner();
      const msg: CanvasRenderComponentMessage = {
        type: "canvas_render_component",
        id: crypto.randomUUID(),
        label: "Component Tree",
        tree,
      };
      applyCanvasMessage(workspace, msg, chatSession?.sessionTaint);
      void saveWorkspace().catch((error) =>
        console.error("Saving owner Canvas failed", error)
      );
      broadcastJsonToClients(state.clients, JSON.stringify(msg));
    },

    broadcastMcpStatus(connected: number, configured: number): void {
      state.lastMcpConnected = connected;
      state.lastMcpConfigured = configured;
      broadcastJsonToClients(
        state.clients,
        JSON.stringify({ type: "mcp_status", connected, configured }),
      );
    },

    broadcastNotification(message: string): number {
      return broadcastJsonToClients(
        state.clients,
        JSON.stringify({ type: "notification", message }),
      );
    },

    broadcastChatEvent(
      event: import("../../../core/types/chat_event.ts").ChatEvent,
    ): void {
      syncCanvasOwner();
      broadcastJsonToClients(state.clients, JSON.stringify(event));
    },

    broadcastEvent(event: Record<string, unknown>): void {
      broadcastJsonToClients(state.clients, JSON.stringify(event));
    },

    registerTopicHandler(topic: string, handler: TopicHandler): void {
      if (!state.topicHandlers) {
        state.topicHandlers = {};
      }
      state.topicHandlers[topic] = handler;
    },

    registerSocketCleanup(callback: (socket: WebSocket) => void): void {
      state.socketCleanupCallbacks.push(callback);
    },

    get connections(): number {
      return state.clients.size;
    },
  };
}
