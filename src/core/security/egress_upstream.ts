/**
 * Registry for the active egress upstream.
 *
 * The gateway installs a SOCKSv5 upstream dialer (e.g. a managed Tor
 * process) here once; every egress proxy — pinned fetch, browser
 * automation, plugin workers — inherits it without per-tool wiring.
 * When no upstream is installed, the egress proxy connects directly.
 *
 * @module
 */

/** Open a tunnel to a policy-approved literal address via an upstream proxy. */
export type EgressUpstreamDialer = (
  hostname: string,
  port: number,
  signal?: AbortSignal,
) => Promise<Deno.TcpConn>;

let upstream: EgressUpstreamDialer | null = null;
let resolveUpstream: ((hostname: string) => Promise<string>) | undefined;

/** Install the upstream dialer used by all egress proxies. Pass null to clear. */
export function setEgressUpstream(
  dialer: EgressUpstreamDialer | null,
  resolve?: (hostname: string) => Promise<string>,
): void {
  upstream = dialer;
  resolveUpstream = dialer ? resolve : undefined;
}

/** The currently installed upstream dialer, if any. */
export function getEgressUpstream(): EgressUpstreamDialer | null {
  return upstream;
}
/** A protected-mode resolver returns an address for policy validation before dialing. */
export function getEgressResolver() {
  return resolveUpstream;
}
