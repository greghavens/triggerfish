/**
 * Session store — connection status, taint, provider info.
 */

import type { ClassificationLevel } from "../types.js";
import { SvelteMap } from "svelte/reactivity";
import { isConnected, onTopic, send } from "./websocket.svelte.js";

/** Current session taint level. */
let _taint: ClassificationLevel = $state("PUBLIC");

/** Current LLM provider name. */
let _provider: string = $state("");

/** Current LLM model name. */
let _model: string = $state("");

/** Whether taint escalation bumpers are enabled. */
let _bumpersEnabled: boolean = $state(true);

/** MCP servers connected / configured. */
let _mcpConnected: number = $state(0);
let _mcpConfigured: number = $state(0);

/** Get the current session taint level. */
export function getTaint(): ClassificationLevel {
  return _taint;
}

/** Get the current LLM provider name. */
export function getProvider(): string {
  return _provider;
}

/** Get the current LLM model name. */
export function getModel(): string {
  return _model;
}

/** Get the number of connected MCP servers. */
export function getMcpConnected(): number {
  return _mcpConnected;
}

/** Get the number of configured MCP servers. */
export function getMcpConfigured(): number {
  return _mcpConfigured;
}

/** Get whether taint escalation bumpers are enabled. */
export function getBumpersEnabled(): boolean {
  return _bumpersEnabled;
}

const availabilityCadence = 25_000;
const availabilityValues = new Set([
  "ready", "authenticated", "unauthorized", "reachable", "offline", "missing", "failed", "unknown",
]);
type RouteProbe = {
  readonly provider: string;
  readonly model: string;
  watchers: number;
  requestedAt: number;
  requestId?: string;
};
const availability = new SvelteMap<string, string>();
const modelRoutes = new Map<string, RouteProbe>();
let availabilityTimer: ReturnType<typeof setInterval> | undefined;

function routeKey(provider: string, model: string) {
  return JSON.stringify([provider, model]);
}

export function getModelAvailability(provider: string, model: string) {
  return availability.get(routeKey(provider, model)) ?? "checking";
}

function probeRouteParts(reference: string) {
  const separator = reference.lastIndexOf("#");
  return separator < 0 ? { model: reference } :
    { model: reference.slice(0, separator), variant: reference.slice(separator + 1) };
}

function probeRoute(route: RouteProbe) {
  const now = Date.now();
  if (!isConnected() || now - route.requestedAt < availabilityCadence) return;
  if (route.requestId) availability.set(routeKey(route.provider, route.model), "unknown");
  route.requestId = crypto.randomUUID();
  route.requestedAt = now;
  send({ topic: "models", action: "availability", requestId: route.requestId, provider: route.provider, ...probeRouteParts(route.model) });
}

function refreshModelAvailability() {
  for (const route of modelRoutes.values()) if (route.watchers) probeRoute(route);
}

export function watchModelAvailability(provider: string, model: string) {
  const key = routeKey(provider, model);
  let route = modelRoutes.get(key);
  if (!route) {
    route = { provider, model, watchers: 0, requestedAt: -Infinity };
    modelRoutes.set(key, route);
    if (modelRoutes.size > 64) {
      const unused = [...modelRoutes].find(([other, entry]) => other !== key && !entry.watchers);
      if (unused) {
        modelRoutes.delete(unused[0]);
        availability.delete(unused[0]);
      }
    }
  }
  route.watchers++;
  probeRoute(route);
  availabilityTimer ??= setInterval(refreshModelAvailability, availabilityCadence);
  return () => {
    route.watchers--;
    if (![...modelRoutes.values()].some(entry => entry.watchers)) {
      clearInterval(availabilityTimer);
      availabilityTimer = undefined;
    }
  };
}

onTopic("models", event => {
  if (!isConnected() || (event.type !== "availability" && event.type !== "error") ||
    typeof event.requestId !== "string") return;
  for (const [key, route] of modelRoutes) {
    if (route.requestId !== event.requestId) continue;
    route.requestId = undefined;
    const parts = probeRouteParts(route.model);
    availability.set(key, event.type === "availability" &&
        (event.provider === undefined || event.provider === route.provider) &&
        (event.model === undefined || event.model === parts.model) &&
        parts.variant === event.variant &&
        typeof event.availability === "string" && availabilityValues.has(event.availability)
      ? event.availability : "unknown");
    break;
  }
});

onTopic("shell", event => {
  if (event.type === "ws_disconnected") {
    _provider = "";
    _model = "";
    availability.clear();
    for (const [key, route] of modelRoutes) {
      if (!route.watchers) modelRoutes.delete(key);
      else {
        route.requestedAt = -Infinity;
        route.requestId = undefined;
      }
    }
  }
});

/** Handle session-related messages. */
function handleMessage(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case "connected":
      _provider = typeof msg.provider === "string" ? msg.provider : "";
      _model = typeof msg.model === "string" ? msg.model : "";
      if (msg.taint) _taint = msg.taint as ClassificationLevel;
      break;
    case "model_status":
      _provider = typeof msg.provider === "string" ? msg.provider : "";
      _model = typeof msg.model === "string" ? msg.model : "";
      break;
    case "taint_changed":
      _taint = msg.level as ClassificationLevel;
      break;
    case "mcp_status":
      _mcpConnected = msg.connected as number;
      _mcpConfigured = msg.configured as number;
      break;
    case "bumpers_status":
      _bumpersEnabled = msg.enabled as boolean;
      break;
  }
}

// Subscribe to chat topic for session-level events
onTopic("chat", handleMessage);
