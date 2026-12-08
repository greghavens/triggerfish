/**
 * HTTP client for web tools that tunnels through the gateway tool egress
 * proxy while Tor egress mode is active. Returns undefined when no proxy
 * is published, in which case callers use the default fetch path.
 *
 * @module
 */

import { getToolEgressProxyUrl } from "../../core/security/tool_egress_proxy.ts";

/** Create an HTTP client bound to the tool egress proxy, if any. */
export function createToolEgressClient(): Deno.HttpClient | undefined {
  const url = getToolEgressProxyUrl();
  return url ? Deno.createHttpClient({ proxy: { url } }) : undefined;
}