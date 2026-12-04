import { assert, assertEquals } from "@std/assert";
import puppeteer, { type Browser } from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { registerWorkflowsHandler } from "../../src/gateway/startup/services/tidepool_topics.ts";
import { createCronManager } from "../../src/scheduler/cron/cron.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";
import { createTidepoolWorkflowsHandler } from "../../src/tools/tidepool/host/host_workflows.ts";
import { createWorkflowRunRegistry } from "../../src/workflow/registry.ts";
import { createWorkflowStore } from "../../src/workflow/store.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name:
    "Tidepool plays an INTERNAL workflow saved from a named chat while the main chat is PUBLIC",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const yaml = `document:
  dsl: "1.0"
  namespace: fixture
  name: document-slug
do:
  - wait_for_fixture:
      wait: PT1S
  - record_finish:
      emit:
        event:
          type: fixture-finished
          data:
            private: hidden-event-body`;
    const providers = createProviderRegistry();
    providers.register({
      name: "fixture",
      model: "fixture-model",
      supportsStreaming: false,
      complete(messages, tools) {
        assert(JSON.stringify(tools).includes("workflow_save"));
        const hasResult = messages.some((message) => message.role === "tool");
        return Promise.resolve({
          content: hasResult ? "Workflow saved." : "",
          toolCalls: hasResult ? [] : [{
            id: "save-fixture",
            type: "function",
            function: {
              name: "workflow_save",
              arguments: JSON.stringify({ name: "Chat workflow", yaml }),
            },
          }],
          usage: { inputTokens: 1, outputTokens: 1 },
        });
      },
    });
    providers.setDefault("fixture");
    const owner = createSession({
      userId: "owner" as UserId,
      channelId: "tidepool" as ChannelId,
    });
    const storage = createMemoryStorage();
    const messages = createMessageStore(storage);
    const store = createWorkflowStore(storage);
    const registry = createWorkflowRunRegistry();
    const chat = createChatSession({
      session: owner,
      providerRegistry: providers,
      hookRunner: createHookRunner(createPolicyEngine()),
      messageStore: messages,
    });
    const directory = await Deno.makeTempDir();
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "openai", model: "fixture-model" },
        providers: { openai: { apiKey: "fixture" } },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const factory = createOrchestratorFactory(
      config,
      directory,
      undefined,
      storage,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      registry,
    );
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey, chatSession: chat });
    const cronManager = createCronManager();
    registerTidepoolChats({
      storage,
      host,
      baseDir: directory,
      factory,
      messages,
      registry: providers,
      hookRunner: createHookRunner(createPolicyEngine()),
      mainModel: () => "fixture/fixture-model",
    });
    registerWorkflowsHandler(host, {
      factory,
      storage,
      cronManager,
      workflowRunRegistry: registry,
      sessionTaint: () => owner.taint,
      sessionUser: () => owner.userId,
      runSavedWorkflow: () => {
        throw new Error("This workflow must run outside the main owner chat.");
      },
    });
    let browser: Browser | undefined;
    try {
      await host.start(0);
      browser = await puppeteer.launch({
        executablePath,
        args: ["--no-sandbox", "--disable-gpu"],
      });
      const open = async () => {
        const page = await browser!.newPage();
        page.setDefaultTimeout(10_000);
        await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
        return page;
      };
      const page = await open();
      const waitText = (selector: string, expected: string) =>
        page.waitForFunction(
          (selector, expected) =>
            document.querySelector(selector)?.textContent?.includes(expected),
          {},
          selector,
          expected,
        );
      await page.click('button[title="Workflows"]');
      await waitText('[aria-label="Run history"]', "No runs yet.");
      assert(await page.$('button[title="Run history"][aria-current="page"]'));

      const chatPage = await open();
      await chatPage.click(".new-chat");
      await chatPage.waitForFunction(() =>
        document.querySelector('[role="tab"][aria-selected="true"]')
            ?.textContent?.trim() === "New chat" &&
        !!document.querySelector(".thread-panel .provider-name")?.textContent
      );
      await chatPage.locator('textarea[placeholder="Send a message..."]').fill(
        "Create Chat workflow.",
      );
      await chatPage.keyboard.press("Enter");
      await chatPage.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "Workflow saved.",
        )
      );
      await page.bringToFront();
      await page.click('button[title="Saved workflows"]');
      await waitText("main .workflow-list", "Chat workflow");
      assertEquals(
        (await store.loadWorkflowDefinition("Chat workflow", "INTERNAL"))
          ?.classification,
        "INTERNAL",
      );
      await page.bringToFront();
      await page.click('.wf-item[title="Chat workflow"]');
      await page.locator(".detail-actions button::-p-text(Schedule)").click();
      await page.locator("#cron-expr").fill("invalid");
      await page.click(".schedule-dialog .confirm-btn");
      await waitText('.schedule-dialog [role="alert"]', "Expected 5 fields");
      await page.locator("#cron-expr").fill("* * * * *");
      await page.click(".schedule-dialog .confirm-btn");
      await waitText('.schedule-dialog [role="status"]', "Workflow scheduled.");
      await page.click(".schedule-dialog .confirm-btn");
      assertEquals(cronManager.list()[0]?.workflowName, "Chat workflow");
      assertEquals(cronManager.list()[0]?.classificationCeiling, "INTERNAL");
      await page.locator(".detail-actions button::-p-text(Schedule)").click();
      await page.click('.schedule-dialog input[value="once"]');
      await page.waitForSelector("#run-at");
      const runAt = await page.$eval("#run-at", (element) => {
        const input = element as HTMLInputElement;
        const next = new Date(Date.now() + 3_600_000);
        const local = new Date(
          next.getTime() - next.getTimezoneOffset() * 60_000,
        );
        input.value = local.toISOString().slice(0, 16);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        return new Date(input.value).getTime();
      });
      await page.click(".schedule-dialog .confirm-btn");
      await waitText('.schedule-dialog [role="status"]', "Workflow scheduled.");
      await page.click(".schedule-dialog .confirm-btn");
      assertEquals(cronManager.list()[1]?.runAt, runAt);
      assertEquals(cronManager.list()[1]?.classificationCeiling, "INTERNAL");
      await page.locator("button::-p-text(Run Workflow)").click();
      await waitText(".runs-list", "wait_for_fixture");
      await page.click(".runs-list details summary");
      await waitText('.runs-list [aria-label="Run log"]', "running");

      await waitText(".run-history-item", "completed");
      await page.click(".run-history-item summary");
      await waitText(
        '.run-history-item [aria-label="Run log"]',
        "fixture-finished",
      );
      const log = await page.$eval(
        '.run-history-item [aria-label="Run log"]',
        (element) => element.textContent ?? "",
      );
      assert(log.includes("wait_for_fixture") && log.includes("record_finish"));
      assert(!log.includes("hidden-event-body"));
      const runs = await store.listWorkflowRuns("INTERNAL", {
        workflowName: "Chat workflow",
      });
      assertEquals(runs.length, 1);
      const stored = await store.loadWorkflowRunLog(runs[0].runId, "INTERNAL");
      assertEquals(stored?.steps.map(({ status }) => status), [
        "running",
        "completed",
        "running",
        "completed",
      ]);
      const protectedLogs = createTidepoolWorkflowsHandler(store, registry);
      assertEquals(
        (await protectedLogs.fetchRunLog(runs[0].runId, "PUBLIC")).found,
        false,
      );
      assertEquals(owner.taint, "PUBLIC");

      assertEquals(await page.$('button[title="Run history"][aria-current="page"]'), null);
      await page.click('button[title="Run history"]');
      await page.waitForSelector('button[title="Run history"][aria-current="page"]');
      await waitText(".run-history-item", "Chat workflow");
      await page.reload();
      await page.waitForSelector('.nav-item[title="Workflows"][aria-expanded="true"]');
      await waitText(".run-history-item", "Chat workflow");
      await page.click(".run-history-item summary");
      await waitText(
        '.run-history-item [aria-label="Run log"]',
        "fixture-finished",
      );

      await store.saveWorkflowDefinition(
        "Restricted workflow",
        yaml,
        "RESTRICTED",
      );
      await page.click('button[title="Saved workflows"]');
      await waitText("main .workflow-list", "Restricted workflow");
      await page.locator(".workflow-list ::-p-text(Restricted workflow)")
        .click();
      await page.locator("button::-p-text(Run Workflow)").click();
      await waitText('[role="alert"]', "classification too high");
      assertEquals(
        await store.listWorkflowRuns("RESTRICTED", {
          workflowName: "Restricted workflow",
        }),
        [],
      );
    } finally {
      await browser?.close();
      await host.stop();
      await storage.close();
      await Deno.remove(directory, { recursive: true });
    }
  },
});
