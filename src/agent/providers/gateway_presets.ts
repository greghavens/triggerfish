/**
 * Defines connection presets for gateway providers.
 *
 * @module
 */

/** Defaults for the gateways and compatible runtimes offered by Dive. */
export interface GatewayPreset {
  readonly label: string;
  readonly package: string;
  readonly account?: "chatgpt";
  readonly baseURL?: string;
  readonly env?: readonly string[];
  readonly local?: true;
}

export const gatewayPresets = new Map<string, GatewayPreset>([
  ["aihubmix", {
    label: "AIHubMix",
    package: "openai-compatible",
    baseURL: "https://aihubmix.com/v1",
    env: ["AIHUBMIX_API_KEY"],
  }],
  ["amazon-bedrock", { label: "Amazon Bedrock", package: "amazon-bedrock" }],
  ["chatgpt", {
    label: "ChatGPT",
    package: "openai/responses",
    account: "chatgpt",
  }],
  ["azure", { label: "Azure OpenAI", package: "azure" }],
  ["claude-agent", {
    label: "Claude Agent (local Claude Code)",
    package: "claude-agent",
  }],
  ["cloudflare-ai-gateway", {
    label: "Cloudflare AI Gateway",
    package: "cloudflare-ai-gateway",
  }],
  ["cloudflare-workers-ai", {
    label: "Cloudflare Workers AI",
    package: "cloudflare-workers-ai",
  }],
  ["google-vertex", { label: "Google Vertex AI", package: "google-vertex" }],
  ["openrouter", { label: "OpenRouter", package: "openrouter" }],
  ["vercel", { label: "Vercel", package: "vercel-ai-gateway" }],
  ["vercel-ai-gateway", {
    label: "Vercel AI Gateway",
    package: "vercel-ai-gateway",
  }],
  ["watsonx", { label: "IBM watsonx.ai", package: "watsonx" }],
  ["sap-ai-core", { label: "SAP AI Core", package: "sap-ai-core" }],
  ["gitlab", { label: "GitLab Duo", package: "gitlab" }],
  ["edenai", {
    label: "Eden AI",
    package: "openai-compatible",
    baseURL: "https://api.edenai.run/v3",
    env: ["EDENAI_API_KEY"],
  }],
  ["helicone", {
    label: "Helicone AI Gateway",
    package: "openai-compatible",
    baseURL: "https://ai-gateway.helicone.ai/v1",
    env: ["HELICONE_API_KEY"],
  }],
  ["kilo", {
    label: "Kilo Gateway",
    package: "openai-compatible",
    baseURL: "https://api.kilo.ai/api/gateway",
    env: ["KILO_API_KEY"],
  }],
  ["llmgateway", {
    label: "DevPass (LLM Gateway)",
    package: "openai-compatible",
    baseURL: "https://api.llmgateway.io/v1",
    env: ["LLMGATEWAY_API_KEY"],
  }],
  ["llmgateway-providers", {
    label: "LLM Gateway",
    package: "openai-compatible",
    baseURL: "https://api.llmgateway.io/v1",
    env: ["LLMGATEWAY_API_KEY"],
  }],
  ["merge-gateway", {
    label: "Merge Gateway",
    package: "openai-compatible",
    baseURL: "https://api-gateway.merge.dev/v1/openai",
    env: ["MERGE_GATEWAY_API_KEY"],
  }],
  ["lmstudio", {
    label: "LM Studio",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:1234/v1",
    local: true,
  }],
  ["llama.cpp", {
    label: "llama.cpp",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:8080/v1",
    local: true,
  }],
  ["ollama", {
    label: "Ollama",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:11434/v1",
    local: true,
  }],
  ["omlx", {
    label: "oMLX",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:8000/v1",
    local: true,
  }],
  ["zenmux", {
    label: "ZenMux",
    package: "openai-compatible",
    baseURL: "https://zenmux.ai/api/v1",
    env: ["ZENMUX_API_KEY"],
  }],
  ["poe", {
    label: "Poe",
    package: "openai-compatible",
    baseURL: "https://api.poe.com/v1",
    env: ["POE_API_KEY"],
  }],
  ["ollama-cloud", {
    label: "Ollama Cloud",
    package: "openai-compatible",
    baseURL: "https://ollama.com/v1",
    env: ["OLLAMA_API_KEY"],
  }],
  ["qvac", {
    label: "QVAC",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:11435/v1",
    local: true,
  }],
  ["salad-cloud", {
    label: "SaladCloud AI Gateway",
    package: "openai-compatible",
    baseURL: "https://ai.salad.cloud/v1",
    env: ["SALAD_CLOUD_API_KEY"],
  }],
  ["vllm", {
    label: "vLLM",
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:8000/v1",
    local: true,
  }],
]);
