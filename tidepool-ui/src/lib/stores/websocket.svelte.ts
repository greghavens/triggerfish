/**
 * WebSocket connection store with exponential backoff reconnect.
 *
 * Single connection dispatches to topic-specific stores.
 */

import type { ConnectionState } from "../types.js";

type MessageHandler = (msg: Record<string, unknown>) => void;

const topicHandlers = new Map<string, Set<MessageHandler>>();

let ws: WebSocket | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelay = 1000;
const MAX_RECONNECT_DELAY = 30_000;

/** Reactive connection state. */
let _connectionState: ConnectionState = $state("disconnected");

/** Get the current connection state. */
export function getConnectionState(): ConnectionState {
  return _connectionState;
}

/** Register a handler for a topic. */
export function onTopic(topic: string, handler: MessageHandler): void {
  let handlers = topicHandlers.get(topic);
  if (!handlers) {
    handlers = new Set();
    topicHandlers.set(topic, handlers);
  }
  handlers.add(handler);
}

/** Unregister a handler for a topic. */
export function offTopic(topic: string, handler: MessageHandler): void {
  topicHandlers.get(topic)?.delete(handler);
}

/** Dispatch a message to the appropriate topic handlers. */
function dispatch(msg: Record<string, unknown>): void {
  const topic = (msg.topic as string) ?? "chat";
  const handlers = topicHandlers.get(topic);
  if (handlers) {
    for (const handler of handlers) {
      handler(msg);
    }
  }
}

/** Send a JSON message through the WebSocket. */
export function send(obj: Record<string, unknown>): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
  }
}

/** Get whether the WebSocket is currently connected. */
export function isConnected(): boolean {
  return ws?.readyState === WebSocket.OPEN;
}

export function tidepoolSessionKey(): string | null {
  return document.querySelector<HTMLMetaElement>('meta[name="tidepool-key"]')
      ?.content ??
    new URLSearchParams(location.search).get("key");
}

/** Connect the WebSocket. */
export function connect(): void {
  if (ws) return;

  _connectionState = "connecting";
  ws = new WebSocket(tidepoolSocketUrl());

  ws.onopen = () => {
    _connectionState = "connected";
    reconnectDelay = 1000;
    dispatch({ topic: "shell", type: "ws_connected" });
  };

  ws.onclose = (event) => {
    _connectionState = "disconnected";
    ws = null;
    dispatch({ topic: "shell", type: "ws_disconnected" });
    if (event.code === 4410) {
      location.reload();
      return;
    }
    // 4401 = auth rejected — do not retry with a stale key.
    if (event.code !== 4401) {
      scheduleReconnect();
    }
  };

  ws.onerror = () => {
    dispatch({ topic: "shell", type: "ws_error" });
  };

  ws.onmessage = (event) => {
    const data =
      typeof event.data === "string"
        ? event.data
        : new TextDecoder().decode(event.data as ArrayBuffer);
    try {
      const msg = JSON.parse(data) as Record<string, unknown>;
      dispatch(msg);
    } catch {
      // Ignore non-JSON messages
    }
  };
}

/** Use the same authenticated endpoint for each Tidepool socket. */
export function tidepoolSocketUrl(): URL {
  const protocol = location.protocol === "https:" ? "wss:" : "ws:";
  const key = tidepoolSessionKey();
  const url = new URL(`${protocol}//${location.host}/`);
  if (key) url.searchParams.set("key", key);
  const revision = document.querySelector<HTMLMetaElement>('meta[name="tidepool-ui"]')?.content;
  if (revision) url.searchParams.set("ui", revision);

  return url;
}

/** Schedule a reconnection with exponential backoff. */
function scheduleReconnect(): void {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    reconnectDelay = Math.min(reconnectDelay * 2, MAX_RECONNECT_DELAY);
    connect();
  }, reconnectDelay);
}

/** Disconnect the WebSocket. */
export function disconnect(): void {
  const wasConnected = ws !== null || _connectionState !== "disconnected";
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (ws) {
    ws.onclose = null;
    ws.onopen = null;
    ws.onmessage = null;
    ws.close();
    ws = null;
  }
  _connectionState = "disconnected";
  if (wasConnected) dispatch({ topic: "shell", type: "ws_disconnected" });
}
