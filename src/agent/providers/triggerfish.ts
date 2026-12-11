/**
 * Triggerfish Gateway LLM provider implementation.
 *
 * Routes LLM requests through the Triggerfish Gateway, which handles
 * model selection, provider failover, and token clamping internally.
 *
 * @module
 */

import { isGeneratedImage } from "../../core/image/generated_image.ts";
import { createLogger } from "../../core/logger/mod.ts";
import type {
  LlmCompletionResult,
  ProviderConnectionHealth,
  ResponseFeedbackRef,
} from "../../core/types/llm.ts";
import type { LlmMessage, LlmProvider, LlmStreamChunk } from "../llm.ts";
import { ProviderHttpError } from "./retry.ts";
import { parseSseStream } from "./sse.ts";
import {
  buildChatRequestBody,
  buildHeaders,
  formatGatewayError,
  logBudgetHeaders,
  parseCompletionResponse,
} from "./triggerfish_request.ts";

import { ResponseFeedbackUnavailable } from "../../core/types/llm.ts";

const log = createLogger("triggerfish-cloud");
const defaultGatewayUrl = "https://api.trigger.fish";
const responseUuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

async function gatewayFingerprint(
  url: string,
  licenseKey: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(
    JSON.stringify([new URL(url).href, licenseKey]),
  );
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest).toHex();
}

async function responseFeedback(
  headers: Headers,
  gatewayUrl: string,
  licenseKey: string,
): Promise<ResponseFeedbackRef | undefined> {
  const id = headers.get("X-Response-Id");
  if (
    id && responseUuid.test(id) && headers.get("X-Triggerfish-Feedback") === "1"
  ) {
    return { id, gateway: await gatewayFingerprint(gatewayUrl, licenseKey) };
  }
}

async function gatewayResponseError(response: Response): Promise<Error> {
  const body = await response.text();
  const message = formatGatewayError(response.status, body);
  const seconds = response.headers.get("Retry-After");
  const retryAfter = seconds && /^\d{1,9}$/.test(seconds)
    ? Number(seconds)
    : undefined;
  let code: unknown;
  try {
    code = JSON.parse(body)?.error;
  } catch { /* Gateway errors can be plain text. */ }
  const reason = code === "arc_rate_limited"
    ? "ARC reached its routing rate limit."
    : code === "daily_budget_exhausted"
    ? "The daily usage limit was reached."
    : code === "weekly_budget_exhausted"
    ? "The weekly usage limit was reached."
    : code === "session_budget_exhausted"
    ? "This session reached its usage limit."
    : response.status === 429
    ? "The gateway reached a request limit."
    : response.status === 504
    ? "The selected model timed out before sending an answer."
    : code === "arc_route_unavailable"
    ? "ARC could not select a model for this request."
    : `The gateway returned HTTP ${response.status}.`;
  const display = reason +
    (retryAfter ? ` Try again in ${retryAfter} seconds.` : "");
  return new ProviderHttpError(message, response.status, display, retryAfter);
}

/** Some gateway routes return a stream for a completion request. */
async function collectGatewayCompletion(
  body: ReadableStream<Uint8Array>,
): Promise<LlmCompletionResult> {
  let content = "";
  let reasoning = "";
  let toolInputObserved = false;
  try {
    for await (
      const chunk of parseSseStream(body, { requireCompletion: true })
    ) {
      content += chunk.text;
      reasoning += chunk.reasoning ?? "";
      toolInputObserved ||= chunk.toolInputObserved === true;
      if (chunk.done) {
        return {
          content,
          toolCalls: chunk.toolCalls ?? [],
          usage: chunk.usage ?? { inputTokens: 0, outputTokens: 0 },
          ...(chunk.finishReason && { finishReason: chunk.finishReason }),
          ...(toolInputObserved && !chunk.toolCalls?.length &&
            { toolInputObserved: true as const }),
          ...(reasoning && { reasoning }),
        };
      }
    }
  } catch (err) {
    if (toolInputObserved) {
      throw new Error("The gateway reply ended after partial tool input.", {
        cause: err,
      });
    }
    throw err;
  }
  throw new Error("The gateway returned an incomplete reply.");
}

/** Configuration for the Triggerfish Gateway provider. */
export interface TriggerfishConfig {
  /** Gateway base URL. Defaults to production. */
  readonly gatewayUrl?: string;
  /** License key. Set in triggerfish.yaml under models.providers.triggerfish. */
  readonly licenseKey?: string;
  /** Maximum tokens for completion. Default: 16384 */
  readonly maxTokens?: number;
}

/** Validate the license against the same gateway that serves inference. */
export async function checkTriggerfishGatewayLicense(
  config: TriggerfishConfig,
  signal = AbortSignal.timeout(3500),
): Promise<ProviderConnectionHealth> {
  if (!config.licenseKey) return "unauthorized";
  const base = (config.gatewayUrl ?? defaultGatewayUrl).replace(/\/$/, "");
  try {
    const response = await fetch(`${base}/v1/license/validate`, {
      headers: { authorization: `Bearer ${config.licenseKey}` },
      redirect: "error",
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      return [401, 402, 403].includes(response.status)
        ? "unauthorized"
        : "offline";
    }
    const payload = await response.json();
    if (payload?.valid === true) return "authenticated";
    return payload?.valid === false ? "unauthorized" : "offline";
  } catch {
    return "offline";
  }
}

/**
 * Create a Triggerfish Gateway LLM provider.
 *
 * Routes all LLM requests through the Triggerfish Gateway.
 * The gateway handles model selection and provider failover — the agent
 * does not send a `model` field. Thinking/reasoning is explicitly
 * controlled: disabled when tools are present, enabled otherwise.
 *
 * @param config - Provider configuration
 * @returns An LlmProvider backed by the Triggerfish Gateway
 */
export function createTriggerfishProvider(
  config: TriggerfishConfig,
): LlmProvider {
  const gatewayUrl = (config.gatewayUrl ?? defaultGatewayUrl).replace(
    /\/$/,
    "",
  );
  const licenseKey = config.licenseKey ?? "";
  const maxTokens = config.maxTokens ?? 16384;
  const chatUrl = `${gatewayUrl}/v1/llm/chat`;
  let licenseCheck: {
    expires: number;
    result: Promise<ProviderConnectionHealth>;
  } | undefined;

  if (!licenseKey) {
    log.warn(
      "Triggerfish Gateway license key not configured. " +
        "Set licenseKey in triggerfish.yaml under models.providers.triggerfish, " +
        "or run 'triggerfish dive' to set up your subscription.",
    );
  }

  return {
    name: "triggerfish",
    supportsStreaming: true,
    contextWindow: 200_000,
    async generateImage(prompt, sessionId, signal) {
      const response = await fetch(
        gatewayUrl.replace(/\/$/, "") + "/v1/llm/images",
        {
          method: "POST",
          redirect: "error",
          headers: buildHeaders(licenseKey, sessionId),
          body: JSON.stringify({ prompt }),
          signal,
        },
      );
      if (!response.ok) throw await gatewayResponseError(response);
      const image: unknown = await response.json();
      if (!isGeneratedImage(image)) {
        throw new Error("The image provider returned an invalid raster image.");
      }
      return image;
    },
    async canRateResponse(reference) {
      return responseUuid.test(reference.id) &&
        reference.gateway === await gatewayFingerprint(chatUrl, licenseKey);
    },
    async submitResponseFeedback(reference, vote) {
      const { id } = reference;
      if (
        !responseUuid.test(id) ||
        reference.gateway !== await gatewayFingerprint(chatUrl, licenseKey)
      ) {
        throw new ResponseFeedbackUnavailable(
          "The original gateway or account for this response is unavailable.",
        );
      }
      try {
        const response = await fetch(
          `${gatewayUrl}/v1/llm/responses/${id}/feedback`,
          {
            method: "POST",
            redirect: "error",
            headers: buildHeaders(licenseKey),
            body: JSON.stringify({ vote }),
            signal: AbortSignal.timeout(4500),
          },
        );
        await response.body?.cancel();
        if (response.status === 204) return;
        if ([400, 403, 404, 410, 422].includes(response.status)) {
          throw new ResponseFeedbackUnavailable(
            "Feedback is unavailable for this response.",
          );
        }
        log.warn("Gateway rejected response feedback", {
          status: response.status,
        });
      } catch (error) {
        if (error instanceof ResponseFeedbackUnavailable) throw error;
        log.warn("Gateway feedback request failed", {
          errorType: error instanceof Error ? error.name : "unknown",
        });
      }
      throw new Error("Could not save feedback. Try again.");
    },
    checkConnection() {
      const now = Date.now();
      if (!licenseCheck || licenseCheck.expires <= now) {
        licenseCheck = {
          expires: now + 60_000,
          result: checkTriggerfishGatewayLicense({ gatewayUrl, licenseKey }),
        };
      }
      return licenseCheck.result;
    },

    async complete(
      messages: readonly LlmMessage[],
      tools: readonly unknown[],
      options: Record<string, unknown>,
    ) {
      const signal = options.signal as AbortSignal | undefined;
      const sessionId = options.sessionId as string | undefined;
      const namingChat = options.requestPurpose === "chat-title";
      const body = buildChatRequestBody({
        maxTokens: namingChat ? Math.min(maxTokens, 128) : maxTokens,
        messages,
        tools,
        streaming: false,
      });
      const requestBody = JSON.stringify(body);
      const headers = buildHeaders(licenseKey, sessionId);
      if (namingChat) {
        headers["X-Triggerfish-Request-Purpose"] = "chat-title";
      }

      const response = await fetch(chatUrl, {
        method: "POST",
        headers,
        body: requestBody,
        signal,
      });

      logBudgetHeaders(response.headers);
      if (!response.ok) throw await gatewayResponseError(response);

      const feedback = await responseFeedback(
        response.headers,
        chatUrl,
        licenseKey,
      );
      const metadata = feedback ? { responseFeedback: feedback } : {};
      if (
        response.body &&
        response.headers.get("content-type")?.includes("text/event-stream")
      ) {
        return {
          ...await collectGatewayCompletion(response.body),
          ...metadata,
        };
      }
      const rawText = await response.text();
      if (/^\s*(?:data:|:)/.test(rawText)) {
        return {
          ...await collectGatewayCompletion(new Response(rawText + "\n").body!),
          ...metadata,
        };
      }
      const data = JSON.parse(rawText);
      if (data.error) {
        throw new Error(formatGatewayError(
          typeof data.error.code === "number" ? data.error.code : 0,
          JSON.stringify(data.error),
        ));
      }
      return { ...parseCompletionResponse(data), ...metadata };
    },

    async *stream(
      messages: readonly LlmMessage[],
      tools: readonly unknown[],
      options: Record<string, unknown>,
    ): AsyncIterable<LlmStreamChunk> {
      const signal = options.signal as AbortSignal | undefined;
      const sessionId = options.sessionId as string | undefined;
      const body = buildChatRequestBody({
        maxTokens,
        messages,
        tools,
        streaming: true,
      });
      const headers = buildHeaders(licenseKey, sessionId);

      const response = await fetch(chatUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });

      logBudgetHeaders(response.headers);

      if (!response.ok) throw await gatewayResponseError(response);

      if (!response.body) {
        throw new Error("No response body for streaming");
      }

      const feedback = await responseFeedback(
        response.headers,
        chatUrl,
        licenseKey,
      );
      for await (
        const chunk of parseSseStream(response.body, {
          requireCompletion: true,
        })
      ) {
        yield chunk.done && feedback
          ? { ...chunk, responseFeedback: feedback }
          : chunk;
      }
    },
  };
}
