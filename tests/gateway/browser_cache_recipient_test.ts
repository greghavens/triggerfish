import { assert, assertStringIncludes } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createGatewayServer } from "../../src/gateway/server/server.ts";
import { buildBrowserToolDefinitions } from "../../src/tools/browser/executor/tools_defs.ts";

Deno.test("a browser cache page belongs to the exact requesting owner socket even while both sockets stay connected", async () => {
  let action = "browser_localstorage_list";
  let args: Record<string, unknown> = { url: "https://example.test/" };
  let result = "";
  const providers = createProviderRegistry();
  providers.register({
    name: "browser-page-fixture",
    supportsStreaming: false,
    complete(messages) {
      const usage = { inputTokens: 1, outputTokens: 1 };
      const last = messages.at(-1);
      if (last?.role === "tool") {
        result = String(last.content);
        return Promise.resolve({ content: "Finished.", toolCalls: [], usage });
      }
      return Promise.resolve({
        content: "",
        usage,
        toolCalls: [{
          id: crypto.randomUUID(),
          type: "function",
          function: { name: action, arguments: JSON.stringify(args) },
        }],
      });
    },
  });
  providers.setDefault("browser-page-fixture");
  const tail = "ENDPOINT-RESTRICTED-CHUNK";
  const token = crypto.randomUUID();
  const gateway = createGatewayServer({
    token,
    port: 0,
    chatSession: createChatSession({
      session: createSession({
        userId: "owner" as UserId,
        channelId: "cli" as ChannelId,
      }),
      tools: buildBrowserToolDefinitions(),
      enableStreaming: false,
      providerRegistry: providers,
      hookRunner: createHookRunner(createPolicyEngine()),
      toolExecutor: (name, _args, context) => {
        assert(
          name === "browser_localstorage_list" &&
            context?.isBrowserSessionCurrent?.(),
        );
        return Promise.resolve("x".repeat(12_100) + tail);
      },
    }),
  });
  const { port } = await gateway.start();
  const address = "ws://127.0.0.1:" + port + "/chat?token=" + token;
  const first = new WebSocket(address), second = new WebSocket(address);
  const ready = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) return resolve();
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", reject, { once: true });
    });
  const turn = async (socket: WebSocket) => {
    result = "";
    const done = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => done.reject(new Error("Timed out waiting for owner socket.")),
      4000,
    );
    const receive = (event: MessageEvent) => {
      if (JSON.parse(event.data).type === "turn_end") done.resolve();
    };
    socket.addEventListener("message", receive);
    try {
      socket.send(
        JSON.stringify({ type: "message", content: "Read this tool page." }),
      );
      await done.promise;
      return result;
    } finally {
      clearTimeout(timer);
      socket.removeEventListener("message", receive);
    }
  };
  try {
    await Promise.all([ready(first), ready(second)]);
    const initial = await turn(first);
    const id = initial.match(/cache_id="([a-f0-9]+)"/)?.[1];
    assert(id, initial.slice(-180));
    action = "read_more";
    args = { cache_id: id, offset: 12_100 };
    const denied = await turn(second);
    assert(!denied.includes(tail));
    assertStringIncludes(denied, "unavailable");
    assertStringIncludes(await turn(first), tail);
  } finally {
    first.close();
    second.close();
    await gateway.stop();
  }
});
