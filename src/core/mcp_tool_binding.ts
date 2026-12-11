/**
 * Stable identities for connector methods and operator-staged JSON arguments.
 * @module
 */

import { createHash } from "node:crypto";

export function encodeMcpToolName(serverId: string, toolName: string): string {
  return `mcp_${serverId}_${toolName}`;
}

export function fingerprintToolJson(value: unknown): string {
  const json = JSON.stringify(value, (_key, item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return item;
    return Object.fromEntries(
      Object.keys(item).sort().map((key) => [key, item[key]]),
    );
  });
  return createHash("sha256").update(json).digest("hex");
}

/**
 * Identity of an operator documentation binding: the exact connector, HTTPS
 * endpoint, credential reference, classification and reviewed tool contract.
 * Any change yields a different digest and invalidates the binding.
 */
export function documentationBindingDigest(identity: {
  readonly id: string;
  readonly endpoint: string;
  readonly credential: string;
  readonly classification: string;
  readonly binding: unknown;
}): string {
  return fingerprintToolJson({ kind: "documentation_lookup", ...identity });
}
