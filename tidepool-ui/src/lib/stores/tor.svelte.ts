/**
 * Tor egress store — status indicator for the network.egress surface.
 *
 * Subscribes to the gateway "network" topic and maps tor_status events
 * to the indicator states: disabled (hidden), bootstrapping (yellow),
 * connected (green), enabled-but-down (red).
 */

import type { StatusColor } from "../types.js";
import { onTopic, send } from "./websocket.svelte.js";

/** Whether Tor mode is enabled in the live configuration. */
let _enabled = $state(false);
/** Transport state machine state from the gateway. */
let _state = $state("disabled");
/** Bootstrap progress while connecting. */
let _bootstrapPercent = $state<number | undefined>(undefined);
/** Whether outbound is blocked while Tor is down. */
let _failClosed = $state(true);
/** Last error text while degraded or failed. */
let _error = $state<string | undefined>(undefined);

export function getTorEnabled(): boolean {
  return _enabled;
}

export function getTorState(): string {
  return _state;
}

export function getTorFailClosed(): boolean {
  return _failClosed;
}

export function getTorError(): string | undefined {
  return _error;
}

/** Indicator view: hidden when Tor mode is disabled. */
export function getTorIndicator(): {
  color: StatusColor;
  /** Stable state name announced to assistive technology. */
  label: string;
  /** Bootstrap progress shown next to the label, if connecting. */
  percent?: number;
  title: string;
} | null {
  if (!_enabled) return null;
  switch (_state) {
    case "connected":
      return {
        color: "green",
        label: "Tor connected",
        title: "All egress routes through Tor",
      };
    case "bootstrapping":
    case "starting":
      return {
        color: "yellow",
        label: "Tor connecting…",
        percent: _bootstrapPercent,
        title: "Waiting for the Tor circuit to bootstrap",
      };
    case "degraded":
    case "failed":
      return {
        color: "red",
        label: "Tor down",
        title: _failClosed && _error
          ? `${_error} — outbound is blocked until Tor recovers`
          : "Tor is down; outbound falls back to direct connections",
      };
    default:
      return {
        color: "gray",
        label: "Tor status unknown",
        title: "Waiting for gateway status",
      };
  }
}

/** Request the current Tor status (e.g. after connecting). */
export function requestTorStatus(): void {
  send({ topic: "network", action: "status" });
}

/** Ask the gateway to enable or disable Tor mode. */
export function setTorMode(enable: boolean): void {
  send({ topic: "network", action: enable ? "enable" : "disable" });
}

/** Request a fresh exit circuit. */
export function rotateTorCircuit(): void {
  send({ topic: "network", action: "newnym" });
}

function handleMessage(msg: Record<string, unknown>): void {
  if (msg.type !== "tor_status") return;
  _enabled = msg.enabled === true;
  _state = (msg.state as string) ?? "disabled";
  _bootstrapPercent =
    typeof msg.bootstrapPercent === "number" ? msg.bootstrapPercent : undefined;
  _failClosed = msg.failClosed !== false;
  _error = typeof msg.error === "string" ? msg.error : undefined;
}

onTopic("network", handleMessage);

/** Request status on connect so the indicator populates immediately. */
function handleShellMessage(msg: Record<string, unknown>): void {
  if (msg.type === "ws_connected") requestTorStatus();
}

onTopic("shell", handleShellMessage);