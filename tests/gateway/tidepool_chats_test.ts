import { assert, assertEquals, assertRejects } from "@std/assert";
import puppeteer from "puppeteer-core";
import { dispatchSecurityEnforcedToolCall } from "../../src/agent/dispatch/security_pipeline.ts";
import { ProviderHttpError } from "../../src/agent/providers/retry.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { namedConversations } from "../../src/core/named_records.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { configureChatIntake } from "../../src/core/security/chat_intake.ts";
import { createPathClassifier } from "../../src/core/security/path_classification.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import type { LlmStreamChunk } from "../../src/core/types/llm.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import {
  namedConversationSessionId,
  persistNamedTurnFloor,
  readNamedConversationContext,
} from "../../src/gateway/named_conversation_turns.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { createTriggerStore } from "../../src/scheduler/triggers/store.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test("a recursive search records its classified file before requesting the next authorization", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(root + "/private.txt", "");
    const levels: string[] = [];
    let deniedAfterStop = false;
    const cancel = new AbortController();
    const session = createSession({ userId: "owner" as UserId, channelId: "test" as ChannelId });
    await dispatchSecurityEnforcedToolCall(
      { name: "search_files", args: { path: ".", pattern: "*.txt" } },
      {
        providerRegistry: createProviderRegistry(),
        hookRunner: { evaluateHook: () => Promise.resolve({ allowed: true, action: "ALLOW", ruleId: null, duration: 0 }) },
        isOwnerSession: () => true, getWorkspacePath: () => root,
        pathClassifier: createPathClassifier({ defaultClassification: "PUBLIC", paths: new Map([[root + "/private.txt", "RESTRICTED"]]) }),
        recordToolAccess: level => levels.push(level),
      }, session, async (_name, _args, context) => {
        const authorize = context?.authorizeRecursiveSearchFile;
        assert(authorize);
        assertEquals((await authorize("private.txt"))?.classification, "RESTRICTED");
        assertEquals(levels, ["RESTRICTED"]);
        cancel.abort();
        deniedAfterStop = await authorize("second.txt") === null;
        return "Stopped between files";
      }, undefined, cancel.signal,
    );
    assertEquals(levels, ["RESTRICTED"]);
    assert(deniedAfterStop);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a named turn reads its escalated classification after a stalled or failed floor write", async () => {
  const backing = createMemoryStorage();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const id = crypto.randomUUID();
  const key = "tidepool:context-floor:" + id;
  let attempts = 0;
  const storage = {
    ...backing,
    compareAndSet: undefined,
    async set(key: string, value: string) {
      if (++attempts === 1) {
        started.resolve();
        await release.promise;
        throw Error("Temporary storage failure");
      }
      await backing.set(key, value);
    },
  };
  const write = persistNamedTurnFloor(storage, key, "CONFIDENTIAL");
  await started.promise;
  const higher = persistNamedTurnFloor(storage, key, "RESTRICTED");
  const failures = Promise.all([write, higher].map(task =>
    assertRejects(() => task, Error, "Temporary storage failure")
  ));
  release.resolve();
  await failures;
  assertEquals((await readNamedConversationContext(storage, id)).taint, "RESTRICTED");
  assertEquals(await backing.get(key), "RESTRICTED");
  await persistNamedTurnFloor(storage, key, "INTERNAL");
  await persistNamedTurnFloor(backing, key, "CONFIDENTIAL");
  assertEquals(await backing.get(key), "RESTRICTED");
});

Deno.test("named Tidepool chat reads, adds and removes individual entries in TRIGGER.md", async () => {
  const root = await Deno.makeTempDir();
  const storage = createMemoryStorage();
  const triggerPath = root + "/TRIGGER.md";
  const existing = "- Check the synthetic shipment ledger.";
  const addition = "Check the inventory receipt total.";
  const registry = createProviderRegistry();
  const config: TriggerFishConfig = {
    models: {
      primary: { provider: "openai", model: "fixture-model" },
      providers: { openai: { apiKey: "fixture" } },
    },
    channels: {},
    classification: { mode: "personal" },
  };
  const steps = [
    { message: "Do we have any triggers configured?", action: "status" },
    { message: "Show the trigger file.", action: "view" },
    {
      message: "Add a trigger: " + addition,
      action: "create",
      instructions: "Model-generated replacement.",
    },
    { message: "Add a trigger: " + addition, action: "create", instructions: addition },
    { message: "Add a trigger: " + addition, action: "create", instructions: addition },
    { message: "Remove the inventory trigger.", action: "remove", instructions: addition },
    { message: "Remove the shipment trigger.", action: "remove", instructions: existing },
  ];
  try {
    await Deno.writeTextFile(triggerPath, existing + "\n");
    await createTriggerStore(storage).save({
      id: crypto.randomUUID(),
      source: "trigger",
      firedAt: "2026-12-04T13:20:10.480Z",
      classification: "PUBLIC",
      message: "Receipt check failed with 401.",
    });
    const replies: string[] = [];
    registry.register({
      name: "fixture",
      supportsStreaming: false,
      complete(prompt, tools) {
        const last = prompt.at(-1);
        const usage = { inputTokens: 1, outputTokens: 1 };
        if (last?.role === "tool") {
          replies.push(String(last.content));
          return Promise.resolve({ content: "Done.", toolCalls: [], usage });
        }
        const schemas = JSON.stringify(tools);
        assert(schemas.includes('"name":"trigger_manage"'));
        assert(!schemas.includes('"name":"workflow_list"'));
        const { action, instructions } = steps[replies.length];
        return Promise.resolve({
          content: "",
          toolCalls: [{
            id: crypto.randomUUID(),
            type: "function" as const,
            function: {
              name: "trigger_manage",
              arguments: JSON.stringify({ action, instructions }),
            },
          }],
          usage,
        });
      },
    });
    registry.setDefault("fixture");
    const factory = createOrchestratorFactory(config, root, undefined, storage);
    const id = crypto.randomUUID();
    for (const [index, { message }] of steps.entries()) {
      const runtime = await factory.create("tidepool:" + id, {
        ownerChat: {
          id,
          message,
          taint: "INTERNAL",
          providerRegistry: registry,
          isCurrent: () => true,
          onEvent: () => {},
        },
      });
      assert((await runtime.orchestrator.executeAgentTurn({
        session: runtime.session,
        targetClassification: "RESTRICTED",
        message,
      })).ok);
      const file = await Deno.readTextFile(triggerPath);
      if (index < 3) assertEquals(file, existing + "\n");
      if (index === 3 || index === 4) {
        assertEquals(file, existing + "\n\n" + addition + "\n");
      }
      if (index === 5) assertEquals(file.trim(), existing);
      if (index === 6) assertEquals(file, "");
    }
    const status = JSON.parse(replies[0]);
    assertEquals(status.enabled, true);
    assertEquals(status.intervalMinutes, 30);
    assertEquals(status.fileConfigured, true);
    assertEquals(status.lastRun.messagePreview, "Receipt check failed with 401.");
    assertEquals(JSON.parse(replies[1]).instructions, existing + "\n");
    assert(replies[2].startsWith("Error:"));
    assert(replies[3].startsWith("Added"));
    assert(replies[4].includes("already present"));
    assert(replies[5].startsWith("Removed"));
  } finally {
    await storage.close();
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test({
  name:
    "Tidepool runs five independent chats, keeps closed tabs running, and reopens named history",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    const messages = createMessageStore(storage);
    const registry = createProviderRegistry();
    const jobs = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"];
    const largePrompt = "Beta\n" + "Synthetic ledger entry.\n".repeat(4000) +
      "END-BETA";
    const release = new Map(
      jobs.map((job) => [job, Promise.withResolvers<void>()]),
    );
    const working = new Map<string, string>();
    const pastedImage = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAMCAIAAADkharWAAAAFUlEQVR4nGMQ2ZNCEmIY1TCqATsCAB/T5wGogQsWAAAAAElFTkSuQmCC";
    let providerCalls = 0;
    const allowTitles = Promise.withResolvers<void>();
    registry.register({
      name: "fixture",
      model: "fixture-model",
      supportsStreaming: true,
      async complete(prompt, tools, options) {
        if (String(prompt[0].content).includes("Name this chat")) {
          const job = JSON.parse(String(prompt[1].content)).openingMessage.split("\n")[0];
          assert(working.has(job));
          assertEquals(tools, []);
          assertEquals(options.requestPurpose, "chat-title");
          assertEquals(options.sessionId, working.get(job));
          providerCalls++;
          await allowTitles.promise;
          return { content: job + " project", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
        }
        assert(
          JSON.stringify(prompt).includes("You are a conversation summarizer."),
        );
        providerCalls++;
        return Promise.resolve({
          content: "Epsilon checkpoint.",
          toolCalls: [],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
      async *stream(prompt, tools, options): AsyncIterable<LlmStreamChunk> {
        providerCalls++;
        const content = prompt.findLast(({ role }) => role === "user")?.content;
        if (JSON.stringify(content).includes("The lilac schedule calls for eleven samples.")) {
          assert(JSON.stringify(content).includes("The teal schedule calls for ninety samples."));
          yield {text: "Both document texts received.", done: true};
          return;
        }
        if (Array.isArray(content)) {
          if (content.some((block) => block.type === "text" && block.text.includes("pond-notes.txt"))) {
            assert(content.some((block) => block.type === "text" && block.text.includes("Blue heron count: 19")));
            assert(content.some((block) => block.type === "image" && block.source.data === pastedImage));
            assert(!content.some((block) => block.type === "file"));
            yield { text: "Both attachments received.", done: true };
            return;
          }
          assertEquals(content, [{
            type: "image",
            source: { type: "base64", media_type: "image/png", data: pastedImage },
          }]);
          yield { text: "Pasted image received.", done: true };
          return;
        }
        assert(typeof content === "string");
        if (content === "Image follow-up") {
          assert(prompt.some((message) => Array.isArray(message.content) &&
            message.content.some((block) => block.type === "image" &&
              block.source.data === pastedImage)));
          yield { text: "Image was restored in the next turn.", done: true };
          return;
        }
        if (content === "Show the equation") {
          assertEquals(options.modelUsageClassification, "PUBLIC");
          assert(!JSON.stringify(prompt).includes("Saved history only."));
          yield {
            text: String.raw`Inline \(x^2\) and $y_1$.

\[
V_{k+1}(s) = \max_a \sum_{s'} P(s' \mid s,a) [R(s,a,s') + \gamma V_k(s')]
\]

$$\frac{1}{2}$$

Prices: $5 and $10. Literal: \`$z$\`.`.replaceAll("\\`", "`"),
            done: true,
          };
          return;
        }
        const input = content.split("\n", 1)[0];
        if (input === "Keep this draft" || input === "First jailed turn" || input === "Second jailed turn") {
          yield { text: input + " received.", done: true };
          return;
        }
        if (input === "Rate limit fixture") {
          throw new ProviderHttpError("internal diagnostic", 429, "ARC reached its routing rate limit. Try again in 7 seconds.", 7);
        }
        if (input === "Recovery fixture") {
          yield { text: "Recovered after throttling.", done: true };
          return;
        }
        if (input === "Continue Epsilon") {
          const instructions = String(prompt[0].content);
          assert(instructions.includes('{"command":"cat notes.txt","cwd":"."}'));
          assert(instructions.includes('{"command":"cat notes.txt","cwd":"reports"}'));
          yield { text: "Epsilon follow-up received.", done: true };
          return;
        }
        assert(release.has(input));
        if (input === "Beta") assertEquals(content, largePrompt);
        const schemas = JSON.stringify(tools);
        assert(!schemas.includes('"name":"name_chat"'));
        assert(schemas.includes('"name":"search_tools"'));
        assert(schemas.includes('"name":"write_file"'));
        assert(!schemas.includes('"name":"workflow_history"'));
        working.set(input, String(options.sessionId));
        yield { text: `${input} started. `, done: false };
        const signal = options.signal as AbortSignal | undefined;
        if (input === "Delta") {
          await release.get(input)!.promise;
          yield { text: "Delta finished.", done: true };
          return;
        }
        await Promise.race([
          release.get(input)!.promise,
          new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true })
          ),
        ]);
        if (!signal?.aborted) yield { text: `${input} finished.`, done: true };
      },
    });
    registry.setDefault("fixture");
    const sessionKey = crypto.randomUUID();
    const owner = createSession({
      userId: "owner" as UserId,
      channelId: "owner-fixture" as ChannelId,
    });
    await messages.append({
      session_id: owner.id,
      role: "assistant",
      content: "Main history only.",
      classification: "PUBLIC",
    });
    const legacy = crypto.randomUUID();
    namedConversations(root).apply(crypto.randomUUID(), [{
      id: legacy,
      expectedVersion: 0,
      name: "Saved conversation",
    }]);
    await messages.append({
      session_id: namedConversationSessionId(legacy),
      role: "assistant",
      content: "Saved history only.",
      classification: "RESTRICTED",
    });
    await messages.append({
      session_id: namedConversationSessionId(legacy),
      role: "tool_call",
      tool_name: "edit_file",
      content: "Edited src/saved.ts (20 bytes written)",
      classification: "RESTRICTED",
    });
    await storage.set("tidepool:context-floor:" + legacy, "RESTRICTED");
    const host = createA2UIHost({
      sessionKey,
      chatSession: createChatSession({
        session: owner,
        providerRegistry: registry,
        hookRunner: createHookRunner(createPolicyEngine()),
        messageStore: messages,
      }),
    });
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "openai", model: "fixture-model" },
        providers: { openai: { apiKey: "fixture" } },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const followups: string[] = [];
    registerTidepoolChats({
      sentinelChat: {
        sentinelSnapshotPath: root + "/snapshot.json",
        createSentinelAgent: () => ({
          async execute(text, send) {
            followups.push(String(text));
            send({
              type: "response",
              text: "Reviewing the saved payments evidence.",
              taint: "INTERNAL",
            });
          },
          clear() {},
        }),
      },
      storage,
      host,
      baseDir: root,
      messages,
      registry,
      hookRunner: createHookRunner(createPolicyEngine()),
      mainModel: () => "fixture/fixture-model",
      factory: createOrchestratorFactory(config, root, undefined, storage),
    });
    let browser;
    try {
      await host.start(0);
      browser = await puppeteer.launch({
        executablePath,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      // Older clients can still post commands as raw messages. They must never start inference.
      const socket = new WebSocket(
        `ws://127.0.0.1:${host.port}/?key=${sessionKey}`,
      );
      try {
        await new Promise((resolve, reject) => {
          socket.onopen = resolve;
          socket.onerror = reject;
        });
        const request = async (action: string, content?: string) => {
          const requestId = crypto.randomUUID();
          const reply = Promise.withResolvers<Record<string, unknown>>();
          const receive = (event: MessageEvent) => {
            const data = JSON.parse(event.data);
            if (data.requestId === requestId) reply.resolve(data);
          };
          const timer = setTimeout(
            () => reply.reject(new Error("No command acknowledgement")),
            3000,
          );
          socket.addEventListener("message", receive);
          try {
            socket.send(
              JSON.stringify({
                topic: "chats",
                action,
                content,
                requestId,
                chatId: legacy,
              }),
            );
            return await reply.promise;
          } finally {
            clearTimeout(timer);
            socket.removeEventListener("message", receive);
          }
        };
        assertEquals((await request("open")).type, "opened");
        for (const text of ["/sentinel", "/unknown", "/"]) {
          assertEquals((await request("message", text)).type, "error");
        }
        assertEquals(providerCalls, 0);
      } finally {
        socket.close();
      }
      const content = ".chat-panel .message-list";
      const history = ".chat-history";
      const waitText = (selector: string, text: string) =>
        page.waitForFunction(
          (selector, text) =>
            document.querySelector(selector)?.textContent?.includes(text),
          {},
          selector,
          text,
        );
      await waitText(content, "Main history only.");
      assertEquals(await page.$('.session-panel button[title="src/saved.ts"]'), null);
      await page.locator(`${history} ::-p-text(Saved conversation)`).click();
      await waitText(content, "Saved history only.");
      await page.waitForSelector('.session-panel button[title="src/saved.ts"]');
      assertEquals(
        await page.$eval(
          content,
          (node) => node.textContent?.includes("Main history only."),
        ),
        false,
      );
      async function command(text: string) {
        await page.type(".input-bar textarea", text);
        await page.keyboard.press("Enter");
      }
      async function closeControls() {
        await page.locator(".model-picker ::-p-text(Close)").click();
        await page.waitForSelector(".model-picker", { hidden: true });
      }
      for (
        const [name, screen] of [
          ["/status", "health"],
          ["/cron", "workflows"],
          ["/skill", "tools"],
          ["/approve", "tools"],
          ["/deny", "tools"],
          ["/approvals", "tools"],
          ["/sentinel-agent", "sentinel"],
          ["/sentinel-traffic", "sentinel"],
          ["/sentinel-recheck", "sentinel"],
          ["/sentinel-retest", "sentinel"],
        ]
      ) {
        await command(name);
        await page.waitForFunction(
          (hash) => location.hash === hash,
          {},
          "#" + screen,
        );
        if (name === "/skill") {
          assertEquals(
            await page.$eval(
              "input[type=search]",
              (el) => (el as HTMLInputElement).value,
            ),
            "skill",
          );
        }
        await page.click('nav button[title="Chats"]');
        await waitText(content, "Saved history only.");
      }
      for (
        const [name, selector] of [
          ["/connect", ".wizard"],
          ["/models", '[aria-label="Models"]'],
          ["/model", '[aria-label="Models"]'],
          ["/help", '[aria-label="Chat commands"]'],
          ["/unknown-command", '[aria-label="Chat commands"]'],
        ]
      ) {
        await command(name);
        await page.waitForSelector(".model-picker " + selector);
        await closeControls();
      }
      for (const name of ["/btw", "/goal"]) {
        await command(name);
        await waitText(".model-picker", "Continue in Owner chat");
        await closeControls();
      }
      await command("/bumpers");
      await waitText(content, "disabled for this chat");
      assertEquals(await storage.get("tidepool:bumpers:" + legacy), "false");
      assertEquals(await storage.get("prefs:owner:bumpers_default"), null);
      await command("/bumpers");
      await waitText(content, "enabled for this chat");
      assertEquals(await storage.get("tidepool:bumpers:" + legacy), "true");
      for (
        const [name, label] of [
          ["/conversation", "Named conversation"],
          ["/agent-profile", "Agent profiles"],
          ["/recover", "Recover an execution"],
          ["/recover-team", "Recover an execution"],
          ["/recover-subagent", "Recover an execution"],
        ]
      ) {
        await command(name);
        await page.waitForSelector(`.model-picker [aria-label="${label}"]`);
        assertEquals(
          await page.$eval(
            "[role=tab][aria-selected=true]",
            (el) => el.getAttribute("data-chat"),
          ),
          "owner",
        );
        await closeControls();
        await page.click(`[role=tab][data-chat="${legacy}"]`);
      }
      await command("/compact");
      await waitText(content, "No conversation summary");
      await page.reload();
      await waitText(content, "Saved history only.");
      for (const [index, job] of jobs.entries()) {
        await page.click(".new-chat");
        await page.waitForFunction(
          (count) => document.querySelectorAll("[role=tab]").length === count,
          {},
          index + 3,
        );
        await page.waitForFunction(() =>
          document.querySelector('[role="tab"][aria-selected="true"]')
            ?.textContent?.trim() === "New chat"
        );
        await page.waitForSelector('.thread-panel .taint-badge[data-level="PUBLIC"]');
        const newId = await page.$eval('[role=tab][aria-selected="true"]', tab => tab.getAttribute("data-chat")!);
        assertEquals(await storage.get("tidepool:context-floor:" + newId), "PUBLIC");
        await page.waitForSelector(".chat-panel button.send-btn");
        // Wait until the new chat subscription has loaded before the first send.
        await page.waitForFunction(() =>
          !!document.querySelector(".thread-panel .provider-name")?.textContent
        );
        if (index === 0) {
          await command("/sentinel");
          await waitText(
            content,
            "What would you like Sentinel to assess or review?",
          );
          await page.waitForSelector(
            '.thread-panel textarea[placeholder="Ask Sentinel…"]',
          );
          assertEquals(await page.$(".sentinel-screen"), null);
          await page.click("[role=tab][data-chat=owner]");
          await waitText(content, "Main history only.");
          assertEquals(await page.$(".mode-status"), null);
          await page.locator("[role=tab] ::-p-text(New chat)").click();
          await page.waitForSelector(".thread-panel .mode-status");
          await command("start an assessment");
          await waitText(content, "Which service or asset");
          await command("Review my saved payments evidence.");
          await waitText(content, "Start an assessment with this goal?");
          await command("cancel");
          await waitText(content, "Assessment request cancelled.");
          await command("What is mitigation coverage?");
          await waitText(content, "Reviewing the saved payments evidence.");
          assertEquals(followups, ["What is mitigation coverage?"]);
          await command("/sentinel status");
          await waitText(content, "Sentinel mode is on.");
          await command("/sentinel");
          await waitText(content, "Sentinel mode is off.");
          assertEquals(await page.$(".mode-status"), null);
          assertEquals(
            await page.$eval(
              ".chat-tab.active .tab-name",
              (el) => el.textContent,
            ),
            "New chat",
          );
          assertEquals(providerCalls, 0);
        }
        const input = await page.waitForSelector(".chat-panel textarea");
        await input!.focus();
        await input!.evaluate((textarea, message) => {
          textarea.value = message;
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        }, job === "Beta" ? largePrompt : job);
        await page.keyboard.press("Enter");
        await waitText(".chat-panel .message.streaming", `${job} started.`);
      }
      await page.type(".chat-panel textarea", "Continue Epsilon");
      await page.keyboard.press("Enter");
      await waitText(content, "1 message queued");
      assertEquals(working.size, 5);
      assertEquals(await page.$('button[aria-label="Close Epsilon project"]'), null);
      allowTitles.resolve();
      await page.waitForSelector('button[aria-label="Close Epsilon project"]');
      assertEquals(new Set(working.values()).size, 5);
      await page.click('button[aria-label="Close Epsilon project"]');
      assertEquals(
        await page.$('button[aria-label="Close Epsilon project"]'),
        null,
      );
      await page.click("[role=tab][data-chat=owner]");
      await waitText(content, "Main history only.");
      await page.evaluate(() => {
        Object.defineProperty(globalThis, "__TAURI__", {
          configurable: true,
          value: { core: { invoke: () => Promise.resolve(undefined) } },
        });
      });
      await page.locator(`${history} ::-p-text(Delta project)`).click();
      const stop = 'button[aria-label="Stop"]:enabled';
      await page.waitForSelector(stop, { visible: true });
      await page.type(".chat-panel textarea", "Keep this draft");
      await page.waitForSelector('button[aria-label="Queue message"]:enabled');
      await page.waitForSelector(stop, { visible: true });
      const wide = page.viewport();
      await page.setViewport({ width: 580, height: 850 });
      await page.evaluate(() => {
        dispatchEvent(new CustomEvent("tidepool-native-file-drop", {
          detail: { phase: "start", id: 17 },
        }));
      });
      await page.waitForSelector('button[aria-label="Queue message"]:disabled');
      const interrupt = await page.waitForSelector(stop, { visible: true });
      await interrupt!.focus();
      await page.keyboard.press("Enter");
      await page.waitForSelector('button[aria-label="Stop"]', { hidden: true });
      assertEquals(
        await page.$eval(".chat-panel textarea", (input) => input.value),
        "Keep this draft",
      );
      await page.evaluate(() => {
        dispatchEvent(new CustomEvent("tidepool-native-file-drop", {
          detail: { phase: "finish", id: 17 },
        }));
        Reflect.deleteProperty(globalThis, "__TAURI__");
      });
      await page.waitForSelector('button[aria-label="Send"]:enabled');
      // Send while the old provider is still blocked. It ignores abort until
      // released below, so the watchdog must let the saved follow-up proceed.
      await page.click('button[aria-label="Send"]:enabled');
      await waitText(content, "Keep this draft received.");
      if (wide) await page.setViewport(wide);
      for (const gate of release.values()) gate.resolve();
      await page.locator(`${history} ::-p-text(Epsilon project)`).click();
      await waitText(content, "Epsilon finished.");
      await waitText(content, "Epsilon follow-up received.");
      assertEquals(
        await page.$eval(
          content,
          (node) => node.textContent?.includes("Delta finished."),
        ),
        false,
      );
      await page.reload();
      await waitText(content, "Epsilon finished.");
      await waitText(content, "Epsilon follow-up received.");
      await command("Rate limit fixture");
      await waitText(".thread-panel .message.error", "Try again in 7 seconds.");
      await page.waitForSelector('button[title="Send"]');
      await command("Recovery fixture");
      await waitText(content, "Recovered after throttling.");
      await page.waitForSelector('button[title="Send"]');
      const visibleReplies = await page.$$eval(".thread-panel .message.assistant, .thread-panel .message.error", (nodes) => nodes.map((node) => node.textContent));
      assert(visibleReplies.at(-1)?.includes("Recovered after throttling."));
      assertEquals(visibleReplies.filter((text) => text?.includes("Try again in 7 seconds.")).length, 1);
      assert(!visibleReplies.some((text) => text?.includes("internal diagnostic")));
      const jailId = await page.$eval('[role=tab][aria-selected="true"]', tab => tab.getAttribute("data-chat")!);
      const observer = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${sessionKey}`);
      function observe(type: string) {
        const reply = Promise.withResolvers<Record<string, unknown>>();
        const timeout = setTimeout(() => reply.reject(Error("Missing " + type)), 10_000);
        function receive({ data }: MessageEvent) {
          const event = JSON.parse(data);
          if (event.type === type) reply.resolve(event);
        }
        observer.addEventListener("message", receive);
        return reply.promise.finally(() => {
          clearTimeout(timeout);
          observer.removeEventListener("message", receive);
        });
      }
      try {
        const opened = observe("opened");
        observer.onopen = () => observer.send(JSON.stringify({topic: "chats", chatId: jailId, action: "open"}));
        assertEquals((await opened).jailed, false);
        await command("/jail");
        await waitText(content, "Created content stays in memory");
        for (const prompt of ["First jailed turn", "Second jailed turn"]) {
          await command(prompt);
          await waitText(content, prompt + " received.");
          await page.waitForSelector('button[title="Send"]');
        }
        await waitText(content, "First jailed turn received.");
        const [boundary] = await Promise.all([
          observe("history_edited"),
          page.click('button[aria-label="Delete last response"]'),
        ]);
        assertEquals(typeof boundary.throughSequence, "number");
        assertEquals(boundary.messages, undefined);
        await page.waitForFunction(() => !document.querySelector(".thread-panel .message-list")?.textContent?.includes("Second jailed turn received."));
        await waitText(content, "First jailed turn received.");
      } finally {
        observer.close();
      }
      await command("/jail");
      await waitText(content, "Created content can reach disk again.");
      await command("/compact");
      await waitText(content, "into a summary.");
      const checkpoint = (await messages.loadActive(working.get("Epsilon")!))
        .find((r) => r.role === "compaction_summary");
      assert(checkpoint?.content.includes("Epsilon checkpoint."));
      await page.locator(`${history} ::-p-text(Owner chat)`).click();
      await waitText(content, "Main history only.");
      assertEquals(
        await page.$eval(
          content,
          (node) => node.textContent?.includes("Epsilon finished."),
        ),
        false,
      );
      await page.click(`[role=tab][data-chat="${legacy}"]`);
      await waitText(content, "Saved history only.");
      await page.waitForSelector('.thread-panel .taint-badge[data-level="RESTRICTED"]');
      const callsBeforeClear = providerCalls;
      await command("/clear");
      await page.waitForFunction(() =>
        !document.querySelector(".message-list .message")
      );
      await page.waitForSelector('.thread-panel .taint-badge[data-level="PUBLIC"]');
      await page.reload();
      await page.waitForSelector('.thread-panel .taint-badge[data-level="PUBLIC"]');
      await page.waitForSelector(".thread-panel .session-panel", {visible: true});
      assertEquals(await page.$('.session-panel button[title="src/saved.ts"]'), null);
      const context = await readNamedConversationContext(storage, legacy);
      assert(context.sessionId !== namedConversationSessionId(legacy));
      assertEquals(
        (await messages.loadActive(context.sessionId)).length,
        0,
      );
      assertEquals(
        (await messages.export(namedConversationSessionId(legacy))).map(record => record.content),
        ["Saved history only.", "Edited src/saved.ts (20 bytes written)"],
      );
      assertEquals((await messages.loadActive(owner.id)).length, 1);
      assertEquals(providerCalls, callsBeforeClear);
      await command("Show the equation");
      const equation = await page.waitForSelector(".thread-panel .message.assistant:not(.streaming) .message-content");
      assert((await equation!.evaluate((node) => node.textContent))?.includes("Prices: $5 and $10. Literal:"));
      assertEquals(
        await page.$$eval(".thread-panel .message-content math", (nodes) =>
          nodes.map((node) => node.getAttribute("display"))),
        [null, null, "block", "block"],
      );
      assertEquals(
        await page.$eval(".thread-panel .message-content code", (node) => node.textContent),
        "$z$",
      );
      await page.waitForSelector('button[title="Send"]');
      configureChatIntake(config, root);
      const dialog = '[role="dialog"][aria-label="Input classification"]';
      const originalViewport = page.viewport();
      for (const width of [390, 1600]) {
        await page.setViewport({width,height:850});
        await page.$eval(".input-bar textarea", (textarea) => {
          // Drop one approval request and shorten only its client-side deadline.
          const send = WebSocket.prototype.send, timer = window.setTimeout;
          WebSocket.prototype.send = function(data) {
            if (typeof data === "string" && JSON.parse(data).action === "clipboard") {
              WebSocket.prototype.send = send;
              window.setTimeout = timer;
              return;
            }
            send.call(this, data);
          };
          window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => timer(fn, ms === 125_000 ? 25 : ms, ...args)) as typeof timer;
          const clipboardData = new DataTransfer();
          clipboardData.setData("text/plain", "never admitted");
          textarea.focus();
          textarea.dispatchEvent(new ClipboardEvent("paste", {bubbles:true,cancelable:true,clipboardData}));
        });
        await waitText('.chat-panel [role="alert"]', "Clipboard approval expired");
        assertEquals(await page.$eval(".input-bar textarea", node => node.value), "");
        await page.$eval(".input-bar textarea", (textarea) => {
          const clipboardData = new DataTransfer();
          clipboardData.items.add(new File(["document"], "copied.pdf", {type: "application/pdf"}));
          textarea.dispatchEvent(new ClipboardEvent("paste", {bubbles: true, cancelable: true, clipboardData}));
        });
        await waitText(dialog, "from PUBLIC to CONFIDENTIAL");
        assertEquals(await page.$(".draft-previews"), null);
        await page.focus(dialog + ' input[type="checkbox"]');
        await page.keyboard.press("Space");
        await page.keyboard.press("Escape");
        await page.waitForSelector(dialog, {hidden: true});
        assertEquals((await readNamedConversationContext(storage, legacy)).taint, "PUBLIC");
      }
      if (originalViewport) await page.setViewport(originalViewport);
      await page.$eval(".input-bar textarea", (textarea, encoded) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(
          [Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))],
          "pasted.png",
          { type: "image/png" },
        ));
        textarea.focus();
        textarea.dispatchEvent(new ClipboardEvent("paste", {
          bubbles: true, cancelable: true, clipboardData: transfer,
        }));
      }, pastedImage);
      await waitText(dialog, "from PUBLIC to INTERNAL");
      await page.locator(dialog + " button::-p-text(OK)").click();
      await page.waitForSelector('.thread-panel .taint-badge[data-level="INTERNAL"]');
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>(".draft .attachment-thumbnail")?.naturalWidth);
      assertEquals(await page.$eval(".draft .attachment-thumbnail", (image) => {
        const style = getComputedStyle(image);
        return [style.width, style.height, style.borderWidth, style.borderRadius];
      }), ["122px", "122px", "1px", "8px"]);
      await page.keyboard.press("Enter");
      await waitText(content, "Pasted image received.");
      const thumbnail = await page.waitForSelector(".user-wrap > .attachment-row .attachment-thumbnail");
      assert(thumbnail);
      assertEquals(await thumbnail.evaluate((image) => {
        const style = getComputedStyle(image);
        return {
          box: [style.width, style.height, style.borderWidth, style.borderRadius],
          aboveBubble: !image.closest(".message"),
          hasAttachmentLabel: image.parentElement?.textContent?.includes("Image attached"),
        };
      }), { box: ["80px", "80px", "1px", "8px"], aboveBubble: true, hasAttachmentLabel: false });
      assertEquals(await page.$(".draft-previews"), null);
      await command("Image follow-up");
      await waitText(content, "Image was restored in the next turn.");

      const report = root + "/pond-notes.txt";
      await Deno.writeTextFile(report, "Blue heron count: 19");
      const [chooser] = await Promise.all([
        page.waitForFileChooser(),
        page.click('button[aria-label="Attach files"]'),
      ]);
      await chooser.accept([report]);
      await waitText(dialog, "from INTERNAL to CONFIDENTIAL");
      assertEquals(await page.$(".draft-previews"), null);
      await page.locator(dialog + " button::-p-text(OK)").click();
      await page.waitForSelector('.thread-panel .taint-badge[data-level="CONFIDENTIAL"]');
      await waitText(".draft-previews", "pond-notes.txt");
      await page.evaluate((encoded) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File(
          [Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0))],
          "pond.png",
          { type: "image/png" },
        ));
        window.dispatchEvent(new DragEvent("drop", {
          bubbles: true, cancelable: true, dataTransfer: transfer,
        }));
      }, pastedImage);
      await page.waitForSelector('.draft .attachment-thumbnail[alt="pond.png"]');
      for (const width of [390, 1600]) {
        await page.setViewport({width,height:850});
        await page.evaluate(() => {
          const ordinarySend = WebSocket.prototype.send;
          WebSocket.prototype.send = function(data) {
            if (typeof data !== "string") return ordinarySend.call(this, data);
            const request = JSON.parse(data);
            if (request.action !== "message") return ordinarySend.call(this, data);
            WebSocket.prototype.send = ordinarySend;
            setTimeout(() => this.dispatchEvent(new MessageEvent("message", {data:JSON.stringify({
              topic:"chats", type:"finished", cancelled:true, requestId:request.requestId, chatId:request.chatId,
            })})), 25);
          };
        });
        await page.focus('button[aria-label="Send"]:enabled');
        await page.keyboard.press("Enter");
        await page.waitForSelector('.draft .attachment-thumbnail[alt="pond.png"]');
        await waitText(".draft-previews", "pond-notes.txt");
      }
      if (originalViewport) await page.setViewport(originalViewport);
      await page.click('button[aria-label="Send"]');
      await waitText(content, "Both attachments received.");
      await page.reload();
      await waitText(content, "pond-notes.txt");
      await page.waitForSelector('.user-wrap > .attachment-row .attachment-thumbnail[alt="pond.png"]');
      const saved = await messages.loadActive(context.sessionId);
      assert(saved.some(({ multimodal_content }) =>
        multimodal_content?.some((block) =>
          block.type === "file" && block.name === "pond-notes.txt" &&
          block.data === btoa("Blue heron count: 19")
        )
      ));

      const pdfNames = ["lesson-a.pdf", "lesson-b.pdf"];
      const pdfs = pdfNames.map(name => new URL("../image/fixtures/" + name, import.meta.url).pathname);
      const pdfSelector = (state: string) => pdfNames.map(name => state + ' img[alt="' + name + '"]').join(",");
      const [pdfChooser] = await Promise.all([page.waitForFileChooser(), page.click('button[aria-label="Attach files"]')]);
      await pdfChooser.accept(pdfs);
      async function assertPdfTiles(state: string, size: number) {
        await page.waitForFunction((selector, size) => {
          const items = [...document.querySelectorAll<HTMLImageElement>(selector)];
          return items.length === 2 && items.every(img => img.naturalWidth > 0 && img.getBoundingClientRect().width === size);
        }, {}, pdfSelector(state), size);
      }
      await assertPdfTiles(".draft", 122);
      await page.click('button[aria-label="Send"]');
      await waitText(content, "Both document texts received.");
      await assertPdfTiles(".user-wrap", 80);
      await page.reload();
      await assertPdfTiles(".user-wrap", 80);
      const oldPdf = await Deno.readFile(pdfs[0]);
      await messages.append({session_id: context.sessionId, role: "user", content: "Older PDF", classification: "PUBLIC",
        multimodal_content: [{type: "file", name: "older.pdf", data: btoa(String.fromCharCode(...oldPdf))}]});
      await page.reload();
      await page.waitForFunction(() => document.querySelector<HTMLImageElement>('.user-wrap img[alt="older.pdf"]')?.naturalWidth);
      // Model a wide original with dark side bars, including a chat saved by an older client.
      const original = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 720;
        canvas.height = 300;
        const context = canvas.getContext("2d")!;
        context.fillRect(0, 0, 720, 300);
        context.fillStyle = "#14b064";
        context.fillRect(205, 0, 310, 300);
        return canvas.toDataURL("image/png").split(",")[1];
      });
      const names = Array.from({ length: 5 }, (_, index) => `wide-${index}.png`);
      await messages.append({
        session_id: context.sessionId, role: "user", content: "Multiple images", classification: "PUBLIC",
        multimodal_content: names.map((name) => ({
          type: "image", name, source: { type: "base64", media_type: "image/png", data: original },
        })),
      });
      await page.reload();
      await waitText(content, "Multiple images");
      const sent = ".user-wrap:has(.plain-text) .attachment-row:has([alt='wide-0.png'])";
      await page.waitForSelector(sent);
      await page.$eval(sent, (row) => { (row as HTMLElement).style.width = "215px"; });
      await waitText(sent + " > .remaining", "+3");
      const cropped = await page.waitForSelector(sent + " img[alt='wide-0.png']");
      assertEquals(await cropped!.evaluate(async (image) => {
        const preview = image as HTMLImageElement;
        await preview.decode();
        const context = document.createElement("canvas").getContext("2d")!;
        context.drawImage(preview, 0, 0);
        const greenAtLeft = context.getImageData(0, 0, 1, 1).data[1];
        const greenAtRight = context.getImageData(preview.naturalWidth - 1, 0, 1, 1).data[1];
        return [preview.naturalWidth, preview.naturalHeight, greenAtLeft > 160 && greenAtRight > 160];
      }), [244, 244, true]);

      await page.evaluate(({ original, names }) => {
        const transfer = new DataTransfer();
        for (const name of names) transfer.items.add(new File([
          Uint8Array.from(atob(original), (c) => c.charCodeAt(0)),
        ], name, { type: "image/png" }));
        window.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
      }, { original, names });
      const draft = ".draft-previews .attachment-row";
      await page.waitForSelector(draft);
      await page.$eval(draft, (row) => { (row as HTMLElement).style.width = "293px"; });
      await waitText(draft + " > .remaining", "+3");
      await page.click(draft + " > .remaining");
      await page.click(draft + ' .overflow [aria-label="Remove wide-3.png"]');
      await waitText(draft + " > .remaining", "+2");
      await page.keyboard.press("Escape");
      await page.$eval(draft, (row) => { (row as HTMLElement).style.width = "512px"; });
      await page.waitForFunction(() => !document.querySelector(".draft > .remaining"));
      assertEquals(await page.$$eval(".draft > .tile img", (images) => images.map((img) => (img as HTMLImageElement).alt)),
        names.filter((name) => name !== "wide-3.png"));

      const purge = messages.deleteSession!;
      let cleanupRetried = false;
      messages.deleteSession = async sessionId => {
        if (sessionId === context.sessionId && !cleanupRetried) {
          cleanupRetried = true;
          throw Error("Temporary transcript storage failure");
        }
        await purge(sessionId);
      };
      const label = "Delete " + namedConversations(root).read(legacy)!.name;
      await page.focus('.chat-history button.destination[aria-current="page"]');
      await page.locator('button[aria-label=' + JSON.stringify(label) + ']').click();
      await page.locator('[role="dialog"] button::-p-text(OK)').click();
      await page.waitForSelector(`[role=tab][data-chat="${legacy}"]`, {hidden:true});
      const deadline = Date.now() + 8000;
      while (await storage.get("tidepool:deleted-workspace:" + legacy) !== null && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assertEquals(await messages.loadSession(namedConversationSessionId(legacy)), []);
      assertEquals(await messages.loadSession(context.sessionId), []);
      assert(cleanupRetried);
    } finally {
      for (const gate of release.values()) gate.resolve();
      await browser?.close();
      await host.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "Tidepool refreshes Canvas on jail transitions and releases only locally saved revisions",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    const key = crypto.randomUUID();
    const chatId = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey: key });
    const registry = createProviderRegistry();
    registry.register({
      name: "fixture", supportsStreaming: false,
      complete: () => Promise.resolve({
        content: "Fixture ready.", toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
    });
    registry.setDefault("fixture");
    const config: TriggerFishConfig = {
      models: { primary: { provider: "openai", model: "fixture" }, providers: { openai: { apiKey: "fixture" } } },
      channels: {}, classification: { mode: "personal" },
    };
    const factory = createOrchestratorFactory(config, root, undefined, storage);
    const canvasKey = "tidepool:canvas:" + chatId;
    function canvas(label: string) {
      return JSON.stringify({ active: [{
        message: { id: crypto.randomUUID(), type: "canvas_render_html", label, html: label, widthPercent: 0 },
        taint: "INTERNAL", createdAt: 1,
      }], history: [] });
    }
    const path = "notes/fixture.txt";
    const original = "First revision";
    const revised = "Newer revision";
    let held: import("../../src/exec/memory_jail.ts").MemoryJail | undefined;
    const metadataRead = Promise.withResolvers<void>();
    const allowMetadata = Promise.withResolvers<void>();
    let pauseMetadata = false;
    registerTidepoolChats({
      host, baseDir: root, storage: { ...storage, async get(key) {
        const value = await storage.get(key);
        if (pauseMetadata && key === "tidepool:branch:" + chatId) {
          pauseMetadata = false;
          metadataRead.resolve();
          await allowMetadata.promise;
        }
        return value;
      } }, registry, messages: createMessageStore(storage),
      hookRunner: createHookRunner(createPolicyEngine()), mainModel: () => "default",
      factory: { ...factory, async create(agentId, options) {
        const scope = options?.ownerChat;
        if (scope?.jail && scope.jailedStorage) {
          held = scope.jail;
          assert(held.write(path, original).ok);
          await scope.jailedStorage.set(canvasKey, canvas("Held output"));
        }
        return await factory.create(agentId, options);
      } },
    });
    const ordinaryId = crypto.randomUUID();
    namedConversations(root).apply(crypto.randomUUID(), [
      { id: chatId, expectedVersion: 0, name: "Save fixture" },
      { id: ordinaryId, expectedVersion: 0, name: "Ordinary fixture" },
    ]);
    await storage.set(canvasKey, canvas("Durable output"));
    let browser;
    try {
      await host.start(0);
      browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox", "--disable-gpu"] });
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.setViewport({ width: 1600, height: 900 });
      await page.goto(`http://127.0.0.1:${host.port}/?key=${key}`);
      await page.locator(".chat-history ::-p-text(Save fixture)").click();
      const panel = ".thread-panel .session-panel";
      const durable = 'button[title="Durable output"]';
      const privateOutput = 'button[title="Held output"]';
      const save = `button[title="Save ${path} to disk"]`;
      const textarea = ".thread-panel textarea";
      async function submit(text: string) {
        await page.type(textarea, text);
        await page.keyboard.press("Enter");
      }
      async function press(selector: string) {
        const button = await page.waitForSelector(selector, { visible: true });
        await button!.focus();
        await page.keyboard.press("Enter");
      }
      await page.waitForSelector(panel + " .wide " + durable, { visible: true });
      const listing = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${key}`);
      try {
        await new Promise<void>(resolve => listing.onopen = () => resolve());
        const result = Promise.withResolvers<string>();
        listing.onmessage = event => {
          if (JSON.parse(event.data).type === "list") result.resolve(event.data);
        };
        pauseMetadata = true;
        listing.send(JSON.stringify({ topic: "chats", action: "list" }));
        await metadataRead.promise;
        await submit("/jail");
        await page.waitForSelector(panel + " " + durable, { hidden: true });
        await page.waitForSelector(".thread-panel .jail-status", { visible: true });
        await page.waitForSelector(`[role=tab][data-chat="${chatId}"] .tab-name[title="Jailed chat"]`);
        await page.waitForSelector(`.chat-history [data-chat-id="${chatId}"] .destination[title="Jailed chat"]`);
        assertEquals(await page.$('[title="Save fixture"]'), null);
        allowMetadata.resolve();
        const resultAfterToggle = await result.promise;
        assert(!resultAfterToggle.includes(chatId));
        assert(!resultAfterToggle.includes("Save fixture"));
      } finally {
        allowMetadata.resolve();
        listing.close();
      }
      await submit("Prepare the held file");
      await page.waitForSelector(panel + " .wide " + save, { visible: true });

      let choice: "cancel" | "change" = "cancel";
      const exports: string[] = [];
      await page.exposeFunction("chooseJailDestination", (command: string, args: { suggestedName: string; data: string }) => {
        assertEquals(command, "save_jail_entry");
        assertEquals(args.suggestedName, "fixture.txt");
        exports.push(atob(args.data));
        if (choice === "change") assert(held?.write(path, revised).ok);
        return choice === "cancel" ? null : "D:\\chosen\\fixture.txt";
      });
      await page.evaluate(() => {
        const choose = (window as unknown as {
          chooseJailDestination(command: string, args: { suggestedName: string; data: string }): Promise<string | null>;
        }).chooseJailDestination;
        Object.defineProperty(window, "__TAURI__", {
          configurable: true, value: { core: { async invoke(command: string, args: { suggestedName: string; data: string }) {
            const result = await choose(command, args);
            if (result === null) document.documentElement.dataset.testPicker = "cancelled";
            return result;
          } } },
        });
      });
      // The file can disappear after the list is displayed. Only the
      // request-scoped Save As failure should reach the transcript.
      held?.remove(path);
      await press(panel + " .wide " + save);
      await page.waitForFunction(() => document.querySelector(".thread-panel .message.error")?.textContent?.includes("No jailed entry"));
      assertEquals(await page.$$eval(".thread-panel .message.error", rows =>
        rows.filter(row => row.textContent?.includes("No jailed entry")).length
      ), 1);
      assert(held?.write(path, original).ok);
      await press(panel + " .wide " + save);
      await page.waitForFunction(() => document.documentElement.dataset.testPicker === "cancelled");
      assertEquals(exports, [original]);
      assertEquals(held?.list().map(e => e.path), [path]);
      choice = "change";
      await press(panel + " .wide " + save);
      await page.waitForFunction(() => document.querySelector(".thread-panel .message-list")?.textContent?.includes("D:\\chosen\\fixture.txt"));
      assertEquals(exports, [original, original]);
      assertEquals(held?.read(path), { ok: true, value: revised });
      // Switch the backing store twice. Only the current Canvas should be in
      // the session panel, including the RAM output created by the fixture.
      await submit("/jail");
      await page.waitForSelector(panel + " .wide " + durable, { visible: true });
      await page.waitForSelector(`[role=tab][data-chat="${chatId}"] .tab-name[title="Save fixture"]`);
      await page.waitForSelector(`.chat-history [data-chat-id="${chatId}"] .destination[title="Save fixture"]`);
      await page.setViewport({ width: 600, height: 850 });
      await press(panel + " summary");
      await page.waitForSelector(panel + " details " + durable, { visible: true });
      await submit("/jail");
      await page.waitForSelector(panel + " details " + privateOutput, { visible: true });
      await page.waitForSelector(panel + " details " + durable, { hidden: true });
      await page.waitForSelector(panel + " details " + save, { visible: true });

      const writes: string[] = [];
      await page.exposeFunction("writePickedFile", (text: string) => writes.push(text));
      await page.evaluate(() => {
        Reflect.deleteProperty(window, "__TAURI__");
        let cancelled = false;
        const write = (window as unknown as { writePickedFile: (text: string) => Promise<void> }).writePickedFile;
        Object.defineProperty(window, "showSaveFilePicker", { configurable: true, value: ({ suggestedName }: { suggestedName: string }) => {
          if (!navigator.userActivation.isActive || suggestedName !== "fixture.txt") throw Error("Missing keyboard activation or filename");
          if (!cancelled) {
            cancelled = true;
            return Promise.reject(new DOMException("Cancelled", "AbortError"));
          }
          return Promise.resolve({ name: "picked.txt", createWritable: () => Promise.resolve({
            write: (data: Uint8Array) => write(new TextDecoder().decode(data)),
            close: () => Promise.resolve(),
          }) });
        } });
      });
      await press(panel + " details " + save);
      assertEquals(writes, []);
      assertEquals(held?.list().map(e => e.path), [path]);
      await press(panel + " details " + save);
      await page.waitForSelector(panel + " details " + save, { hidden: true });
      assertEquals(writes, [revised]);
      assertEquals(held?.list(), []);
      const fresh = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${key}`);
      try {
        await new Promise<void>(resolve => fresh.onopen = () => resolve());
        async function query(action: string, id?: string) {
          const requestId = crypto.randomUUID();
          const received = Promise.withResolvers<Record<string, unknown>>();
          fresh.onmessage = event => {
            const data = JSON.parse(event.data);
            if (data.requestId === requestId) received.resolve(data);
          };
          fresh.send(JSON.stringify({ topic: "chats", action, chatId: id, requestId }));
          return await received.promise;
        }
        const list = await query("list");
        assertEquals((list.records as { name: string }[]).map(row => row.name), ["Ordinary fixture"]);
        assert(!JSON.stringify(list).includes(chatId));
        const denied = await query("open", chatId);
        assertEquals(denied.type, "error");
        assert(!JSON.stringify(denied).includes("Save fixture"));
        // User-supplied stale tab IDs from an older build still cannot restore a jailed chat.
        assert(!(await page.evaluate(() => localStorage.getItem("triggerfish.tidepool.chatTabs")))?.includes(chatId));
        await page.evaluate(({ chatId, ordinaryId }) => localStorage.setItem("triggerfish.tidepool.chatTabs",
          JSON.stringify({ tabs: ["owner", chatId, ordinaryId], selected: chatId })), {chatId, ordinaryId});
      } finally {
        fresh.close();
      }
      await page.reload();
      await page.waitForSelector(`[role=tab][data-chat="${ordinaryId}"]`);
      assert(await page.$(`.chat-history [data-chat-id="${ordinaryId}"]`));
      assertEquals(await page.$(`[role=tab][data-chat="${chatId}"], .chat-history [data-chat-id="${chatId}"]`), null);
      assertEquals(await page.$('[title="Save fixture"]'), null);
      assertEquals(await page.$('[title="Jailed chat"]'), null);
      assertEquals(await page.$(panel + " " + privateOutput), null);
    } finally {
      await browser?.close();
      await host.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test({
  name: "Stopped jailed turns fence late classification and truncate provisional rows on resume",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir();
    const id = crypto.randomUUID();
    const key = crypto.randomUUID();
    const storage = createMemoryStorage();
    const messages = createMessageStore(storage);
    const host = createA2UIHost({ sessionKey: key });
    const registry = createProviderRegistry();
    const gates = new Map(["Stopped work", "Replacement work"].map(input =>
      [input, { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() }]
    ));
    function waitForProvider(input: string) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error("Missing provider call for " + input)), 10_000);
        gates.get(input)!.entered.promise.then(() => { clearTimeout(timer); resolve(); });
      });
    }
    const levels = new Map<string, unknown>();
    registry.register({
      name: "fixture", supportsStreaming: false,
      async complete(history, _tools, options) {
        const input = String(history.findLast(row => row.role === "user")?.content).split("\n", 1)[0];
        levels.set(input, options.modelUsageClassification);
        const gate = gates.get(input);
        if (gate) {
          gate.entered.resolve();
          await gate.release.promise;
        }
        return { content: input + " reply.", toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } };
      },
    });
    registry.setDefault("fixture");
    const factory = createOrchestratorFactory({
      models: { primary: { provider: "openai", model: "fixture" }, providers: { openai: { apiKey: "fixture" } } },
      channels: {}, classification: { mode: "personal" },
    }, root, undefined, storage);
    let stoppedAccess: ((level: "CONFIDENTIAL" | "RESTRICTED") => void) | undefined;
    registerTidepoolChats({
      host, baseDir: root, storage, registry, messages,
      hookRunner: createHookRunner(createPolicyEngine()), mainModel: () => "default",
      factory: { ...factory, create(agent, options) {
        const owner = options?.ownerChat;
        if (owner?.message === "Stopped work") stoppedAccess = owner.recordToolAccess;
        return factory.create(agent, options);
      } },
    });
    namedConversations(root).apply(crypto.randomUUID(), [{ id, expectedVersion: 0, name: "Stop fixture" }]);
    let browser;
    try {
      await host.start(0);
      browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox", "--disable-gpu"] });
      const page = await browser.newPage();
      page.setDefaultTimeout(10_000);
      await page.setViewport({ width: 1600, height: 900 });
      await page.goto(`http://127.0.0.1:${host.port}/?key=${key}`);
      await page.locator(".chat-history ::-p-text(Stop fixture)").click();
      // The tab mounts its composer before the gateway acknowledges open.
      // Wait for this legacy chat's real floor before submitting /jail.
      await page.waitForSelector('.thread-panel .taint-badge[data-level="INTERNAL"]');
      async function submit(input: string) {
        await page.type(".thread-panel textarea", input);
        await page.keyboard.press("Enter");
      }
      await submit("/jail");
      await page.waitForSelector(".thread-panel .jail-status");
      await submit("Retained work");
      await page.waitForSelector('.thread-panel button[aria-label="Delete last response"]');
      const anchor = await page.$eval('.thread-panel .message-wrap:has(button[aria-label="Delete last response"])', el => el.id);
      await submit("Stopped work");
      await waitForProvider("Stopped work");
      assert(stoppedAccess);
      stoppedAccess("CONFIDENTIAL");
      await page.click('.thread-panel button[aria-label="Stop"]');
      await submit("Replacement work");
      await waitForProvider("Replacement work");
      assertEquals(levels.get("Replacement work"), "CONFIDENTIAL");
      // An orphaned callback discovers a higher level while the replacement
      // model is outstanding. Its reply can no longer be accepted.
      stoppedAccess("RESTRICTED");
      await page.waitForSelector('.thread-panel button[title="Send"]');
      for (const gate of gates.values()) gate.release.resolve();
      await submit("Final work");
      await page.waitForFunction(() => document.querySelector(".thread-panel .message-list")?.textContent?.includes("Final work reply."));
      await page.waitForSelector('.thread-panel button[title="Send"]');
      assertEquals(levels.get("Final work"), "RESTRICTED");
      await page.click(`#${anchor} button[aria-label="Rewind to this message"]`);
      await page.click(`#${anchor} button[aria-label="Resume chat at this point"]`);
      await page.waitForSelector(`#${anchor} button[aria-label="Resume chat at this point"]`, { hidden: true });
      await page.waitForFunction(() => !document.querySelector(".thread-panel .message-list")?.textContent?.includes("Final work"));
      const transcript = await page.$eval(".thread-panel .message-list", el => el.textContent ?? "");
      assert(transcript.includes("Retained work reply."));
      assert(!transcript.includes("Stopped work"));
      assert(!transcript.includes("Replacement work"));
      assertEquals((await readNamedConversationContext(storage, id)).taint, "RESTRICTED");
    } finally {
      for (const gate of gates.values()) gate.release.resolve();
      await browser?.close();
      await host.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});

Deno.test("Response feedback synchronizes across sockets and recovers a missed acknowledgement", async () => {
  const root = await Deno.makeTempDir();
  const storage = createMemoryStorage();
  const registry = createProviderRegistry();
  const messageId = crypto.randomUUID();
  const feedback = { id: crypto.randomUUID(), gateway: "original-account" };
  let votes = 0, original = true;
  registry.register({
    name: "triggerfish", supportsStreaming: false,
    complete: () => Promise.reject(Error("The feedback fixture does not run model turns")),
    canRateResponse: () => Promise.resolve(original),
    submitResponseFeedback: () => { votes++; return Promise.resolve(); },
  });
  const config: TriggerFishConfig = {
    models: { primary: { provider: "triggerfish", model: "fixture" }, providers: {} },
    channels: {}, classification: { mode: "personal" },
  };
  const sessionKey = crypto.randomUUID();
  const host = createA2UIHost({ sessionKey });
  registerTidepoolChats({
    host, storage, registry, baseDir: root, messages: createMessageStore(storage),
    hookRunner: createHookRunner(createPolicyEngine()), mainModel: () => "triggerfish/fixture",
    factory: createOrchestratorFactory(config, root, undefined, storage),
    ownerChat: { loadChatFeedbackRef: (id) => Promise.resolve(id === messageId ? feedback : undefined) },
  });
  await host.start(0);
  const sockets: WebSocket[] = [];
  async function open() {
    const socket = new WebSocket(`ws://127.0.0.1:${host.port}/?key=${sessionKey}`);
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
    return socket;
  }
  function result(socket: WebSocket, matches: (message: Record<string, unknown>) => boolean) {
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => { socket.removeEventListener("message", receive); reject(Error("No feedback reply")); }, 5000);
      function receive(event: MessageEvent) {
        const message = JSON.parse(event.data);
        if (!matches(message)) return;
        clearTimeout(timer);
        socket.removeEventListener("message", receive);
        resolve(message);
      }
      socket.addEventListener("message", receive);
    });
  }
  async function request(socket: WebSocket, vote?: "up" | "down") {
    const requestId = crypto.randomUUID();
    const reply = result(socket, message => message.requestId === requestId);
    socket.send(JSON.stringify({ topic: "chats", action: vote ? "response_feedback" : "response_feedback_status",
      messageId, chatId: "owner", requestId, vote }));
    return await reply;
  }
  try {
    const first = await open(), second = await open();
    assertEquals((await request(second)).vote, null);
    const announced = result(second, event => event.type === "response_feedback_saved" && event.feedbackId === feedback.id);
    assertEquals((await request(first, "up")).vote, "up");
    assertEquals((await announced).vote, "up");
    assertEquals((await request(await open())).vote, "up");
    await request(first, "up");
    assertEquals(votes, 1);
    original = false;
    assertEquals((await request(second, "down")).permanent, true);
    assertEquals(votes, 1);
  } finally {
    for (const socket of sockets) socket.close();
    await host.stop();
    await Deno.remove(root, { recursive: true });
  }
});
