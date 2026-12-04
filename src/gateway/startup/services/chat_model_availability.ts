import { gatewayPresets } from "../../../agent/providers/gateway_presets.ts";
import type { ProviderConnectionConfig } from "../../../core/model_connection_config.ts";
import type { LlmProvider } from "../../../core/types/llm.ts";

const localRuntimes = new Set([
  "lmstudio",
  "ollama",
  "llama.cpp",
  "vllm",
  "qvac",
]);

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
  if (!localRuntimes.has(provider)) return recent;
  if (!connection) return "unknown";
  const entry = Object.hasOwn(connection.models ?? {}, model)
    ? connection.models?.[model]
    : undefined;
  const base = entry?.settings?.baseURL ?? connection.settings?.baseURL ??
    connection.endpoint ??
    gatewayPresets.get(provider)?.baseURL;
  const endpoint = typeof base === "string" ? URL.parse(base) : null;
  if (
    !endpoint || !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.username || endpoint.password || endpoint.search || endpoint.hash
  ) return "unknown";
  const prefix = endpoint.pathname.replace(/\/$/, "") || "/v1";
  endpoint.pathname = prefix + "/models";
  try {
    const result = await fetch(endpoint, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });
    if (!result.ok) {
      await result.body?.cancel();
      return result.status === 401 || result.status === 403
        ? "unknown"
        : "offline";
    }
    const payload = await result.json();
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
