/**
 * Implements the MCP streamable HTTP transport.
 *
 * @module
 */

import { safeFetchWithRedirects } from "../../core/security/mod.ts";
import type { SsrfChecker } from "../../core/security/safe_fetch.ts";
import type { Transport, UrlValidator } from "./transport.ts";

export const streamableProtocol = "2025-06-18";
const versions = new Set(["2025-03-26", streamableProtocol, "2025-11-25"]);
const maxBody = 1_048_576;

export class StreamableHttpTransport implements Transport {
  #controller: AbortController | undefined;
  #session: string | undefined;
  #version = streamableProtocol;
  #handlers: ((message: string) => void)[] = [];

  constructor(
    private readonly endpoint: URL,
    private readonly validate: UrlValidator,
    private readonly timeout: number,
    private readonly access?: () => Promise<string>,
    private readonly ssrfChecker?: SsrfChecker,
  ) {}

  async connect(signal?: AbortSignal) {
    const result = await this.validate(this.endpoint.href);
    signal?.throwIfAborted();
    if (!result.ok) throw new Error("The MCP server URL was rejected.");
    this.#controller = new AbortController();
  }

  disconnect(): Promise<void> {
    this.#controller?.abort();
    this.#controller = undefined;
    this.#session = undefined;
    this.#version = streamableProtocol;
    return Promise.resolve();
  }

  onMessage(handler: (message: string) => void) {
    this.#handlers.push(handler);
  }

  async send(message: string, isCurrent?: () => boolean): Promise<void> {
    const controller = this.#controller;
    if (!controller) throw new Error("MCP connection unavailable.");
    const current = (url: string) =>
      URL.parse(url)?.href === this.endpoint.href &&
      this.#controller === controller && (isCurrent?.() ?? true);
    if (!current(this.endpoint.href)) throw new Error("MCP authority expired.");
    const outgoing = JSON.parse(message);
    const token = await this.access?.();
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(this.timeout),
    ]);
    const response = await safeFetchWithRedirects(
      this.endpoint.href,
      {
        method: "POST",
        body: message,
        headers: {
          "accept": "application/json, text/event-stream",
          "content-type": "application/json",
          "mcp-protocol-version": this.#version,
          ...(typeof outgoing.method === "string" &&
            { "mcp-method": outgoing.method }),
          ...(this.#session && { "mcp-session-id": this.#session }),
          ...(token && { authorization: "Bearer " + token }),
        },
        signal,
      },
      this.ssrfChecker,
      { isUrlAllowed: current },
    );
    if (!response.ok) throw new Error("MCP HTTP request blocked.");
    const result = response.value;
    const freshSession = result.headers.get("mcp-session-id");
    if (
      !result.ok ||
      (freshSession && (!/^[\x21-\x7e]{1,256}$/.test(freshSession) ||
        (outgoing.method !== "initialize" && freshSession !== this.#session)))
    ) {
      await result.body?.cancel();
      throw new Error("MCP server rejected the HTTP request.");
    }
    if (freshSession) this.#session = freshSession;
    if (!result.body || result.status === 202 || result.status === 204) {
      await result.body?.cancel();
      return;
    }
    const contentType = result.headers.get("content-type")?.split(";")[0]
      .trim();
    if (
      contentType !== "application/json" && contentType !== "text/event-stream"
    ) {
      await result.body.cancel();
      throw new Error("Invalid MCP HTTP response type.");
    }
    const reader = result.body.getReader();
    const decoder = new TextDecoder();
    let frame = "";
    let bytes = 0;
    let matched = false;
    const dispatch = (value: string) => {
      const data = JSON.parse(value);
      const reply = data?.jsonrpc === "2.0" && data.id === outgoing.id &&
        !data.method && outgoing.id !== undefined;
      if (reply && outgoing.method === "initialize") {
        const version = data.result?.protocolVersion;
        if (version && !versions.has(version)) {
          throw new Error("The MCP protocol version is unsupported.");
        }
        if (version) this.#version = version;
      }
      for (const handler of this.#handlers) handler(value);
      matched ||= reply;
    };
    try {
      for (;;) {
        const next = await reader.read();
        if (!current(this.endpoint.href)) {
          throw new Error("MCP authority expired.");
        }
        bytes += next.value?.length ?? 0;
        if (bytes > maxBody) throw new Error("MCP HTTP response is too large.");
        frame += next.done
          ? decoder.decode()
          : decoder.decode(next.value, { stream: true });
        if (contentType === "text/event-stream") {
          let boundary = /\r?\n\r?\n/.exec(frame);
          while (boundary) {
            const data = frame.slice(0, boundary.index).split(/\r?\n/)
              .filter((line) => line.startsWith("data:")).map((line) =>
                line.slice(5).replace(/^ /, "")
              ).join("\n");
            frame = frame.slice(boundary.index + boundary[0].length);
            if (data) dispatch(data);
            if (matched) return;
            boundary = /\r?\n\r?\n/.exec(frame);
          }
        }
        if (next.done) break;
      }
      if (contentType === "application/json") dispatch(frame);
    } finally {
      await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
}
