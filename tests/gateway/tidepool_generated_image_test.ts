import { assert, assertEquals } from "@std/assert";
import puppeteer from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const chrome = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name: "A generated raster appears inline in its chat and survives reopening",
  ignore: !chrome,
  async fn() {
    const root = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    const registry = createProviderRegistry();
    let generations = 0;
    let turns = 0;
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtwAAAABJRU5ErkJggg==";
    registry.register({
      name: "fixture",
      supportsStreaming: false,
      async generateImage(prompt) {
        assertEquals(prompt, "Professor at a chalkboard");
        generations++;
        return { media_type: "image/png", data };
      },
      complete(messages, tools, options) {
        const usage = { inputTokens: 10, outputTokens: 5 };
        if (options.requestPurpose === "chat-title") {
          return Promise.resolve({
            content: "Professor",
            usage,
            toolCalls: [],
          });
        }
        turns++;
        assert(!JSON.stringify(messages).includes(data));
        assert(JSON.stringify(tools).includes('"name":"generate_image"'));
        return Promise.resolve({
          content: "",
          usage,
          toolCalls: [{
            type: "function",
            id: "draw",
            function: {
              name: "generate_image",
              arguments: JSON.stringify({
                prompt: "Professor at a chalkboard",
              }),
            },
          }],
        });
      },
    });
    registry.setDefault("fixture");
    const key = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey: key });
    const config = {
      models: {
        primary: { provider: "openai", model: "fixture" },
        providers: { openai: { apiKey: "fixture" } },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    registerTidepoolChats({
      baseDir: root,
      host,
      storage,
      registry,
      hookRunner: createHookRunner(createPolicyEngine()),
      messages: createMessageStore(storage),
      mainModel: () => "default",
      factory: createOrchestratorFactory(config, root, undefined, storage),
    });
    await host.start(0);
    const browser = await puppeteer.launch({
      executablePath: chrome,
      args: ["--no-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 800 });
      await page.goto("http://127.0.0.1:" + host.port + "/?key=" + key);
      await page.locator(".new-chat").click();
      await page.waitForSelector(
        '[role="tab"][aria-selected="true"]:not([data-chat="owner"])',
      );
      const input = await page.waitForSelector("textarea");
      await input!.type("Generate an image of a professor.");
      await page.keyboard.press("Enter");
      const loaded = () =>
        page.waitForFunction(() => {
          const img = document.querySelector<HTMLImageElement>(
            ".message.assistant img",
          );
          return img?.complete && img.naturalWidth > 0 &&
            !!img.getBoundingClientRect().width;
        }, { timeout: 10000 });
      await loaded();
      async function checkImageLink(selector: string) {
        const button = await page.waitForSelector(selector, { visible: true });
        assertEquals(
          await button!.evaluate((b) =>
            b.closest("section")?.querySelector("h2")?.textContent
          ),
          "Generated images",
        );
        await button!.focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() =>
          document.activeElement === document.querySelector(".message.assistant img")
        );
        assertEquals(
          await page.$$eval(
            ".session-panel section h2",
            (headings) =>
              headings.some((h) => h.textContent === "Canvas outputs"),
          ),
          false,
        );
      }
      await checkImageLink(".session-panel .wide section button");
      await page.setViewport({ width: 580, height: 700 });
      await page.reload();
      await loaded();
      const summary = await page.waitForSelector(".session-panel summary", {
        visible: true,
      });
      await summary!.focus();
      await page.keyboard.press("Enter");
      await checkImageLink(".session-panel details section button");
      const image = await page.$eval(
        ".message.assistant img",
        (el) => el.getAttribute("src"),
      );
      assertEquals(image, "data:image/png;base64," + data);
      assertEquals(generations, 1);
      assertEquals(turns, 1);
    } finally {
      await browser.close();
      await host.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});
