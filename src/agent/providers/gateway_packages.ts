/**
 * Selects a language model factory for a gateway transport package.
 *
 * @module
 */

import type { LanguageModelV3 } from "@ai-sdk/provider";
import { openCodePackage } from "./opencode_packages.ts";

export interface TransportSettings extends Readonly<Record<string, unknown>> {
  readonly name: string;
  readonly apiKey?: string;
  readonly baseURL?: string;
  readonly headers?: Record<string, string>;
  readonly fetch?: typeof fetch;
}

type Factory = (
  id: string,
  settings: TransportSettings,
) => Promise<LanguageModelV3>;

const factories: Record<string, Factory> = {
  async "openai-compatible"(id, settings) {
    const { createOpenAICompatible } = await import(
      "@ai-sdk/openai-compatible"
    );
    return createOpenAICompatible({ ...settings, baseURL: settings.baseURL! })(
      id,
    );
  },
  async "openai/responses"(id, settings) {
    const { createOpenAI } = await import("@ai-sdk/openai");
    return createOpenAI(settings).responses(id);
  },
  async "openai/chat"(id, settings) {
    const { createOpenAI } = await import("@ai-sdk/openai");
    return createOpenAI(settings).chat(id);
  },
  async "claude-agent"(id) {
    const { createClaudeAgentModel } = await import("./claude_agent.ts");
    return createClaudeAgentModel(id);
  },
  async "anthropic"(id, settings) {
    const { createAnthropic } = await import("@ai-sdk/anthropic");
    return createAnthropic(settings)(id);
  },
  async google(id, settings) {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
    return createGoogleGenerativeAI(settings)(id);
  },
  async "google-vertex"(id, settings) {
    const { createVertex } = await import("@ai-sdk/google-vertex");
    return createVertex(settings)(id);
  },
  async "google-vertex/messages"(id, settings) {
    const { createVertexAnthropic } = await import(
      "@ai-sdk/google-vertex/anthropic"
    );
    return createVertexAnthropic(settings)(id);
  },
  async azure(id, settings) {
    const { createAzure } = await import("@ai-sdk/azure");
    return createAzure(settings).responses(id);
  },
  async "azure/chat"(id, settings) {
    const { createAzure } = await import("@ai-sdk/azure");
    return createAzure(settings).chat(id);
  },
  async "amazon-bedrock"(id, settings) {
    const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
    return createAmazonBedrock(settings)(id);
  },
  async openrouter(id, settings) {
    const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
    return createOpenRouter(settings).chat(id) as unknown as LanguageModelV3;
  },
  async "vercel-ai-gateway"(id, settings) {
    const { createGateway } = await import("@ai-sdk/gateway");
    return createGateway(settings)(id);
  },
  async watsonx(id, settings) {
    const { createWatsonx } = await import("watsonx-ai-provider");
    return createWatsonx(settings).chat(id);
  },
  async "sap-ai-core"(id, settings) {
    const { createSAPAIProvider } = await import(
      "@jerome-benoit/sap-ai-provider"
    );
    return createSAPAIProvider(settings)(id);
  },
  async "aihubmix"(id, settings) {
    const { createAihubmix } = await import("@aihubmix/ai-sdk-provider");
    return createAihubmix({
      ...settings,
      // The SDK appends a protocol-specific path to the gateway origin.
      baseURL: settings.baseURL?.replace(/\/v1\/?$/, ""),
    })(id);
  },
  async "merge-gateway"(id, settings) {
    const { createMergeGateway } = await import(
      "merge-gateway-ai-sdk-provider"
    );
    return createMergeGateway(settings)(id);
  },
  async gitlab(id, settings) {
    const { createGitLab } = await import("gitlab-ai-provider");
    if (!id.startsWith("duo-chat-")) {
      throw new Error("Only Duo Chat inference models are supported.");
    }
    return createGitLab(settings).languageModel(id);
  },
  "cloudflare-ai-gateway"(id, settings) {
    const account = settings.accountId ?? Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
    const gateway = settings.gatewayId ?? Deno.env.get("CLOUDFLARE_GATEWAY_ID");
    if (!settings.baseURL && (!account || !gateway)) {
      throw new Error(
        "Cloudflare AI Gateway requires an account and gateway ID.",
      );
    }
    const { apiKey, ...rest } = settings;
    return factories["openai-compatible"](id, {
      ...rest,
      baseURL: settings.baseURL ??
        `https://gateway.ai.cloudflare.com/v1/${
          encodeURIComponent(String(account))
        }/${encodeURIComponent(String(gateway))}/compat`,
      headers: {
        ...(apiKey && { "cf-aig-authorization": `Bearer ${apiKey}` }),
        ...settings.headers,
      },
    });
  },
  "cloudflare-workers-ai"(id, settings) {
    const account = settings.accountId ?? Deno.env.get("CLOUDFLARE_ACCOUNT_ID");
    if (!settings.baseURL && !account) {
      throw new Error("Cloudflare account ID is required.");
    }
    return factories["openai-compatible"](id, {
      ...settings,
      baseURL: settings.baseURL ??
        `https://api.cloudflare.com/client/v4/accounts/${
          encodeURIComponent(String(account))
        }/ai/v1`,
    });
  },
};
const aliases = new Map<string, string>([
  ["openai", "openai/responses"],
  ["openai-compatible/responses", "openai/responses"],
  ["openai-compatible-responses", "openai/responses"],
  ["anthropic-compatible", "anthropic"],
  ["azure/responses", "azure"],
  ["google-vertex/gemini", "google-vertex"],
  ["google-vertex-messages", "google-vertex/messages"],
  ["vercel-ai-gateway/chat", "openai-compatible"],
  ["vercel-ai-gateway/responses", "openai/responses"],
  ["vercel-ai-gateway/messages", "anthropic"],
  ["gateway", "vercel-ai-gateway"],
  ["ai-sdk-provider", "openrouter"],
  ["watsonx-ai-provider", "watsonx"],
  ["sap-ai-provider-v2", "sap-ai-core"],
  ["sap-ai-provider", "sap-ai-core"],
  ["gitlab-ai-provider", "gitlab"],
  ["@aihubmix/ai-sdk-provider", "aihubmix"],
  ["merge-gateway-ai-sdk-provider", "merge-gateway"],
  ["@qvac/ai-sdk-provider", "openai-compatible"],
  ["@saladtechnologies-oss/ai-sdk-provider", "openai-compatible"],
]);

export function gatewayPackage(name: string): Factory | undefined {
  if (name.startsWith("@opencode/ai/providers/")) return openCodePackage(name);
  const short = name.replace(/^@[^/]+\/(?:providers\/)?/, "");
  const key = aliases.get(name) ?? aliases.get(short) ?? short;
  return Object.hasOwn(factories, key) ? factories[key] : undefined;
}
