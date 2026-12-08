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

/** Publish (or clear, with undefined) the tool egress proxy URL. */
export function setToolEgressProxyUrl(next: string | undefined): void {
  url = next;
}

/** The published tool egress proxy URL, if any. */
export function getToolEgressProxyUrl(): string | undefined {
  return url;
}