/**
 * Checks whether the model selected for chat is available.
 *
 * @module
 */

import {
  MAX_INVENTORY_PAGE_BYTES,
  readInventoryJson,
} from "../../../agent/providers/inventory_json.ts";
import { gatewayPresets } from "../../../agent/providers/gateway_presets.ts";
import { providerOAuthAccess } from "../../../agent/providers/gateway_oauth.ts";
import { resolveSecretRef } from "../../../core/secrets/resolver.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import {
  hasOAuthAudience,
  type ProviderConnectionConfig,
} from "../../../core/model_connection_config.ts";
import type { LlmProvider } from "../../../core/types/llm.ts";

export type ChatModelAvailability =
  | "ready"
  | "authenticated"
  | "unauthorized"
  | "reachable"
  | "offline"
  | "missing"
  | "failed"
  | "unknown";

/** Check the selected route with connection checks and recorded call outcomes. */
export async function checkChatModelAvailability(
  target: LlmProvider,
  connection: ProviderConnectionConfig | undefined,
  last?: { outcome: unknown; at: unknown },
  secrets?: SecretStore,
): Promise<ChatModelAvailability> {
  const { name: provider, model = "" } = target;
  const recent = typeof last?.at === "number" &&
      Date.now() - last.at <= 5 * 60_000
    ? last.outcome === "success"
      ? "ready"
      : last.outcome === "failed"
      ? "failed"
      : "unknown"
    : "unknown";
  if (target.checkConnection) {
    const health = await target.checkConnection();
    return health === "authenticated" && recent !== "unknown" ? recent : health;
  }
  const preset = gatewayPresets.get(connection?.catalogProvider ?? provider);
  if (!preset?.local) return recent;
  if (!connection) return "unknown";
  const entry = Object.hasOwn(connection.models ?? {}, model)
    ? connection.models?.[model]
    : undefined;
  const configuredBase = connection.settings?.baseURL ?? connection.endpoint ??
    preset.baseURL;
  const base = entry?.settings?.baseURL ?? configuredBase;
  const endpoint = typeof base === "string" ? URL.parse(base) : null;
  if (
    !endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash
  ) return "unknown";
  const configuredOrigin = typeof configuredBase === "string"
    ? URL.parse(configuredBase)?.origin
    : undefined;
  const sharedKey = endpoint.origin === configuredOrigin
    ? connection.settings?.apiKey ?? connection.apiKey ??
      connection.env?.map((name) => Deno.env.get(name)).find(Boolean)
    : undefined;
  const credential = entry?.settings?.apiKey ?? sharedKey;
  const path = endpoint.pathname.replace(/\/$/, "");
  const prefix =
    connection.endpoint === base && ["ollama", "lmstudio"].includes(provider) &&
      !path.endsWith("/v1")
      ? path + "/v1"
      : path || "/v1";
  endpoint.pathname = prefix + "/models";
  try {
    let key: string | undefined;
    if (connection.oauth) {
      if (
        !secrets || !hasOAuthAudience(endpoint.href, connection.oauth.audience)
      ) return "unauthorized";
      const client = await resolveSecretRef(
        connection.oauth.clientSecret,
        secrets,
      );
      if (
        !client.ok ||
        (client.value !== undefined && typeof client.value !== "string")
      ) return "unauthorized";
      key = await providerOAuthAccess(provider, {
        ...connection.oauth,
        clientSecret: client.value,
      }, secrets);
    } else if (typeof credential === "string") {
      if (credential.startsWith("secret:")) {
        const secret = secrets && await resolveSecretRef(credential, secrets);
        if (!secret?.ok || typeof secret.value !== "string") {
          return "unauthorized";
        }
        key = secret.value;
      } else key = credential;
    }
    const result = await fetch(endpoint, {
      headers: typeof key === "string" && key
        ? { authorization: "Bearer " + key }
        : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!result.ok) {
      await result.body?.cancel();
      return result.status === 401 || result.status === 403
        ? "unauthorized"
        : "offline";
    }
    const payload = await readInventoryJson(result, MAX_INVENTORY_PAGE_BYTES);
    if (!Array.isArray(payload?.data)) return "unknown";
    if (
      !payload.data.some((item: { id?: unknown } | null) =>
        item?.id === (entry?.modelID ?? model)
      )
    ) return "missing";
    return last?.outcome === "success" ? "ready" : "reachable";
  } catch {
    return "offline";
  }
}
