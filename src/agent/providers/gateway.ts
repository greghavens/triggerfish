/**
 * Creates gateway-backed model providers and checks their connections.
 *
 * @module
 */

import { providerOAuthAccess } from "./gateway_oauth.ts";
import { chatGptAccess, chatGptAPI } from "./chatgpt_account.ts";
import {
  APICallError,
  type LanguageModelV3,
  type LanguageModelV3CallOptions,
  type LanguageModelV3Content,
  type LanguageModelV3Usage,
  type SharedV3ProviderMetadata,
} from "@ai-sdk/provider";
import {
  hasOAuthAudience,
  type ProviderConnectionConfig,
} from "../../core/model_connection_config.ts";
import type { LlmMessage, LlmProvider } from "../llm.ts";
import { resolveModelInfo } from "../models.ts";
import { gatewayMessages, gatewayOutput } from "./gateway_messages.ts";
import { gatewayPackage, type TransportSettings } from "./gateway_packages.ts";
import { gatewayPresets } from "./gateway_presets.ts";
import { catalogCredentialNames, catalogDefaultSettings, catalogEndpointPolicy, catalogIdentity, modelCredentialDestination, requiresGatewayBaseURL } from "./gateway_catalog.ts";

const legacyProviders = new Set([
  "anthropic",
  "fireworks",
  "google",
  "lmstudio",
  "ollama",
  "openai",
  "openrouter",
  "zai",
  "zenmux",
]);

export function usesGatewayTransport(
  name: string,
  config: ProviderConnectionConfig,
  model: string,
) {
  const entry = Object.hasOwn(config.models ?? {}, model)
    ? config.models?.[model]
    : undefined;
  return !legacyProviders.has(name) || config.package !== undefined ||
    config.settings !== undefined || config.env !== undefined ||
    config.oauth !== undefined || config.account !== undefined ||
    entry?.package !== undefined || entry?.settings !== undefined ||
    entry?.modelID !== undefined || entry?.contextWindow !== undefined ||
    entry?.maxTokens !== undefined || entry?.variants !== undefined;
}

function normalizeUsage(
  usage: LanguageModelV3Usage,
  metadata?: SharedV3ProviderMetadata,
) {
  const accounting = metadata?.openrouter?.usage;
  const cost = metadata?.opencode?.reportedCostUsd ??
    (accounting && typeof accounting === "object" && "cost" in accounting
      ? accounting.cost
      : undefined);
  return {
    inputTokens: usage.inputTokens.total ?? 0,
    outputTokens: usage.outputTokens.total ?? 0,
    ...(usage.inputTokens.cacheRead !== undefined &&
      { cachedInputTokens: usage.inputTokens.cacheRead }),
    ...(usage.outputTokens.reasoning !== undefined &&
      { reasoningTokens: usage.outputTokens.reasoning }),
    ...(typeof cost === "number" && Number.isFinite(cost) && cost >= 0 &&
      { reportedCostUsd: cost }),
  };
}

function providerFailure(
  name: string,
  error: unknown,
  signal?: AbortSignal,
): never {
  signal?.throwIfAborted();
  const status = APICallError.isInstance(error)
    ? error.statusCode
    : error instanceof Error && "status" in error &&
        typeof error.status === "number"
    ? error.status
    : undefined;
  throw Object.assign(
    new Error(`${name} request failed${status ? ` (${status})` : ""}.`),
    { status },
  );
}

function transportFetch(
  fields: unknown,
  audience?: string,
  chatGpt = false,
  copilot = false,
  catalogOrigin?: string,
): typeof fetch | undefined {
  const hasBody = typeof fields === "object" && fields !== null &&
    !Array.isArray(fields);
  if (!hasBody && !audience && !chatGpt && !copilot && !catalogOrigin) return;
  return async (input, init) => {
    const request = new Request(
      input,
      audience || chatGpt || copilot || catalogOrigin ? { ...init, redirect: "error" } : init,
    );
    if (catalogOrigin && new URL(request.url).origin !== catalogOrigin) {
      throw Error("Model transport left its authorized API origin.");
    }
    if (chatGpt) {
      if (
        request.url !== chatGptAPI + "/responses" || request.method !== "POST"
      ) {
        throw new Error(
          "ChatGPT plan credentials are only available to Responses.",
        );
      }
      const body = await request.clone().json();
      for (
        const field of [
          "background",
          "conversation",
          "max_output_tokens",
          "max_tool_calls",
          "metadata",
          "moderation",
          "multi_agent",
          "prompt",
          "prompt_cache_retention",
          "safety_identifier",
          "temperature",
          "top_logprobs",
          "top_p",
          "truncation",
          "user",
          "previous_response_id",
        ]
      ) delete body[field];
      if (Array.isArray(body.input)) {
        body.input = body.input.map((item: Record<string, unknown>) =>
          item?.role === "system" ? { ...item, role: "developer" } : item
        );
      }
      return await fetch(
        new Request(request, {
          body: JSON.stringify({ ...body, store: false, stream: true }),
        }),
      );
    }
    if (audience && !hasOAuthAudience(request.url, audience)) {
      throw new Error(
        "The provider endpoint does not match the OAuth audience.",
      );
    }
    if (copilot) {
      const key = request.headers.get("x-api-key");
      if (key) {
        request.headers.delete("x-api-key");
        request.headers.set("authorization", "Bearer " + key);
      }
      request.headers.set("X-GitHub-Api-Version", "2026-08-01");
      request.headers.set("OpenAI-Intent", "conversation-edits");
      request.headers.set("X-Interaction-Type", "conversation-agent");
      request.headers.set("User-Agent", "Triggerfish");
      request.headers.set("x-initiator", "user");
      if (request.method === "POST") {
        const body = await request.clone().json();
        const input = body.messages ?? body.input;
        if (Array.isArray(input) && input.at(-1)?.role !== "user") {
          request.headers.set("x-initiator", "agent");
        }
        if (
          Array.isArray(input) &&
          input.some((item) =>
            Array.isArray(item?.content) &&
            item.content.some((part: { type?: string }) =>
              ["image", "image_url", "input_image"].includes(part?.type ?? "")
            )
          )
        ) request.headers.set("Copilot-Vision-Request", "true");
      }
    }
    if (
      hasBody && request.method === "POST" &&
      request.headers.get("content-type")?.includes("application/json")
    ) {
      const body = await request.clone().json();
      return await fetch(
        new Request(request, { body: JSON.stringify({ ...body, ...fields }) }),
      );
    }
    return await fetch(request);
  };
}

/** Make exactly one provider call. Triggerfish remains responsible for tool dispatch. */
export function createGatewayProvider(
  name: string,
  model: string,
  config: ProviderConnectionConfig,
  variant?: string,
): LlmProvider {
  if (config.account === "copilot") {
    const retired: LlmProvider = {
      name,
      model,
      supportsStreaming: false,
      forVariant: (variant) => ({ ...retired, variant }),
      checkConnection: () => Promise.resolve("offline"),
      complete: () => Promise.reject(new Error(
        "The previous Copilot connection has been retired. Connect a model from the catalog to continue.",
      )),
    };
    return retired;
  }
  const entry = Object.hasOwn(config.models ?? {}, model)
    ? config.models?.[model]
    : undefined;
  const variants = entry?.variants ?? {};
  const variantProviders = new Map<string, LlmProvider>();
  const variantSettings = variant && Object.hasOwn(variants, variant)
    ? variants[variant]
    : undefined;
  const modelID = entry?.modelID ?? model;
  const chatGpt = config.account === "chatgpt";
  const catalog = catalogIdentity(config, name, model);
  const preset = gatewayPresets.get(catalog ?? name);
  const packageName = chatGpt
    ? "openai/responses"
    : entry?.package ?? config.package ??
      preset?.package ?? (gatewayPackage(name) ? name : "openai-compatible");
  const factory = gatewayPackage(packageName);
  if (!factory) {
    throw new Error(`Unsupported model provider package: ${packageName}`);
  }
  const load = factory;
  const settings = {
    ...catalogDefaultSettings(catalog ?? name),
    ...config.settings,
    ...entry?.settings,
  };
  for (const field of ["headers", "body"] as const) {
    if (config.settings?.[field] || entry?.settings?.[field]) {
      settings[field] = {
        ...config.settings?.[field] as Record<string, unknown>,
        ...entry?.settings?.[field] as Record<string, unknown>,
      };
    }
  }
  const endpoint =
    config.endpoint && (name === "ollama" || name === "lmstudio") &&
      !/\/v1\/?$/.test(config.endpoint)
      ? `${config.endpoint.replace(/\/$/, "")}/v1`
      : config.endpoint;
  settings.baseURL ??= endpoint ?? preset?.baseURL;
  if (chatGpt) settings.baseURL = chatGptAPI;
  if (packageName.endsWith("cloudflare-ai-gateway")) {
    settings.gatewayId ??= Deno.env.get("CLOUDFLARE_GATEWAY_ID");
  }
  if (
    requiresGatewayBaseURL(packageName) &&
    !settings.baseURL
  ) throw new Error(`Model provider "${name}" requires settings.baseURL.`);
  if (settings.baseURL !== undefined) {
    const url = typeof settings.baseURL === "string"
      ? URL.parse(settings.baseURL)
      : null;
    if (
      !url || !["https:", "http:"].includes(url.protocol) || url.username ||
      url.password ||
      url.hash
    ) throw new Error(`Invalid base URL for model provider "${name}".`);
  }
  if (
    config.oauth && (typeof settings.baseURL !== "string" ||
      !hasOAuthAudience(settings.baseURL, config.oauth.audience))
  ) {
    throw new Error(
      `Model provider "${name}" requires a base URL matching its OAuth audience.`,
    );
  }
  const env = catalog ? catalogCredentialNames(catalog) : config.env ?? preset?.env ?? [];
  const limits = resolveModelInfo(modelID);
  const route = {};
  let binding: Promise<LanguageModelV3> | undefined;
  let boundToken: string | undefined;
  async function loadModel() {
    const policy = catalog ? catalogEndpointPolicy(
      catalog, packageName, settings.baseURL, config.settings?.baseURL ?? config.endpoint,
    ) : undefined;
    if (catalog) modelCredentialDestination(name, config, model);
    const allowAmbient = (policy?.ambient ?? true) && (
      catalog !== "gitlab" || !settings.instanceUrl ||
      settings.instanceUrl === (Deno.env.get("GITLAB_INSTANCE_URL") ?? "https://gitlab.com")
    );
    const token = chatGpt
      ? await chatGptAccess(name)
      : config.oauth
      ? await providerOAuthAccess(name, config.oauth)
      : undefined;
    if (token !== boundToken) {
      boundToken = token;
      binding = undefined;
    }
    return binding ??= load(modelID, {
      ...settings,
      name,
      apiKey: token ??
        (typeof settings.apiKey === "string"
          ? settings.apiKey
          : config.apiKey ??
            (allowAmbient ? env.map((key) => Deno.env.get(key)).find(Boolean) : undefined) ??
            (typeof settings.defaultApiKey === "string"
              ? settings.defaultApiKey
              : allowAmbient ? undefined : "public")),
      ...(chatGpt &&
        { headers: undefined, organization: undefined, project: undefined }),
      fetch: transportFetch(
        settings.body,
        config.oauth?.audience,
        chatGpt,
        (catalog ?? name) === "github-copilot",
        policy?.origin,
      ),
    } as TransportSettings).catch((error) => {
      binding = undefined;
      throw error;
    });
  }
  function request(
    messages: readonly LlmMessage[],
    tools: readonly unknown[],
    signal?: AbortSignal,
    probe = false,
  ): LanguageModelV3CallOptions {
    return {
      prompt: gatewayMessages(messages, route),
      maxOutputTokens: probe
        ? 16
        : variantSettings?.maxTokens ?? entry?.maxTokens ?? limits.outputLimit,
      temperature: variantSettings?.temperature,
      abortSignal: signal,
      providerOptions: {
        ...settings
          .providerOptions as LanguageModelV3CallOptions["providerOptions"],
        ...variantSettings
          ?.providerOptions as LanguageModelV3CallOptions["providerOptions"],
        ...(chatGpt &&
          { openai: { store: false, systemMessageMode: "developer" } }),
      },
      tools: (settings.tools === false ? [] : tools).map((raw) => {
        const definition = (raw as {
          function: {
            name: string;
            description: string;
            parameters: Extract<
              NonNullable<LanguageModelV3CallOptions["tools"]>[number],
              { type: "function" }
            >["inputSchema"];
          };
        }).function;
        return {
          type: "function",
          name: definition.name,
          description: definition.description,
          inputSchema: definition.parameters,
          ...(chatGpt &&
            {
              providerOptions: {
                openai: {
                  namespace: {
                    name: "triggerfish",
                    description: "Tools provided by Triggerfish.",
                  },
                },
              },
            }),
        };
      }),
    };
  }
  const provider: LlmProvider = {
    name,
    model,
    variant,
    variants: Object.keys(variants),
    forVariant(id) {
      if (!Object.hasOwn(variants, id)) return;
      const existing = variantProviders.get(id);
      if (existing) return existing;
      const selected = createGatewayProvider(name, model, config, id);
      variantProviders.set(id, selected);
      return selected;
    },
    contextWindow: variantSettings?.contextWindow ?? entry?.contextWindow ??
      limits.contextWindow,
    supportsStreaming: packageName !== "claude-agent",
    async complete(messages, tools, options) {
      const signal = options.signal as AbortSignal | undefined;
      try {
        if (chatGpt) {
          let content = "";
          let reasoning = "";
          for await (
            const chunk of provider.stream!(messages, tools, options)
          ) {
            content += chunk.text;
            reasoning += chunk.reasoning ?? "";
            if (chunk.done && chunk.usage) {
              return {
                content,
                reasoning,
                toolCalls: chunk.toolCalls ?? [],
                usage: chunk.usage,
                finishReason: chunk.finishReason,
                reasoningBlocks: chunk.reasoningBlocks,
              };
            }
          }
          throw new Error("ChatGPT response ended early.");
        }
        const result = await (await loadModel()).doGenerate(
          request(messages, tools, signal, options.probe === true),
        );
        return {
          ...gatewayOutput(result.content, route),
          usage: normalizeUsage(result.usage, result.providerMetadata),
          finishReason: result.finishReason.unified.replaceAll("-", "_"),
        };
      } catch (error) {
        providerFailure(name, error, signal);
      }
    },
    async *stream(messages, tools, options) {
      const signal = options.signal as AbortSignal | undefined;
      // The compatible SDK emits its tool-call event at EOF, even when the
      // server has already ended the tool batch and is still sending usage.
      const compatibleChat = packageName === "openai-compatible" ||
        packageName === "@ai-sdk/openai-compatible";
      try {
        const { stream } = await (await loadModel()).doStream(
          {
            ...request(messages, tools, signal, options.probe === true),
            ...(compatibleChat && { includeRawChunks: true }),
          },
        );
        const parts: LanguageModelV3Content[] = [];
        const textParts = new Map<
          string,
          Extract<LanguageModelV3Content, { type: "text" | "reasoning" }>
        >();
        let firstInput: { id: string; name: string; arguments: string } | undefined;
        let firstWireId: string | undefined;
        let conflictingWireId = false;
        let announcedId: string | undefined;
        for await (const event of stream) {
          switch (event.type) {
            case "raw": {
              if (!compatibleChat || announcedId) break;
              const choice = (event.rawValue as {
                choices?: readonly {
                  finish_reason?: unknown;
                  delta?: { tool_calls?: readonly { index?: unknown; id?: unknown }[] };
                }[];
              } | null)?.choices?.[0];
              const calls = choice?.delta?.tool_calls;
              if (Array.isArray(calls) && calls.length) {
                for (const call of calls) {
                  if (call?.index === 0 && typeof call.id === "string" && call.id) {
                    conflictingWireId ||= !!firstWireId && firstWireId !== call.id;
                    firstWireId = call.id;
                  }
                }
              } else if (
                choice?.finish_reason === "tool_calls" && !conflictingWireId &&
                firstInput?.name === "run_command" && firstInput.id === firstWireId
              ) {
                announcedId = firstInput.id;
                yield {
                  text: "",
                  done: false,
                  completedToolCall: {
                    type: "function",
                    id: firstInput.id,
                    function: { name: firstInput.name, arguments: firstInput.arguments },
                  },
                };
              }
              break;
            }
            case "tool-input-start":
              if (compatibleChat && !firstInput) {
                firstInput = { id: event.id, name: event.toolName, arguments: "" };
              }
              break;
            case "tool-input-delta":
              if (firstInput?.name === "run_command" && firstInput.id === event.id) {
                firstInput.arguments += event.delta;
              }
              break;
            case "text-start":
            case "reasoning-start": {
              const part = {
                type: event.type === "text-start"
                  ? "text" as const
                  : "reasoning" as const,
                text: "",
                providerMetadata: event.providerMetadata,
              };
              parts.push(part);
              textParts.set(event.id, part);
              break;
            }
            case "text-delta":
            case "reasoning-delta": {
              const part = textParts.get(event.id);
              if (part) part.text += event.delta;
              yield event.type === "text-delta"
                ? { text: event.delta, done: false }
                : { text: "", reasoning: event.delta, done: false };
              break;
            }
            case "text-end":
            case "reasoning-end": {
              const part = textParts.get(event.id);
              if (part && event.providerMetadata) {
                part.providerMetadata = event.providerMetadata;
              }
              break;
            }
            case "tool-call": {
              parts.push(event);
              const completedToolCall = gatewayOutput([event], route).toolCalls[0];
              if (completedToolCall && completedToolCall.id !== announcedId) {
                yield { text: "", done: false, completedToolCall };
              }
              break;
            }
            case "error":
              throw event.error;
            case "finish": {
              const { toolCalls, reasoningBlocks } = gatewayOutput(
                parts,
                route,
              );
              yield {
                text: "",
                done: true,
                toolCalls,
                reasoningBlocks,
                usage: normalizeUsage(event.usage, event.providerMetadata),
                finishReason: event.finishReason.unified.replaceAll("-", "_"),
              };
              break;
            }
          }
        }
      } catch (error) {
        providerFailure(name, error, signal);
      }
    },
  };
  return provider;
}

export async function verifyGatewayConnection(
  name: string,
  model: string,
  connection: ProviderConnectionConfig,
  signal?: AbortSignal,
) {
  const timeout = AbortSignal.timeout(15_000);
  const provider = createGatewayProvider(name, model, {
    ...connection,
    models: {
      ...connection.models,
      [model]: { ...connection.models?.[model], maxTokens: 16 },
    },
  });
  const response = await provider.complete(
    [{ role: "user", content: "Reply with OK." }],
    [],
    { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  );
  if (response.finishReason === "error") {
    throw new Error("Model verification failed.");
  }
  return response.usage;
}
