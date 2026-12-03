import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createGatewayServer } from "../../src/gateway/server/server.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { buildPageCommandDefinitions } from "../../src/tools/browser/executor/page_command_defs.ts";

for (
  const mode of [
    "receive",
    "deny-preview",
    "deny-answer",
    "deny-post",
    "unkeyed",
  ]
) {
  Deno.test(
    "browser annotation uses the initiating owner tool lifecycle: " + mode,
    async () => {
      const registry = createProviderRegistry(),
        hooks = createHookRunner(createPolicyEngine());
      let calls = 0, model = "";
      const name = "browser_show_annotate";
      const image = {
        png: "iVBORfixture",
        width: 100,
        height: 80,
        preview: ".-",
      };
      registry.register({
        name: "fixture",
        supportsStreaming: false,
        complete(messages) {
          const usage = { inputTokens: 1, outputTokens: 1 };
          if (++calls === 1) {
            return Promise.resolve({
              content: "",
              toolCalls: [{
                id: "anno",
                type: "function" as const,
                function: {
                  name,
                  arguments: JSON.stringify({ url: "https://example.com/" }),
                },
              }],
              usage,
            });
          }
          model = JSON.stringify(messages);
          return Promise.resolve({ content: "Done", toolCalls: [], usage });
        },
      });
      registry.setDefault("fixture");
      const observed: string[] = [];
      const chat = createChatSession({
        session: createSession({
          channelId: "cli" as ChannelId,
          userId: "owner" as UserId,
        }),
        tools: buildPageCommandDefinitions().filter((t) => t.name === name),
        enableStreaming: false,
        providerRegistry: registry,
        toolExecutor: async (tool, _args, context) => {
          if (
            tool !== name || !context?.annotateBrowserPage ||
            !context.isBrowserSessionCurrent?.()
          ) return "Unavailable.";
          const received = await context.annotateBrowserPage(image, () => true);
          return received
            ? JSON.stringify({
              note: received[0].note,
              filename: "approved-review.png",
            })
            : "Withheld.";
        },
        hookRunner: {
          ...hooks,
          async evaluateHook(hook, ctx) {
            const content = String(ctx.input.content ?? "");
            const preview = hook === "PRE_OUTPUT" &&
              ctx.input.destination === "owner_chat";
            const reply = hook === "PRE_CONTEXT_INJECTION" &&
              content.includes("owner feedback fixture");
            const call = ctx.input.tool_name === name;
            if (preview || reply || call) observed.push(hook);
            const decision = await hooks.evaluateHook(hook, ctx);
            const deny = mode === "deny-preview" && preview ||
              mode === "deny-answer" && reply ||
              mode === "deny-post" && call && hook === "POST_TOOL_RESPONSE";
            return deny
              ? { ...decision, allowed: false, action: "BLOCK" as const }
              : decision;
          },
        },
      });
      const token = crypto.randomUUID();
      const gateway = createGatewayServer({
        port: 0,
        token: mode === "unkeyed" ? undefined : token,
        chatSession: chat,
      });
      const socket = new WebSocket(
        "ws://127.0.0.1:" + (await gateway.start()).port + "/chat?token=" +
          token,
      );
      try {
        const done = Promise.withResolvers<void>();
        let prompts = 0;
        socket.onmessage = (e) => {
          const evt = JSON.parse(e.data);
          if (evt.type === "owner_question") {
            prompts++;
            assertEquals(evt.annotation, image);
            socket.send(
              JSON.stringify({
                type: "owner_question_reply",
                nonce: evt.nonce,
                answer: "2,3,7,9 | owner feedback fixture",
              }),
            );
          }
          if (evt.type === "turn_end") done.resolve();
        };
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => resolve();
          socket.onerror = reject;
        });
        socket.send(
          JSON.stringify({
            type: "message",
            content: "Review the layout.",
            supportsOwnerQuestions: true,
          }),
        );
        const timer = setTimeout(
          () => done.reject(new Error("Owner review timed out")),
          5000,
        );
        try {
          await done.promise;
        } finally {
          clearTimeout(timer);
        }
        assertEquals(
          prompts,
          ["deny-preview", "unkeyed"].includes(mode) ? 0 : 1,
        );
        if (mode === "receive") {
          assertStringIncludes(model, "approved-review.png");
          assertStringIncludes(model, "owner feedback fixture");
          const pre = observed.indexOf("PRE_TOOL_CALL"),
            output = observed.indexOf("PRE_OUTPUT"),
            input = observed.indexOf("PRE_CONTEXT_INJECTION"),
            post = observed.indexOf("POST_TOOL_RESPONSE");
          assert(
            pre !== -1 && pre < output && output < input && input < post,
            JSON.stringify(observed),
          );
        } else {assert(
            !model.includes("approved-review.png") &&
              !model.includes("owner feedback fixture"),
          );}
      } finally {
        socket.close();
        await gateway.stop();
      }
    },
  );
}
