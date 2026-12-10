/**
 * Bounds provider requests, response bodies, and request deadlines.
 *
 * @module
 */

import { generationEndpoint } from "../../core/generation_config.ts";
import { safeFetchWithRedirects } from "../../core/security/safe_fetch.ts";

export const MAX_TASK_BYTES = 64 * 1024;

/** Send a provider request with its optional credentials and JSON payload. */
export function sendGenerationRequest(
  endpoint: URL,
  signal: AbortSignal,
  current: () => boolean,
  apiKey?: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const headers = new Headers();
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
  if (body) headers.set("Content-Type", "application/json");
  return fetchGeneration(endpoint, current, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

/** Fetch from the configured generation connection and enforce its redirect policy. */
export async function fetchGeneration(
  endpoint: URL,
  current: () => boolean,
  options: RequestInit,
): Promise<Response> {
  if (!current()) throw new Error("The generation connection changed.");
  options.signal?.throwIfAborted();
  let response: Response;
  if (endpoint.protocol === "http:") {
    // Local generation servers are explicitly configured by the operator.
    // Pin localhost to loopback and decline redirects to any other service.
    const local = generationEndpoint(endpoint.href);
    if (!local) throw new Error("Invalid local generation endpoint.");
    if (local.hostname === "localhost") local.hostname = "127.0.0.1";
    response = await fetch(local, { ...options, redirect: "error" });
  } else {
    const result = await safeFetchWithRedirects(endpoint, options, undefined, {
      maxRedirects: 0,
      isUrlAllowed: current,
    });
    if (!result.ok) throw new Error("Could not reach the generation endpoint.");
    response = result.value;
  }
  if (response.ok) return response;
  await response.body?.cancel();
  throw new Error(`Generation endpoint returned HTTP ${response.status}.`);
}

/** Stop reading when the declared or streamed body exceeds the limit. */
export async function readGenerationBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) {
    throw new Error("The generation endpoint returned no data.");
  }
  if (Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body.cancel();
    throw new Error("The generated file exceeds the size limit.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("The generated file exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

/** Decode a bounded UTF-8 generation response as JSON. */
export async function readGenerationJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const buffer = await readGenerationBytes(response, maxBytes);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
}

/** Accept a JSON object and exclude arrays and scalar values. */
export function asGenerationRecord(
  value: unknown,
): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** Cancel a provider operation when its parent aborts or its time expires. */
export function generationDeadline(
  signal: AbortSignal,
  milliseconds: number,
): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
}
