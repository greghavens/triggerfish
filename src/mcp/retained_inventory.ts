/**
 * Identify the reviewed authenticated transport for retained inventory.
 * @module
 */

import { isDeepStrictEqual } from "node:util";

export const retainedInventoryConnectorId = "scopesentry";

export const retainedInventoryOperations = [
  "list_assets",
  "list_projects_data",
  "list_tasks",
] as const;

/** Optional reads on the operator's existing ScopeSentry installation. */
export const optionalInventoryReads = [
  "list_projects",
  "get_project",
  "get_task",
  "count_assets",
  "get_asset_detail",
  "list_scan_templates",
  "get_scan_template",
  "list_plugin_modules",
  "list_plugins",
  "list_nodes",
] as const;

/** Copy the reviewed names so discovery and the transport enforce the same selection. */
export function parseOptionalInventoryReads(
  value: unknown,
): readonly string[] | undefined {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) || value.length > optionalInventoryReads.length ||
    !value.every((name) =>
      optionalInventoryReads.some((read) => read === name)
    ) ||
    new Set(value).size !== value.length
  ) return;
  return Object.freeze([...value]);
}

/** Each value is the exact JSON argument object staged by the operator. */
export type InventoryWriteRequests = Readonly<
  Partial<
    Record<
      | "create_project"
      | "add_asset_tag"
      | "create_scan_template"
      | "create_scan_task",
      string
    >
  >
>;

export const inventoryWriteNames = [
  "create_project",
  "add_asset_tag",
  "create_scan_template",
  "create_scan_task",
] as const;

export function isInventoryWrite(
  name: unknown,
): name is keyof InventoryWriteRequests {
  return typeof name === "string" &&
    inventoryWriteNames.some((write) => write === name);
}

export function isInventoryWriteTool(name: string): boolean {
  return inventoryWriteNames.some((write) =>
    name === `mcp_scopesentry_${write}`
  );
}

export function parseInventoryWriteRequests(
  value: unknown,
): InventoryWriteRequests | undefined {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (entries.length > inventoryWriteNames.length) return;
  for (const [name, request] of entries) {
    if (
      !isInventoryWrite(name) || typeof request !== "string" ||
      request.length > 4096
    ) return;
    try {
      const args = JSON.parse(request);
      if (
        !args || typeof args !== "object" || Array.isArray(args) ||
        !Object.keys(args).length
      ) return;
    } catch {
      return;
    }
  }
  return Object.freeze(Object.fromEntries(entries));
}

/** Only the exact argument object from the operator's protected configuration is writable. */
export function matchesInventoryWrite(
  name: unknown,
  args: unknown,
  requests?: InventoryWriteRequests,
): boolean {
  if (!isInventoryWrite(name)) return false;
  const reviewed = requests?.[name];
  return !!reviewed && isDeepStrictEqual(JSON.parse(reviewed), args);
}

export function isRetainedInventoryOperation(
  name: unknown,
  additional: readonly string[] = [],
): boolean {
  return retainedInventoryOperations.some((operation) => operation === name) ||
    optionalInventoryReads.some((read) =>
      read === name && additional.includes(read)
    );
}

export function parseRetainedInventoryEndpoint(
  connectorId: string,
  url: unknown,
  keyReference: unknown,
  classification: unknown,
): { url: string; secretName: string } | undefined {
  if (
    connectorId !== retainedInventoryConnectorId ||
    (classification !== "INTERNAL" && classification !== "PUBLIC") ||
    typeof url !== "string" || url.length > 2048 ||
    typeof keyReference !== "string" ||
    !/^keychain:[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}$/.test(keyReference)
  ) return;
  try {
    const endpoint = new URL(url);
    if (
      endpoint.protocol !== "https:" || endpoint.username ||
      endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.href !== url
    ) return;
    return { url, secretName: keyReference.slice("keychain:".length) };
  } catch {
    return undefined;
  }
}
