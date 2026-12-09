/**
 * Registry for the gateway-owned tool egress proxy URL.
 *
 * While Tor egress mode is active the gateway runs a shared egress proxy
 * (policy-checked, pinned, Tor-backed) and publishes its SOCKS URL here.
 * Tool subprocesses — run_command shells and isolated terminals — export
 * it as HTTP_PROXY/HTTPS_PROXY/ALL_PROXY so every tool-initiated request
 * tunnels through Tor instead of leaving the host directly.
 *
 * @module
 */

let url: string | undefined;
let isolationRequired = false;

/** Publish (or clear, with undefined) the tool egress proxy URL. */
export function setToolEgressProxyUrl(
  next: string | undefined,
  required = false,
): void {
  url = next;
  isolationRequired = required;
}

/** The published tool egress proxy URL, if any. */
export function getToolEgressProxyUrl(): string | undefined {
  if (isolationRequired && !url) {
    throw new Error("Protected tool egress is unavailable.");
  }
  return url;
}

/** Whether tool execution must prove network isolation before launch. */
export function toolIsolationRequired(): boolean {
  return isolationRequired;
}
