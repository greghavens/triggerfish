/**
 * Lists available models using the provider's inventory endpoint.
 *
 * @module
 */

import {
  modelInventoryURL,
  validModelId,
} from "../../core/model_connection_config.ts";
import { gatewayPresets } from "./gateway_presets.ts";

import {
  MAX_INVENTORY_MODELS,
  MAX_INVENTORY_PAGE_BYTES,
  readInventoryJson,
} from "./inventory_json.ts";

type InventoryFormat = "openai" | "anthropic" | "google" | "merge" | "chatgpt";

interface InventoryPreset {
  readonly baseURL?: string;
  readonly format: InventoryFormat;
  readonly env?: readonly string[];
}

const nativeInventories = new Map<string, InventoryPreset>([
  ["openai", {
    format: "openai",
    baseURL: "https://api.openai.com/v1",
    env: ["OPENAI_API_KEY"],
  }],
  ["anthropic", {
    format: "anthropic",
    baseURL: "https://api.anthropic.com/v1",
    env: ["ANTHROPIC_API_KEY"],
  }],
  ["google", {
    format: "google",
    baseURL: "https://generativelanguage.googleapis.com/v1beta",
    env: ["GOOGLE_GENERATIVE_AI_API_KEY"],
  }],
  ["vercel-ai-gateway", {
    format: "openai",
    baseURL: "https://ai-gateway.vercel.sh/v1",
    env: ["AI_GATEWAY_API_KEY"],
  }],
  ["merge-gateway", {
    format: "merge",
    baseURL: "https://api-gateway.merge.dev/v1",
    env: gatewayPresets.get("merge-gateway")?.env,
  }],
]);

export function gatewayInventoryPreset(
  name: string,
  transport?: string,
): InventoryPreset | undefined {
  const preset = gatewayPresets.get(name);
  if (preset?.account || name === "triggerfish") return;
  const kind = (transport ?? preset?.package ?? name).replace(/^@ai-sdk\//, "");
  if (name === "merge-gateway" && kind === "openai-compatible") {
    return nativeInventories.get(name);
  }
  if (kind === "openai-compatible" || name === "custom") {
    return { format: "openai", baseURL: preset?.baseURL, env: preset?.env };
  }
  return nativeInventories.get(kind.split("/")[0]);
}

export function gatewayInventoryURL(
  source: InventoryPreset,
  baseURL?: unknown,
): URL | undefined {
  const url = modelInventoryURL(baseURL ?? source.baseURL);
  if (!url || url.search) return;
  url.pathname = (url.pathname.replace(/\/$/, "") || "/v1") + "/models";
  if (source.format === "anthropic") url.searchParams.set("limit", "1000");
  if (source.format === "google") url.searchParams.set("pageSize", "1000");
  return url;
}

export async function listGatewayModels(
  url: URL,
  key: string | undefined,
  signal: AbortSignal,
  format: InventoryFormat = "openai",
): Promise<{ id: string; label: string }[]> {
  const headers = new Headers();
  if (format === "anthropic") headers.set("anthropic-version", "2023-06-01");
  if (key) {
    if (format === "google") headers.set("x-goog-api-key", key);
    else if (format === "anthropic") headers.set("x-api-key", key);
    else headers.set("authorization", `Bearer ${key}`);
  }
  const models = new Map<string, { id: string; label: string }>();
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  const pageURL = new URL(url);
  const cursors = new Set<string>();
  for (let page = 0; page < 16; page++) {
    const response = await fetch(pageURL, {
      headers,
      redirect: "error",
      signal: deadline,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("Model discovery failed.");
    }
    const payload = await readInventoryJson(response, MAX_INVENTORY_PAGE_BYTES);
    const entries = payload?.data ?? payload?.models;
    if (!Array.isArray(entries)) throw new Error("Invalid model inventory.");
    for (const entry of entries) {
      if (!entry || typeof entry !== "object") continue;
      let id = entry.id;
      if (format === "chatgpt") {
        if (entry.visibility !== "list") continue;
        id = entry.slug;
      } else if (format === "google") {
        if (
          !Array.isArray(entry.supportedGenerationMethods) ||
          !entry.supportedGenerationMethods.includes("generateContent")
        ) {
          continue;
        }
        id = typeof entry.name === "string"
          ? entry.name.replace(/^models\//, "")
          : undefined;
      } else if (format === "merge") {
        id ??= entry.model;
      }
      const modalities = entry.output_modalities ??
        entry.architecture?.output_modalities;
      if (Array.isArray(modalities) && !modalities.includes("text")) continue;
      if (!validModelId(id)) continue;
      const label = entry.display_name ?? entry.displayName ?? entry.name;
      models.set(id, { id, label: validModelId(label) ? label : id });
      if (models.size === MAX_INVENTORY_MODELS) return [...models.values()];
    }
    const cursor = format === "anthropic" && payload.has_more
      ? payload.last_id
      : format === "google"
      ? payload.nextPageToken
      : undefined;
    if (!cursor && !(format === "anthropic" && payload.has_more)) {
      return [...models.values()];
    }
    if (
      typeof cursor !== "string" || !cursor || cursor.length > 4096 ||
      cursors.has(cursor)
    ) {
      throw new Error("Invalid model inventory cursor.");
    }
    cursors.add(cursor);
    pageURL.searchParams.set(
      format === "anthropic" ? "after_id" : "pageToken",
      cursor,
    );
  }
  throw new Error("Model inventory exceeds the page limit.");
}
