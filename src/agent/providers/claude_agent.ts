/**
 * Creates a language model backed by the Claude agent.
 *
 * @module
 */

import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
} from "@ai-sdk/provider";

interface ClaudeResult {
  readonly type: string;
  readonly subtype: string;
  readonly result?: string;
  readonly is_error?: boolean;
  readonly usage?: {
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly cache_read_input_tokens?: number;
    readonly cache_creation_input_tokens?: number;
  };
}

/** Use the local Claude Code account for text-only model calls. */
export function createClaudeAgentModel(modelId: string): LanguageModelV3 {
  const provider: LanguageModelV3 = {
    specificationVersion: "v3",
    provider: "claude-agent",
    modelId,
    supportedUrls: {},
    async doGenerate(options: LanguageModelV3CallOptions) {
      const prompt = options.prompt.filter((message) =>
        message.role !== "system"
      );
      const system = options.prompt.flatMap((message) =>
        message.role === "system" ? [message.content] : []
      ).join("\n");
      const transcript = prompt.length === 1 && prompt[0].role === "user" &&
          prompt[0].content.length === 1 && prompt[0].content[0].type === "text"
        ? prompt[0].content[0].text
        : JSON.stringify(prompt);
      const requestId = crypto.randomUUID();
      const input = [
        {
          type: "control_request",
          request_id: requestId,
          request: {
            subtype: "initialize",
            ...(system && { systemPrompt: [system] }),
          },
        },
        {
          type: "user",
          message: { role: "user", content: transcript },
          parent_tool_use_id: null,
          session_id: "",
        },
      ].map((packet) => JSON.stringify(packet) + "\n");
      const child = new Deno.Command("claude", {
        args: [
          "--print",
          "--output-format",
          "stream-json",
          "--input-format",
          "stream-json",
          "--verbose",
          "--await-initialize",
          "--model",
          modelId,
          "--restricted",
          "--safe-mode",
          "--tools",
          "",
          "--strict-mcp-config",
          "--disable-slash-commands",
          "--no-session-persistence",
        ],
        env: {
          CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
          CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
        },
        stdin: "piped",
        stdout: "piped",
        stderr: "piped",
        signal: options.abortSignal,
      }).spawn();
      const output = child.output();
      try {
        await new Blob(input).stream().pipeTo(child.stdin);
      } catch (error) {
        await output;
        throw error;
      }
      const { success, stdout } = await output;
      if (!success) {
        throw new Error("Claude Code could not complete the request.");
      }
      const packets = new TextDecoder().decode(stdout).trim().split("\n")
        .filter(Boolean).map((line) => JSON.parse(line));
      const initialized = packets.some((packet) =>
        packet.type === "control_response" &&
        packet.response?.request_id === requestId &&
        packet.response?.subtype === "success"
      );
      const result: ClaudeResult | undefined = packets.findLast((packet) =>
        packet.type === "result"
      );
      if (
        !initialized || !result || result.subtype !== "success" ||
        result.is_error || typeof result.result !== "string"
      ) {
        throw new Error("Claude Code returned no response.");
      }
      const usage = result.usage;
      return {
        content: [{ type: "text", text: result.result }],
        finishReason: { unified: "stop", raw: result.subtype },
        warnings: [],
        usage: {
          inputTokens: {
            total: usage && ((usage.input_tokens ?? 0) +
              (usage.cache_read_input_tokens ?? 0) +
              (usage.cache_creation_input_tokens ?? 0)),
            noCache: usage?.input_tokens,
            cacheRead: usage?.cache_read_input_tokens,
            cacheWrite: usage?.cache_creation_input_tokens,
          },
          outputTokens: {
            total: usage?.output_tokens,
            text: usage?.output_tokens,
            reasoning: undefined,
          },
        },
      };
    },
    async doStream(options) {
      const result = await provider.doGenerate(options);
      const part = result.content[0];
      const id = "response";
      return {
        stream: ReadableStream.from([
          { type: "text-start", id },
          {
            type: "text-delta",
            id,
            delta: part.type === "text" ? part.text : "",
          },
          { type: "text-end", id },
          {
            type: "finish",
            usage: result.usage,
            finishReason: result.finishReason,
          },
        ]),
      };
    },
  };
  return provider;
}
