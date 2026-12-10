import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import type {
  ChatEvent,
  ChatEventSender,
} from "../../src/core/types/chat_event.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { buildExecCommandDefinitions } from "../../src/gateway/tools/defs/exec_tool_defs.ts";
import { terminalToolDefinitions } from "../../src/gateway/tools/defs/terminal_defs.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import {
  wrapChatSessionForGateway,
  wrapChatSessionForTidepool,
} from "../../src/gateway/startup/services/chat_session_network.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

Deno.test({
  name:
    "Owner chat uses a persistent PTY across model turns, with PRE and POST vetoes",
  ignore: Deno.build.os !== "linux",
  async fn(t) {
    const registry = createProviderRegistry();
    const engine = createPolicyEngine();
    for (const rule of createDefaultRules()) engine.addRule(rule);
    const normal = createHookRunner(engine);
    const hooks: string[] = [];
    let denied = "";
    let tool = "shell_list";
    let args = {};
    let result = "";
    let conflictingName = "";
    let label: "INTERNAL" | "PUBLIC" = "PUBLIC";
    let visiting = false;
    let visitorRan = false;
    let blockNoticeAt = "";
    let observeAdapterNotice = false;
    const adapterNotice = Promise.withResolvers<void>();
    const adapterMessages: string[] = [];
    let noticeReviewed = Promise.withResolvers<void>();
    registry.register({
      name: "terminal-fixture",
      supportsStreaming: false,
      complete(messages, definitions) {
        const usage = { inputTokens: 1, outputTokens: 1 };
        if (visiting) {
          visitorRan = true;
          assert(
            !definitions?.some((d) =>
              (d as { function?: { name?: string } }).function?.name ===
                "shell_open"
            ),
          );
          return new Promise((resolve) =>
            setTimeout(() =>
              resolve({
                content: "Visitor reply.",
                usage,
                toolCalls: [],
              }), 400)
          );
        }
        const last = messages.at(-1);
        if (last?.role === "tool") {
          result = String(last.content);
          return Promise.resolve({
            content: "Finished.",
            usage,
            toolCalls: [],
          });
        }
        assert(
          definitions?.some((d) =>
            (d as { function?: { name: string } }).function?.name === tool
          ),
        );
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: crypto.randomUUID(),
            function: { name: tool, arguments: JSON.stringify(args) },
          }],
        });
      },
    });
    registry.setDefault("terminal-fixture");
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "owner" as ChannelId,
    });
    const chat = createChatSession({
      session,
      providerRegistry: registry,
      tools: buildExecCommandDefinitions(),
      getSessionTaint: () => label,
      getExtraTools: () =>
        terminalToolDefinitions.filter((t) => t.name === conflictingName),
      enableStreaming: false,
      hookRunner: {
        ...normal,
        evaluateHook(hook, ctx) {
          const name = ctx.input.tool_name ??
            (ctx.input.tool_call as { name?: string })?.name;
          if (
            observeAdapterNotice && hook === "PRE_OUTPUT" &&
            ctx.input.terminal_notice
          ) {
            adapterNotice.resolve();
          }
          if (ctx.input.terminal_notice && hook === blockNoticeAt) {
            assertEquals(ctx.session.taint, "INTERNAL");
            assertEquals(ctx.auditInput?.terminal_notice, true);
            noticeReviewed.resolve();
            return Promise.resolve({
              allowed: false,
              action: "BLOCK",
              ruleId: "test-notices",
              duration: 0,
            });
          }
          if (name === tool) {
            hooks.push(hook + " " + name);
            if (denied === hook) {
              return Promise.resolve({
                allowed: false,
                action: "BLOCK",
                ruleId: "test-terminal-rule",
                duration: 0,
              });
            }
          }
          return normal.evaluateHook(hook, ctx);
        },
      },
    });
    const noSecret = () => Promise.resolve(null);
    const noConfirmation = () => Promise.resolve(false);
    const promptState = {
      session,
      activeSecretPrompt: noSecret,
      activeCredentialPrompt: noSecret,
      activeConfirmPrompt: noConfirmation,
    };
    const tidepool = wrapChatSessionForTidepool(
      chat,
      { value: false },
      promptState,
      noSecret,
      noSecret,
      noConfirmation,
    );
    const gateway = wrapChatSessionForGateway(
      chat,
      promptState,
      noSecret,
      noSecret,
      noConfirmation,
    );
    async function run(
      name: string,
      input: Record<string, unknown>,
      send: ChatEventSender = () => {},
      adapter?: typeof tidepool | typeof gateway,
    ) {
      tool = name;
      args = input;
      result = "";
      hooks.length = 0;
      if (adapter) {
        await withChatSocket(
          adapter,
          true,
          () => true,
          () =>
            adapter.executeAgentTurn(
              "use terminal fixture",
              send,
              new AbortController().signal,
            ),
        );
      } else await chat.executeAgentTurn("use terminal fixture", send);
      assert(hooks.includes("PRE_TOOL_CALL " + name));
      if (denied !== "PRE_TOOL_CALL") {
        assert(hooks.includes("POST_TOOL_RESPONSE " + name));
      }
      return result;
    }
    try {
      await t.step("Tidepool dispatch and reads across turns", async () => {
        const sessionKey = crypto.randomUUID();
        const host = createA2UIHost({ sessionKey, chatSession: tidepool });
        await host.start(0);
        const browser = new WebSocket(
          `ws://127.0.0.1:${host.port}/?key=${sessionKey}`,
        );
        try {
          await new Promise<void>((resolve, reject) => {
            browser.addEventListener("open", () => resolve(), { once: true });
            browser.addEventListener("error", reject, { once: true });
          });
          const browserTurn = async (
            name: string,
            input: Record<string, unknown>,
          ) => {
            tool = name;
            args = input;
            const events: ChatEvent[] = [];
            const finished = Promise.withResolvers<void>();
            const listener = (message: MessageEvent) => {
              const event: ChatEvent | { type: "turn_end" } = JSON.parse(
                message.data,
              );
              if (event.type === "turn_end") finished.resolve();
              else events.push(event);
            };
            browser.addEventListener("message", listener);
            const timeout = setTimeout(
              () => finished.reject(new Error("Tidepool turn did not end")),
              5000,
            );
            try {
              browser.send(JSON.stringify({
                type: "message",
                content: `Run ${name}`,
              }));
              await finished.promise;
              const output = events.find((event) =>
                event.type === "tool_result" && event.name === name
              );
              assert(output?.type === "tool_result", JSON.stringify(events));
              assert(!output.blocked, output.result);
              assertEquals(output.result, result);
              return JSON.parse(output.result);
            } finally {
              clearTimeout(timeout);
              browser.removeEventListener("message", listener);
            }
          };
          const opened = await browserTurn("shell_open", {
            command:
              "printf 'dispatch-start\\n'; sleep 0.3; printf 'dispatch-end\\n'",
            mode: "dispatch",
          });
          assertEquals(opened.dispatched, true);
          assert(typeof opened.session_id === "string");
          const input = { session_id: opened.session_id, since_cursor: 0 };
          const deadline = performance.now() + 5000;
          let read = await browserTurn("shell_read", input);
          while (read.running) {
            assert(performance.now() < deadline, "Terminal did not exit");
            await new Promise((resolve) => setTimeout(resolve, 50));
            read = await browserTurn("shell_read", input);
          }
          assertEquals(read.running, false);
          assertEquals(read.exit_code, 0);
          assertStringIncludes(
            read.output,
            "dispatch-start\r\ndispatch-end\r\n",
          );
          await browserTurn("shell_close", { session_id: opened.session_id });
        } finally {
          browser.close();
          await host.stop();
        }
      });
      denied = "PRE_TOOL_CALL";
      await run("shell_open", { command: "/bin/sh", mode: "hands-free" });
      denied = "";
      const empty = await run("shell_list", {});
      denied = "POST_TOOL_RESPONSE";
      await run("shell_open", { command: "/bin/sh", mode: "hands-free" });
      denied = "";
      assertEquals(await run("shell_list", {}), empty);
      const opened = JSON.parse(
        await run(
          "shell_open",
          { command: "/bin/sh", mode: "hands-free" },
          undefined,
          tidepool,
        ),
      );
      const session_id = opened.session_id;
      assert(typeof session_id === "string");
      assertStringIncludes(
        await run("shell_list", {}, undefined, gateway),
        session_id,
      );
      conflictingName = "shell_send";
      assertStringIncludes(
        await run("shell_send", {
          session_id,
          text: "value=collision",
          submit: true,
          wait: false,
        }),
        "Conflicting terminal registration",
      );
      conflictingName = "";
      denied = "PRE_TOOL_CALL";
      await run("shell_send", {
        session_id,
        text: "value=wrong",
        submit: true,
        wait: false,
      });
      denied = "";
      assertStringIncludes(
        await run("shell_send", {
          session_id,
          text: "printf 'blocked-%s' \"${value-unset}\"",
          submit: true,
          wait: true,
          quiet_ms: 120,
        }),
        "blocked-unset",
      );
      const set = JSON.parse(
        await run("shell_send", {
          session_id,
          text: "value=preserved",
          submit: true,
          wait: true,
          quiet_ms: 120,
        }),
      );
      assertEquals(set.running, true);
      await chat.registerChannel("visitor", {
        adapter: {
          classification: "PUBLIC",
          isOwner: false,
          connect: () => Promise.resolve(),
          disconnect: () => Promise.resolve(),
          send: (msg) => {
            adapterMessages.push(String(msg.content));
            return Promise.resolve();
          },
          onMessage() {},
          status: () => ({ connected: true, channelType: "visitor" }),
        },
        classification: "PUBLIC",
        channelName: "Visitor",
        // The later "Owner turn" message comes from this configured owner.
        ownerSenderId: "owner",
      });
      visiting = true;
      await chat.handleChannelMessage({
        senderId: "visitor",
        sessionId: "visitor-room",
        content: "Visitor turn",
        isOwner: false,
      }, "visitor");
      visiting = false;
      assert(visitorRan);
      label = "INTERNAL";
      const output = await run("shell_send", {
        session_id,
        text: "printf 'value=%s' \"$value\"",
        submit: true,
        wait: true,
        quiet_ms: 120,
      });
      assertStringIncludes(output, "value=preserved");
      denied = "POST_TOOL_RESPONSE";
      const withheld = await run("shell_read", { session_id, since_cursor: 0 });
      assert(!withheld.includes("value=preserved"));
      denied = "";
      assertStringIncludes(
        await run("shell_read", { session_id, since_cursor: 0 }),
        "value=preserved",
      );
      assertStringIncludes(await run("shell_list", {}), session_id);
      assertStringIncludes(
        await run("shell_close", { session_id }),
        session_id,
      );
      assertEquals(await run("shell_list", {}), empty);
      const messages: string[] = [];
      const delivered = Promise.withResolvers<void>();
      const monitor = async () =>
        JSON.parse(
          await run("shell_open", {
            command: "printf 'private-match'; read answer",
            mode: "monitor",
            watch: ["private-match"],
          }, (event) => {
            if (event.type === "notification") {
              messages.push(event.message);
              delivered.resolve();
            }
          }),
        ).session_id;
      const firstMonitor = await monitor();
      const waitFor = async (event: Promise<void>) => {
        const timer = AbortSignal.timeout(3000);
        await Promise.race([
          event,
          new Promise<void>((_, fail) => {
            timer.addEventListener("abort", () => fail(timer.reason), {
              once: true,
            });
          }),
        ]);
      };
      await waitFor(delivered.promise);
      assertEquals(messages.map((m) => JSON.parse(m)), [{
        session_id: firstMonitor,
        kind: "watch",
        watch_index: 0,
      }]);
      await run("shell_close", { session_id: firstMonitor });
      for (
        const hook of ["PRE_TOOL_CALL", "POST_TOOL_RESPONSE", "PRE_OUTPUT"]
      ) {
        blockNoticeAt = hook;
        noticeReviewed = Promise.withResolvers<void>();
        const suppressed = await monitor();
        await waitFor(noticeReviewed.promise);
        await run("shell_close", { session_id: suppressed });
        assertEquals(messages.length, 1);
      }
      blockNoticeAt = "";
      observeAdapterNotice = true;
      tool = "shell_open";
      args = {
        mode: "monitor",
        command: "printf 'adapter-status'; read answer",
        watch: ["adapter-status"],
      };
      await chat.handleChannelMessage({
        senderId: "owner",
        sessionId: "adapter-room",
        content: "Owner turn",
        isOwner: true,
      }, "visitor");
      const adapterSession = JSON.parse(result).session_id;
      await waitFor(adapterNotice.promise);
      await run("shell_close", { session_id: adapterSession });
      assert(adapterMessages.includes("Finished."));
      assert(
        !adapterMessages.some((message) => message.includes(adapterSession)),
      );
      denied = "POST_TOOL_RESPONSE";
      await run("shell_open", {
        command: "printf 'private-match'; read answer",
        mode: "monitor",
        watch: ["private-match"],
      }, (event) => {
        if (event.type === "notification") messages.push(event.message);
      });
      denied = "";
      assertEquals(await run("shell_list", {}), empty);
      assertEquals(messages.length, 1);
      await run("shell_open", { command: "/bin/sh", mode: "hands-free" });
      chat.clear();
      assertEquals(await run("shell_list", {}), empty);
    } finally {
      await chat.closeTerminals?.();
    }
  },
});
