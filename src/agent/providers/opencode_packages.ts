/**
 * Resolves model provider packages for OpenCode.
 *
 * @module
 */

import type { LanguageModel } from "@opencode/ai";
import type { TransportSettings } from "./gateway_packages.ts";

type Entrypoint = (id: string, settings: TransportSettings) => LanguageModel;

// Keep imports static so the compiled gateway includes each supported transport.
const packages = new Map<string, () => Promise<unknown>>([
  [
    "alibaba/chat",
    () => import("@opencode/ai/providers/alibaba/chat"),
  ],
  [
    "alibaba/messages",
    () => import("@opencode/ai/providers/alibaba/messages"),
  ],
  [
    "alibaba/responses",
    () => import("@opencode/ai/providers/alibaba/responses"),
  ],
  [
    "amazon-bedrock",
    () => import("@opencode/ai/providers/amazon-bedrock"),
  ],
  [
    "amazon-bedrock/mantle/chat",
    () => import("@opencode/ai/providers/amazon-bedrock/mantle/chat"),
  ],
  [
    "amazon-bedrock/mantle/messages",
    () => import("@opencode/ai/providers/amazon-bedrock/mantle/messages"),
  ],
  [
    "amazon-bedrock/mantle/responses",
    () =>
      import(
        "@opencode/ai/providers/amazon-bedrock/mantle/responses"
      ),
  ],
  ["anthropic", () => import("@opencode/ai/providers/anthropic")],
  [
    "anthropic-compatible",
    () => import("@opencode/ai/providers/anthropic-compatible"),
  ],
  ["azure/chat", () => import("@opencode/ai/providers/azure/chat")],
  [
    "azure/responses",
    () => import("@opencode/ai/providers/azure/responses"),
  ],
  ["baseten", () => import("@opencode/ai/providers/baseten")],
  ["cerebras", () => import("@opencode/ai/providers/cerebras")],
  [
    "cloudflare-ai-gateway",
    () => import("@opencode/ai/providers/cloudflare-ai-gateway"),
  ],
  [
    "cloudflare-workers-ai",
    () => import("@opencode/ai/providers/cloudflare-workers-ai"),
  ],
  ["cohere", () => import("@opencode/ai/providers/cohere")],
  ["cohere/chat", () => import("@opencode/ai/providers/cohere/chat")],
  ["deepinfra", () => import("@opencode/ai/providers/deepinfra")],
  ["deepseek", () => import("@opencode/ai/providers/deepseek")],
  [
    "digitalocean",
    () => import("@opencode/ai/providers/digitalocean"),
  ],
  ["fireworks", () => import("@opencode/ai/providers/fireworks")],
  ["google", () => import("@opencode/ai/providers/google")],
  [
    "google-vertex/chat",
    () => import("@opencode/ai/providers/google-vertex/chat"),
  ],
  [
    "google-vertex/gemini",
    () => import("@opencode/ai/providers/google-vertex/gemini"),
  ],
  [
    "google-vertex/interactions",
    () => import("@opencode/ai/providers/google-vertex/interactions"),
  ],
  [
    "google-vertex/messages",
    () => import("@opencode/ai/providers/google-vertex/messages"),
  ],
  [
    "google-vertex/mistral",
    () => import("@opencode/ai/providers/google-vertex/mistral"),
  ],
  [
    "google-vertex/responses",
    () => import("@opencode/ai/providers/google-vertex/responses"),
  ],
  [
    "google/interactions",
    () => import("@opencode/ai/providers/google/interactions"),
  ],
  ["groq", () => import("@opencode/ai/providers/groq")],
  ["meta/chat", () => import("@opencode/ai/providers/meta/chat")],
  [
    "meta/messages",
    () => import("@opencode/ai/providers/meta/messages"),
  ],
  [
    "meta/responses",
    () => import("@opencode/ai/providers/meta/responses"),
  ],
  [
    "minimax/chat",
    () => import("@opencode/ai/providers/minimax/chat"),
  ],
  [
    "minimax/messages",
    () => import("@opencode/ai/providers/minimax/messages"),
  ],
  [
    "minimax/responses",
    () => import("@opencode/ai/providers/minimax/responses"),
  ],
  ["mistral", () => import("@opencode/ai/providers/mistral")],
  [
    "moonshot/chat",
    () => import("@opencode/ai/providers/moonshot/chat"),
  ],
  [
    "moonshot/messages",
    () => import("@opencode/ai/providers/moonshot/messages"),
  ],
  [
    "moonshot/responses",
    () => import("@opencode/ai/providers/moonshot/responses"),
  ],
  [
    "openai-compatible",
    () => import("@opencode/ai/providers/openai-compatible"),
  ],
  [
    "openai-compatible/responses",
    () => import("@opencode/ai/providers/openai-compatible/responses"),
  ],
  ["openai/chat", () => import("@opencode/ai/providers/openai/chat")],
  [
    "openai/responses",
    () => import("@opencode/ai/providers/openai/responses"),
  ],
  ["openrouter", () => import("@opencode/ai/providers/openrouter")],
  ["togetherai", () => import("@opencode/ai/providers/togetherai")],
  ["venice", () => import("@opencode/ai/providers/venice")],
  [
    "vercel-ai-gateway",
    () => import("@opencode/ai/providers/vercel-ai-gateway"),
  ],
  [
    "vercel-ai-gateway/messages",
    () => import("@opencode/ai/providers/vercel-ai-gateway/messages"),
  ],
  [
    "vercel-ai-gateway/responses",
    () => import("@opencode/ai/providers/vercel-ai-gateway/responses"),
  ],
  ["xai", () => import("@opencode/ai/providers/xai")],
  [
    "zai-coding-plan/chat",
    () => import("@opencode/ai/providers/zai-coding-plan/chat"),
  ],
  [
    "zai-coding-plan/messages",
    () => import("@opencode/ai/providers/zai-coding-plan/messages"),
  ],
  [
    "zai-coding-plan/responses",
    () => import("@opencode/ai/providers/zai-coding-plan/responses"),
  ],
  ["zai/chat", () => import("@opencode/ai/providers/zai/chat")],
]);

export function openCodePackage(name: string) {
  const prefix = "@opencode/ai/providers/";
  if (!name.startsWith(prefix)) return;
  const load = packages.get(name.slice(prefix.length));
  if (!load) return;
  return async (id: string, settings: TransportSettings) => {
    const [{ model }, { openCodeLanguageModel }] = await Promise.all([
      load() as Promise<{ model: Entrypoint }>,
      import("./opencode_transport.ts"),
    ]);
    return openCodeLanguageModel(id, settings, model);
  };
}
