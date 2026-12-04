/** Defaults for the gateways and compatible runtimes offered by Dive. */
export interface GatewayPreset {
  readonly package: string;
  readonly account?: "chatgpt" | "copilot";
  readonly baseURL?: string;
  readonly env?: readonly string[];
}

export const gatewayPresets = new Map<string, GatewayPreset>([
  ["aihubmix", {
    package: "openai-compatible",
    baseURL: "https://aihubmix.com/v1",
    env: ["AIHUBMIX_API_KEY"],
  }],
  ["amazon-bedrock", { package: "amazon-bedrock" }],
  ["chatgpt", { package: "openai/responses", account: "chatgpt" }],
  ["github-copilot", {
    package: "github-copilot",
    account: "copilot",
    env: ["COPILOT_GITHUB_TOKEN"],
  }],
  ["azure", { package: "azure" }],
  ["cloudflare-ai-gateway", { package: "cloudflare-ai-gateway" }],
  ["cloudflare-workers-ai", { package: "cloudflare-workers-ai" }],
  ["google-vertex", { package: "google-vertex" }],
  ["openrouter", { package: "openrouter" }],
  ["vercel", { package: "vercel-ai-gateway" }],
  ["vercel-ai-gateway", { package: "vercel-ai-gateway" }],
  ["watsonx", { package: "watsonx" }],
  ["sap-ai-core", { package: "sap-ai-core" }],
  ["gitlab", { package: "gitlab" }],
  ["edenai", {
    package: "openai-compatible",
    baseURL: "https://api.edenai.run/v3",
    env: ["EDENAI_API_KEY"],
  }],
  ["helicone", {
    package: "openai-compatible",
    baseURL: "https://ai-gateway.helicone.ai/v1",
    env: ["HELICONE_API_KEY"],
  }],
  ["kilo", {
    package: "openai-compatible",
    baseURL: "https://api.kilo.ai/api/gateway",
    env: ["KILO_API_KEY"],
  }],
  ["llmgateway", {
    package: "openai-compatible",
    baseURL: "https://api.llmgateway.io/v1",
    env: ["LLMGATEWAY_API_KEY"],
  }],
  ["llmgateway-providers", {
    package: "openai-compatible",
    baseURL: "https://api.llmgateway.io/v1",
    env: ["LLMGATEWAY_API_KEY"],
  }],
  ["merge-gateway", {
    package: "openai-compatible",
    baseURL: "https://api-gateway.merge.dev/v1/openai",
    env: ["MERGE_GATEWAY_API_KEY"],
  }],
  ["lmstudio", {
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:1234/v1",
  }],
  ["llama.cpp", {
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:8080/v1",
  }],
  ["ollama", {
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:11434/v1",
  }],
  ["zenmux", {
    package: "openai-compatible",
    baseURL: "https://zenmux.ai/api/v1",
    env: ["ZENMUX_API_KEY"],
  }],
  ["poe", {
    package: "openai-compatible",
    baseURL: "https://api.poe.com/v1",
    env: ["POE_API_KEY"],
  }],
  ["ollama-cloud", {
    package: "openai-compatible",
    baseURL: "https://ollama.com/v1",
    env: ["OLLAMA_API_KEY"],
  }],
  ["qvac", {
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:11435/v1",
  }],
  ["salad-cloud", {
    package: "openai-compatible",
    baseURL: "https://ai.salad.cloud/v1",
    env: ["SALAD_CLOUD_API_KEY"],
  }],
  ["vllm", {
    package: "openai-compatible",
    baseURL: "http://127.0.0.1:8000/v1",
  }],
]);
