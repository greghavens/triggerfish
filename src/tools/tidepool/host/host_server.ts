/**
 * A2UI WebSocket upgrade and HTTP request routing.
 *
 * Handles inbound HTTP requests to the Tidepool server: upgrades
 * WebSocket connections (wiring open/message/close/error listeners),
 * and serves cached HTML for plain HTTP requests.
 *
 * @module
 */

import { MAX_CHAT_FRAME_BYTES } from "../../../core/image/content.ts";
import { withChatSocket } from "../../../core/owner_socket.ts";
import type { ChatSession } from "../../../gateway/chat.ts";
import { createSentinelSocketMode } from "../../../gateway/sentinel_socket_mode.ts";
import { createSideQuestionSocket } from "../../../gateway/side_question.ts";
import { createOwnerQuestionSocket } from "../../../gateway/owner_question.ts";
import type { A2UIHostState } from "./host_types.ts";
import { sendInitialClientState } from "./host_broadcast.ts";
import {
  type AbortControllerRef,
  type ChatDispatchContext,
  dispatchClientChatMessage,
} from "./host_chat.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { timingSafeEqual } from "../../../core/security/mod.ts";
import { CANVAS_STL_PATH } from "../canvas_protocol.ts";
import { TIDEPOOL_PROJECTS_PATH } from "../project_protocol.ts";

const log = createLogger("tidepool-server");

/** Upgrade a WebSocket request: wire lifecycle listeners and return the upgrade response. */
export function upgradeWebSocketClient(
  request: Request,
  state: A2UIHostState,
  chatSession: ChatSession | undefined,
): Response {
  const { socket, response } = Deno.upgradeWebSocket(request);
  const ref: AbortControllerRef = { current: null };

  socket.addEventListener("open", () => {
    state.clients.add(socket);
    sendInitialClientState(socket, state, chatSession).catch(
      (err: unknown) => {
        log.warn("Tidepool initial state send failed", {
          operation: "upgradeWebSocketClient",
          err,
        });
      },
    ).then(() => {
      if (state.sessionKey && socket.readyState === WebSocket.OPEN) {
        return state.onAuthenticatedConnect?.();
      }
    }).catch((err: unknown) => {
      log.warn("Tidepool reconnect callback failed", { err });
    });
  });

  const sentinelMode = wireMessageListener(socket, chatSession, ref, state);
  wireCleanupListeners(socket, state, ref, sentinelMode);

  return response;
}

/**
 * Attach a message listener that routes by topic.
 *
 * Messages without a `topic` field (or with topic "chat") are dispatched
 * to the existing chat handler for backward compatibility. Messages with
 * other topics are forwarded to the topic handler registry on state.
 */
function wireMessageListener(
  socket: WebSocket,
  chatSession: ChatSession | undefined,
  ref: AbortControllerRef,
  state: A2UIHostState,
): ChatDispatchContext["sentinelMode"] {
  const upgradeKey = state.sessionKey;
  const socketCurrent = () =>
    socket.readyState === WebSocket.OPEN && state.sessionKey === upgradeKey;
  const sentinelMode = chatSession
    ? createSentinelSocketMode(
      state.sessionKey ? chatSession.sentinelSnapshotPath : undefined,
      {
        get createAgent() {
          return chatSession.createSentinelAgent;
        },
        resolveCase: chatSession.resolveSentinelChatCase,
        clearContext: chatSession.clearForSentinelMode,
        get webContainmentConfigured() {
          return chatSession.sentinelWebContainmentConfigured;
        },
        readOutputLanguage: chatSession.readSentinelOutputLanguage,
      },
    )
    : undefined;
  ref.questions = state.sessionKey ? createOwnerQuestionSocket() : undefined;
  const chatContext: ChatDispatchContext | undefined = chatSession
    ? {
      readChatResults:state.readChatResults,
      questions: ref.questions,
      socket,
      chatSession,
      ref,
      sentinelMode,
    }
    : undefined;
  ref.side = createSideQuestionSocket(
    state.sessionKey ? chatSession?.sideQuestions : undefined,
    () => sentinelMode?.sideQuestionSubject(),
  );
  socket.addEventListener("message", (event: MessageEvent) => {
    try {
      const text = typeof event.data === "string"
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer);
      if (text.length > MAX_CHAT_FRAME_BYTES) return;
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const topic = parsed.topic ?? "chat";
      if (typeof topic !== "string") return;

      if (topic === "canvas" && parsed.action === "delete_output") {
        if (upgradeKey && socketCurrent() && parsed.chatId === "owner" && typeof parsed.outputId === "string") {
          void state.removeCanvasOutput?.(parsed.outputId).catch(() => {
            if (socketCurrent()) socket.send(JSON.stringify({type:"error",message:"The Canvas output could not be deleted."}));
          });
        }
        return;
      }
      if (topic === "canvas" && parsed.action === "loaded") {
        if (
          upgradeKey && socketCurrent() && typeof parsed.id === "string" &&
          typeof parsed.chatId === "string"
        ) {
          state.acknowledgeCanvas?.(socket, parsed.id, parsed.chatId);
        }
        return;
      }

      if (topic === "chat" || !parsed.topic) {
        // Legacy chat protocol — dispatch directly
        if (chatContext) {
          withChatSocket(
            chatContext.chatSession,
            Boolean(upgradeKey),
            socketCurrent,
            () => dispatchClientChatMessage(event.data, chatContext),
            socket,
            true,
          );
        }
        return;
      }

      if (
        (topic === "sentinel" || topic === "workflows" ||
          topic === "management" || topic === "settings" || topic === "models" || topic === "chats") &&
        (!upgradeKey || !socketCurrent())
      ) {
        socket.send(JSON.stringify({
          topic,
          type: "error",
          requestId: typeof parsed.requestId === "number"
            ? parsed.requestId
            : undefined,
          message: topic === "sentinel"
            ? "Sentinel requires authenticated operator access."
            : topic === "workflows"
            ? "Workflows require authenticated operator access."
            : topic === "chats"
            ? "Chats require authenticated owner access."
            : "Management requires authenticated operator access.",
        }));
        return;
      }

      // Topic-routed message — dispatch to registered handler.
      const handlers = state.topicHandlers;
      const handler = handlers && Object.hasOwn(handlers, topic)
        ? handlers[topic]
        : undefined;
      if (handler) {
        withChatSocket(
          chatSession ?? socket,
          Boolean(upgradeKey),
          socketCurrent,
          () => handler(parsed, socket),
          socket,
        );
      }
    } catch (err) {
      log.debug("Tidepool WS message dispatch failed", { err });
    }
  });
  return chatContext?.sentinelMode;
}

/** Attach close and error listeners that remove the socket and abort in-flight turns. */
function wireCleanupListeners(
  socket: WebSocket,
  state: A2UIHostState,
  ref: AbortControllerRef,
  sentinelMode: ChatDispatchContext["sentinelMode"],
): void {
  const cleanup = (): void => {
    state.clients.delete(socket);
    ref.current?.abort("client_disconnected");
    ref.side?.reset();
    ref.questions?.close();
    sentinelMode?.reset();
    for (const cb of state.socketCleanupCallbacks) {
      cb(socket);
    }
  };

  socket.addEventListener("close", cleanup);
  socket.addEventListener("error", cleanup);
}

/**
 * Validate the session key from Bearer token or query parameter.
 *
 * Accepts auth via:
 * 1. `Authorization: Bearer <key>` header (preferred — used by Tauri, API clients)
 * 2. `?key=` query parameter (browser initial page load only — browsers cannot set headers on navigation)
 *
 * Returns 401 Response on failure, null on success.
 */
function rejectUnauthorized(
  request: Request,
  state: A2UIHostState,
): Response | null {
  if (!state.sessionKey) return null;
  const provided = extractSessionKey(request);
  if (provided !== null && timingSafeEqual(provided, state.sessionKey)) {
    return null;
  }
  log.warn("Tidepool request rejected: invalid session key", {
    operation: "rejectUnauthorized",
    credentialProvided: provided !== null,
    isWebSocket: request.headers.get("upgrade") === "websocket",
    path: new URL(request.url).pathname,
  });
  return new Response("Unauthorized", { status: 401 });
}

/** Extract session key from Bearer header or query parameter. */
function extractSessionKey(request: Request): string | null {
  const authHeader = request.headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    return authHeader.slice(7);
  }
  const url = new URL(request.url);
  return url.searchParams.get("key");
}

/** Route an inbound HTTP request to WebSocket upgrade or static HTML response. */
export function routeHostRequest(
  request: Request,
  state: A2UIHostState,
  chatSession: ChatSession | undefined,
): Response | Promise<Response> {
  if (request.headers.get("upgrade") === "websocket") {
    const rejection = rejectUnauthorized(request, state);
    if (rejection) {
      // Cannot return a plain HTTP response for a WS upgrade — browsers hang.
      // Accept the upgrade then immediately close with 4401 (custom auth error).
      const { socket, response } = Deno.upgradeWebSocket(request);
      socket.addEventListener("open", () => {
        socket.close(4401, "Unauthorized");
      });
      return response;
    }
    const revision = new URL(request.url).searchParams.get("ui");
    if (revision && state.uiRevision && revision !== state.uiRevision) {
      const { socket, response } = Deno.upgradeWebSocket(request);
      socket.addEventListener(
        "open",
        () => socket.close(4410, "Tidepool UI updated"),
      );
      return response;
    }
    return upgradeWebSocketClient(request, state, chatSession);
  }

  const rejection = rejectUnauthorized(request, state);
  if (rejection) return rejection;
  const pathname = new URL(request.url).pathname;
  if (pathname === TIDEPOOL_PROJECTS_PATH || pathname.startsWith(TIDEPOOL_PROJECTS_PATH + "/")) {
    return state.sessionKey && state.projectHandler
      ? state.projectHandler(request)
      : new Response(null, { status: 404 });
  }
  if (pathname.startsWith(CANVAS_STL_PATH)) {
    return request.method === "GET" && state.sessionKey && state.canvasStls
      ? state.canvasStls.serve(pathname.slice(CANVAS_STL_PATH.length))
      : new Response(null, { status: 404 });
  }
  if (request.method === "GET" && pathname === "/health") {
    return new Response(null, { status: 204 });
  }
  if (state.cachedHtml) {
    // Inject the session key so the Svelte app can forward it on the
    // WebSocket connection without relying on location.search.
    let html = state.cachedHtml;
    if (state.uiRevision) {
      html = html.replace(
        /<head>/i,
        `<head><meta name="tidepool-ui" content="${state.uiRevision}">`,
      );
    }
    if (state.sessionKey) {
      const keyMeta = `<meta name="tidepool-key" content=${
        JSON.stringify(state.sessionKey)
      }>`;
      html = html.replace(/<head>/i, `<head>${keyMeta}`);
    }
    return new Response(html, {
      status: 200,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
      },
    });
  }
  return new Response("Tide Pool A2UI Host", { status: 200 });
}

/** Close all client sockets and clear the set. */
export function closeAllClientSockets(clients: Set<WebSocket>): void {
  for (const ws of clients) {
    try {
      ws.close();
    } catch (err) {
      log.debug("Tidepool client socket close failed", { err });
    }
  }
  clients.clear();
}
