import { assertEquals } from "@std/assert";
import puppeteer from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { withNonOutputHooks } from "../../src/core/policy/hooks/hook_runner.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { wrapChatSessionForTidepool } from "../../src/gateway/startup/services/chat_session_network.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name:
    "Owner chat preserves approved streaming text before tool calls and on reload",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox", "--disable-gpu"],
    });
    const storage = createMemoryStorage();
    const registry = createProviderRegistry();
    const engine = createPolicyEngine();
    for (const rule of createDefaultRules()) engine.addRule(rule);
    engine.addRule({
      id: "block-fixture-text",
      hook: "PRE_OUTPUT",
      priority: 900,
      conditions: [{
        field: "content",
        operator: "contains",
        value: "Blocked fixture text",
      }],
      action: "BLOCK",
    });
    const hooks = createHookRunner(engine);
    const finish = Promise.withResolvers<void>();
    const modelStalled = Promise.withResolvers<AbortSignal>();
    const releaseStalledModel = Promise.withResolvers<void>();
    let step = 0;
    const first = "I found one result.";
    const second = "I found another result.";
    const final = "The checks are complete.";
    registry.register({
      name: "fixture",
      supportsStreaming: true,
      complete() {
        throw new Error("Fixture must use the streaming provider");
      },
      async *stream(_messages, _tools, options) {
        const index = step++;
        if (index === 4) {
          modelStalled.resolve(options.signal as AbortSignal);
          await releaseStalledModel.promise;
          yield { text: "Late reply from the stopped model.", done: true };
          return;
        }
        if (index === 5) {
          yield { text: "The next request works.", done: true };
          return;
        }
        if (index === 3) {
          await finish.promise;
          yield { text: final, done: true };
          return;
        }
        yield { text: "<think>Private fixture text</think>", done: false };
        yield {
          text: [first, "Blocked fixture text", second][index],
          done: false,
        };
        yield {
          text: "",
          done: true,
          toolCalls: [{
            id: "check-" + index,
            type: "function",
            function: {
              name: "fixture_check",
              arguments: JSON.stringify({ index }),
            },
          }],
        };
      },
    });
    registry.setDefault("fixture");
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "tidepool-fixture" as ChannelId,
    });
    const host = createA2UIHost({
      sessionKey: "stream-fixture",
      chatSession: createChatSession({
        session,
        providerRegistry: registry,
        hookRunner: withNonOutputHooks(hooks, hooks),
        messageStore: createMessageStore(storage),
        tools: [{
          name: "fixture_check",
          description: "Return a fixture check result",
          parameters: {
            index: {
              type: "number",
              required: true,
              description: "Check index",
            },
          },
        }],
        toolExecutor: (name) => {
          assertEquals(name, "fixture_check");
          return Promise.resolve("Check passed.");
        },
      }),
    });
    try {
      await host.start(0);
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(`http://127.0.0.1:${host.port}/?key=stream-fixture`);
      await page.locator("textarea").fill("Run the fixture checks.");
      await page.focus("textarea");
      await page.keyboard.press("Enter");
      const replies = () =>
        page.$$eval(
          ".message.assistant:not(.streaming) .message-content",
          (items) => items.map((item) => item.textContent?.trim()),
        );
      const waitFor = (text: string) =>
        page.waitForFunction(
          (expected) =>
            [...document.querySelectorAll(
              ".message.assistant:not(.streaming) .message-content",
            )]
              .some((item) => item.textContent?.trim() === expected),
          {},
          text,
        );
      await waitFor(second);
      assertEquals(await replies(), [first, second]);
      finish.resolve();
      await waitFor(final);
      assertEquals(await replies(), [first, second, final]);
      await page.reload();
      await waitFor(final);
      assertEquals(await replies(), [first, second, final]);
      await page.locator("textarea").fill("Start a stalled model call.");
      await page.focus("textarea");
      await page.keyboard.press("Enter");
      const signal = await modelStalled.promise;
      const stop = 'button[aria-label="Stop"]';
      await page.locator(stop).click();
      await page.waitForSelector(stop, { hidden: true });
      assertEquals(signal.aborted, true);
      await page.locator("textarea").fill("Start a new request.");
      await page.focus("textarea");
      await page.keyboard.press("Enter");
      await waitFor("The next request works.");
      releaseStalledModel.resolve();
      assertEquals(await replies(), [first, second, final, "The next request works."]);
    } finally {
      finish.resolve();
      releaseStalledModel.resolve();
      await browser.close();
      await host.stop();
      await storage.close();
    }
  },
});

Deno.test({
  name:
    "Tidepool displays live reply text before completion and buffers content-dependent policy checks",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox", "--disable-gpu"],
    });
    try {
      for (const mode of ["allow", "rule", "custom-hook"]) {
        const blocked = mode !== "allow";
        const engine = createPolicyEngine();
        for (const rule of createDefaultRules()) engine.addRule(rule);
        if (mode === "rule") {
          engine.addRule({
            id: "block-whole-answer",
            hook: "PRE_OUTPUT",
            priority: 900,
            conditions: [{
              field: "content",
              operator: "contains",
              value: "The answer is ready.",
            }],
            action: "BLOCK",
            message: "Fixture output denied",
          });
        }
        const hooks = createHookRunner(engine);
        const hookRunner = mode === "custom-hook"
          ? {
            ...hooks,
            async evaluateHook(...args: Parameters<typeof hooks.evaluateHook>) {
              const [hook, context] = args;
              const result = await hooks.evaluateHook(...args);
              return hook === "PRE_OUTPUT" &&
                  context.input.content === "The answer is ready."
                ? { ...result, allowed: false, action: "BLOCK" as const }
                : result;
            },
          }
          : withNonOutputHooks(hooks, hooks);
        const sentFirst = Promise.withResolvers<void>();
        const sendSecond = Promise.withResolvers<void>();
        const sentSecond = Promise.withResolvers<void>();
        const finish = Promise.withResolvers<void>();
        const registry = createProviderRegistry();
        let requests = 0;
        registry.register({
          name: "stream-fixture",
          supportsStreaming: true,
          complete() {
            throw new Error("Fixture must use the streaming provider");
          },
          async *stream() {
            if (++requests === 2) {
              yield { text: "Follow-up received.", done: true };
              return;
            }
            yield { text: "<thi", done: false };
            yield {
              text: "nk>Hidden reasoning</th",
              reasoning: "Separate reasoning",
              done: false,
            };
            yield { text: "ink>The answer", done: false };
            sentFirst.resolve();
            await sendSecond.promise;
            yield { text: " is ready.", done: false };
            sentSecond.resolve();
            await finish.promise;
            yield { text: "", done: true };
          },
        });
        registry.setDefault("stream-fixture");
        const session = createSession({
          userId: "owner" as UserId,
          channelId: "tidepool-fixture" as ChannelId,
        });
        const state = {
          session,
          activeSecretPrompt: () => Promise.resolve(null),
          activeCredentialPrompt: () => Promise.resolve(null),
          activeConfirmPrompt: () => Promise.resolve(false),
        };
        const chatSession = wrapChatSessionForTidepool(
          createChatSession({
            session,
            providerRegistry: registry,
            hookRunner,
          }),
          { value: false },
          state,
          state.activeSecretPrompt,
          state.activeCredentialPrompt,
          state.activeConfirmPrompt,
        );
        const sessionKey = crypto.randomUUID();
        const host = createA2UIHost({
          sessionKey,
          chatSession,
        });
        const page = await browser.newPage();
        try {
          await host.start(0);
          page.setDefaultTimeout(5000);
          await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
          await page.waitForFunction(() =>
            document.querySelector(".gateway-status")?.textContent?.trim() ===
              "Gateway connected"
          );
          await page.type(
            'textarea[placeholder="Send a message..."]',
            "Start fixture",
          );
          await page.keyboard.press("Enter");
          await sentFirst.promise;
          if (blocked) {
            assertEquals(await page.$(".message.streaming"), null);
          } else {
            await page.waitForFunction(() =>
              document.querySelector(".message.streaming")?.textContent
                ?.trim() ===
                "The answer"
            );
          }
          if (!blocked) {
            await page.keyboard.press("Enter");
            await page.type("textarea", "And a follow-up.");
            await page.keyboard.press("Enter");
            await page.waitForFunction(() => document.body.textContent?.includes("1 message queued"));
            assertEquals(requests, 1);
          }
          sendSecond.resolve();
          await sentSecond.promise;
          if (blocked) {
            assertEquals(await page.$(".message.streaming"), null);
          } else {
            await page.waitForFunction(() =>
              document.querySelector(".message.streaming")?.textContent
                ?.trim() ===
                "The answer is ready."
            );
            assertEquals(
              await page.$(".message.assistant:not(.streaming)"),
              null,
            );
          }
          finish.resolve();
          await page.waitForSelector(
            blocked ? ".message.error" : ".message.assistant:not(.streaming)",
          );
          if (!blocked) await page.waitForFunction(() => document.body.textContent?.includes("Follow-up received."));
          assertEquals(await page.$(".message.streaming"), null);
          assertEquals(
            await page.$$eval(
              ".message.assistant .message-content",
              (nodes) => nodes.map((node) => node.textContent?.trim()),
            ),
            blocked ? [] : ["The answer is ready.", "Follow-up received."],
          );
        } finally {
          sendSecond.resolve();
          finish.resolve();
          await page.close();
          await host.stop();
        }
      }
    } finally {
      await browser.close();
    }
  },
});
