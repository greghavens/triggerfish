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
