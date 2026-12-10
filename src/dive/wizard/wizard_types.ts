/**
 * Type definitions and constants for the dive wizard.
 *
 * @module
 */

import type {
  ProviderConnectionConfig,
  ProviderConnections,
} from "../../core/model_connection_config.ts";
/** Result returned by the dive wizard. */
export interface DiveResult {
  readonly configPath: string;
  readonly spinePath: string;
  readonly installDaemon: boolean;
  readonly channels: ReadonlyArray<string>;
}

/** LLM provider choice. */
export type ProviderChoice =
  | "triggerfish"
  | "anthropic"
  | "openai"
  | "google"
  | "fireworks"
  | "ollama"
  | "lmstudio"
  | "openrouter"
  | "zenmux"
  | "zai";

/** Tone choice for SPINE.md. */
export type ToneChoice = "professional" | "casual" | "terse" | "custom";

/** Channel choice for setup. */
export type ChannelChoice =
  | "cli"
  | "webchat"
  | "telegram"
  | "discord"
  | "signal"
  | "googlechat"
  | "skip";

/** Search provider choice. */
export type SearchProviderChoice = "brave" | "searxng" | "skip";

/** Per-classification model override entry from the wizard. */
export interface ClassificationModelEntry {
  readonly provider: ProviderChoice;
  readonly model: string;
}

/** All answers collected from the wizard steps. */
export interface WizardAnswers {
  readonly provider: string;
  readonly providerConnection?: ProviderConnectionConfig;
  readonly additionalProviders?: ProviderConnections;
  readonly providerModel: string;
  readonly apiKey: string;
  readonly agentName: string;
  readonly mission: string;
  readonly tone: ToneChoice;
  readonly customTone: string;
  readonly channels: ReadonlyArray<ChannelChoice>;
  readonly telegramBotToken: string;
  readonly telegramOwnerId: string;
  readonly discordBotToken: string;
  readonly discordOwnerId: string;
  readonly webchatPort: number;
  readonly signalPhoneNumber: string;
  readonly signalEndpoint: string;
  readonly googlechatCredentialsRef: string;
  readonly googlechatPubsubSubscription: string;
  readonly googlechatOwnerEmail: string;
  readonly selectedPlugins: ReadonlyArray<string>;
  readonly obsidianVaultPath: string;
  readonly obsidianClassification: string;
  readonly searchProvider: SearchProviderChoice;
  readonly searchApiKey: string;
  readonly searxngUrl: string;
  readonly localEndpoint: string;
  readonly licenseKey: string;
  readonly gatewayUrl: string;
  readonly installDaemon: boolean;
  /**
   * Optional per-classification model overrides.
   * When non-empty, specific classification levels use different providers/models.
   */
  readonly classificationModels?: Readonly<
    Partial<Record<string, ClassificationModelEntry>>
  >;
}

/** Default models per provider. */
export const DEFAULT_MODELS: Readonly<Record<ProviderChoice, string>> = {
  triggerfish: "auto",
  anthropic: "claude-sonnet-4-5",
  openai: "gpt-4o",
  google: "gemini-2.0-flash",
  fireworks: "accounts/fireworks/models/llama-v3p3-70b-instruct",
  ollama: "llama3",
  lmstudio: "lmstudio-community/Meta-Llama-3.1-8B-Instruct-GGUF",
  openrouter: "anthropic/claude-sonnet-4-5",
  zenmux: "openai/gpt-5",
  zai: "glm-4.7",
};

/** Human-readable labels for provider selection. */
export const PROVIDER_LABELS: Readonly<Record<ProviderChoice, string>> = {
  triggerfish: "Triggerfish Gateway — easiest setup, includes web search",
  anthropic: "Anthropic (Claude) — recommended",
  openai: "OpenAI (GPT-4o)",
  google: "Google (Gemini)",
  fireworks: "Fireworks AI (Llama, Mixtral, etc.)",
  ollama: "Ollama",
  lmstudio: "LM Studio",
  openrouter: "OpenRouter",
  zenmux: "ZenMux",
  zai: "Z.AI Coding Plan (GLM)",
};

/** Section identifiers for selective reconfiguration. */
export type WizardSection =
  | "llm"
  | "classification_models"
  | "llm_connections"
  | "agent"
  | "channels"
  | "plugins"
  | "google"
  | "github"
  | "search"
  | "daemon";
