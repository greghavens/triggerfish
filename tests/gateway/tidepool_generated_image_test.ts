import { createChatSession } from "../../src/gateway/chat.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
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
    let branchHistory: unknown;
    const data =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==";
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
        const transcript = JSON.stringify(messages);
        if (transcript.includes("Continue after editing")) {
          assert(!transcript.includes("Later original"));
          assert(!transcript.includes("Saved owner reply."));
          return Promise.resolve({
            content: "Continued from selected history.",
            usage,
            toolCalls: [],
          });
        }
        if (transcript.includes("Owner marker")) {
          assertEquals(messages.filter(message => message.role === "user" && message.content === "Owner marker").length, 1);
          return Promise.resolve({
            content: "Saved owner reply.",
            usage,
            toolCalls: [],
          });
        }
        if (transcript.includes("Continue from the branch")) {
          branchHistory = messages;
          return Promise.resolve({
            content: "Branch continued.",
            usage,
            toolCalls: [],
          });
        }
        if (transcript.includes("Later original message")) {
          return Promise.resolve({
            content: "Later original response.",
            usage,
            toolCalls: [],
          });
        }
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
    const store = createMessageStore(storage);
    const ownerChat = createChatSession({
      session: createSession({
        userId: "owner" as UserId,
        channelId: "tidepool" as ChannelId,
      }),
      messageStore: store,
      providerRegistry: registry,
      hookRunner: createHookRunner(createPolicyEngine()),
    });
    const host = createA2UIHost({ sessionKey: key, chatSession: ownerChat });
    const config = {
      models: {
        primary: { provider: "openai", model: "fixture" },
        providers: { openai: { apiKey: "fixture" } },
        // The stored INTERNAL row must leave the authorized chat-route image
        // tool available even though the dedicated endpoint accepts PUBLIC only.
        image_generation: {
          model: "public-only", endpoint: "http://127.0.0.1:1/v1/images/generations",
          classification: "PUBLIC" as const,
        },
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
      messages: store,
      ownerChat,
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
      const origin = "http://127.0.0.1:" + host.port;
      await browser.defaultBrowserContext().overridePermissions(origin, [
        "clipboard-read",
        "clipboard-write",
        "clipboard-sanitized-write",
      ]);
      await page.goto(origin + "/?key=" + key);
      await page.locator(".new-chat").click();
      await page.waitForSelector(
        '[role="tab"][aria-selected="true"]:not([data-chat="owner"])',
      );
      const original = await page.$eval(
        '[role="tab"][aria-selected="true"]',
        (el) => el.getAttribute("data-chat"),
      );
      await store.append({
        session_id: "named-conversation-" + original,
        role: "tool_call",
        tool_name: "tidepool_render_html",
        tool_args: { _truncated: true },
        classification: "INTERNAL",
        content:
          'The Tidepool window loaded HTML "Practice" (20 chars) in the chat Canvas.',
      });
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
          document.activeElement ===
            document.querySelector(".message.assistant img")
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
      const originalOutput = {
        type: "canvas_render_html",
        id: crypto.randomUUID(),
        label: "Practice",
        html: "<p>Branch source</p>",
      };
      await storage.set(
        "tidepool:canvas:" + original,
        JSON.stringify({
          history: [{
            message: originalOutput,
          }],
          active: [{
            message: { ...originalOutput, html: "<p>Later revision</p>" },
          }],
        }),
      );
      async function press(selector: string) {
        const button = await page.waitForSelector(selector, { visible: true });
        await button!.focus();
        await page.keyboard.press("Enter");
      }
      await press('button[aria-label="Copy response"]');
      await page.waitForFunction(async () =>
        (await navigator.clipboard.read()).some((item) =>
          item.types.includes("image/png")
        )
      );
      async function say(text: string) {
        await page.locator("textarea").fill(text);
        await page.focus("textarea");
        await page.keyboard.press("Enter");
      }
      await say("Later original message");
      await page.waitForFunction(() =>
        document.querySelectorAll(".message.assistant").length === 2
      );
      await press(
        '.message-wrap:last-child button[aria-label="Copy response"]',
      );
      await page.waitForFunction(async () =>
        (await navigator.clipboard.readText()) === "Later original response."
      );
      const branchButton = 'button[aria-label="Branch chat from this message"]';
      assertEquals(await page.$(branchButton), null);
      const rewind = 'button[aria-label="Rewind one message"]';
      const forward = 'button[aria-label="Fast-forward one message"]';
      await press(rewind);
      assertEquals(await page.$$(".message").then((items) => items.length), 3);
      assert(await page.$(".message-wrap:last-child .user"));
      assertEquals((await page.$$(branchButton)).length, 1);
      assert(
        await page.$(".message-wrap:last-child.user-wrap " + branchButton),
      );
      await press(rewind);
      assertEquals(await page.$$(".message").then((items) => items.length), 2);
      assertEquals(
        await page.$eval("textarea", (el) => el.getBoundingClientRect().width),
        0,
      );
      await press(forward);
      assertEquals(await page.$$(".message").then((items) => items.length), 3);
      await press(rewind);
      await press(
        '.message-wrap:last-child button[aria-label="Branch chat from this message"]',
      );
      await page.waitForFunction(
        (id) =>
          document.querySelector('[role="tab"][aria-selected="true"]')
            ?.getAttribute("data-chat") !== id,
        {},
        original,
      );
      await loaded();
      assertEquals(await page.$$(".message").then((items) => items.length), 2);
      await page.waitForSelector('.session-panel button[title="Practice"]');
      await say("Continue from the branch");
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "Branch continued.",
        )
      );
      assert(
        JSON.stringify(branchHistory).includes(
          "Generate an image of a professor.",
        ),
      );
      assert(JSON.stringify(branchHistory).includes("Branch source"));
      assert(!JSON.stringify(branchHistory).includes("Later revision"));
      assert(!JSON.stringify(branchHistory).includes("Later original"));
      const sourceTree = '[data-chat-id="' + original + '"] + ul.branches';
      const child = await page.$eval(sourceTree + " > li > .chat-row", el => el.getAttribute("data-chat-id"));
      await press(rewind);
      await press(branchButton);
      const grandchild = sourceTree + ' [data-chat-id="' + child + '"] + ul.branches .destination';
      await page.waitForFunction(selector =>
        document.querySelector(selector)?.closest(".chat-row")?.getAttribute("data-chat-id") ===
          document.querySelector('[role="tab"][aria-selected="true"]')?.getAttribute("data-chat") &&
        document.querySelector(".message-wrap:last-child .message-content")?.textContent === "Continue from the branch",
        {}, grandchild);
      assertEquals(await page.$eval(grandchild, el => el.getAttribute("title")), "Branched at Continue from the branch");
      await page.setViewport({ width: 1440, height: 800 });
      await press('[role="tab"][data-chat="' + original + '"]');
      assertEquals(await page.$$(".message").then((items) => items.length), 4);
      assertEquals(
        await page.$eval(
          ".message-wrap:last-child .message-content",
          (el) => el.textContent?.trim(),
        ),
        "Later original response.",
      );
      assertEquals(generations, 1);
      async function checkFooter() {
        assertEquals(await page.$(branchButton), null);
        assert(
          await page.$(
            '.user-wrap .message-footer button[aria-label="Rewind to this message"]',
          ),
        );
        const layout = await page.$eval(
          ".message.assistant .message-footer",
          (footer) => {
            const actions = footer.querySelector(".message-actions")!
              .getBoundingClientRect();
            const time = footer.querySelector(".message-time")!
              .getBoundingClientRect();
            return {
              ordered: actions.right <= time.left,
              centers: Math.abs(
                actions.y + actions.height / 2 - time.y - time.height / 2,
              ),
            };
          },
        );
        assert(layout.ordered && layout.centers <= 1);
        const coordinates = () =>
          page.$$eval(".timeline button", (buttons) =>
            buttons.map((button) => {
              const rect = button.getBoundingClientRect();
              return {
                x: rect.x + rect.width / 2,
                y: rect.y + rect.height / 2,
              };
            }));
        assert(
          await page.$eval(
            ".timeline",
            (nav) =>
              nav.getBoundingClientRect().top >=
                document.querySelector(".input-bar")!.getBoundingClientRect()
                  .bottom,
          ),
        );
        const buttons = await coordinates();
        await press(rewind);
        assertEquals(await coordinates(), buttons);
        await page.mouse.click(buttons[0].x, buttons[0].y);
        await page.waitForFunction(() =>
          document.querySelectorAll(".message-wrap").length === 2
        );
        assertEquals(await coordinates(), buttons);
        await press(forward);
        await page.mouse.click(buttons[1].x, buttons[1].y);
        await page.waitForFunction(() =>
          document.querySelectorAll(".message-wrap").length === 4
        );
        assertEquals(await coordinates(), buttons);
      }
      await checkFooter();
      await page.setViewport({ width: 520, height: 700 });
      await checkFooter();
      await press(rewind);
      await press(rewind);
      await press('button[aria-label="Resume chat at this point"]');
      await page.waitForFunction(() =>
        document.activeElement?.matches(".input-bar textarea") &&
        document.querySelectorAll(".message").length === 2
      );
      assert(
        await page.$eval(
          forward,
          (button) => (button as HTMLButtonElement).disabled,
        ),
      );
      await page.reload();
      await loaded();
      assertEquals(await page.$$(".message").then((items) => items.length), 2);
      await say("Continue after editing");
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "Continued from selected history.",
        )
      );
      await press('[role="tab"][data-chat="owner"]');
      const workbook = {
        type: "canvas_render_html" as const,
        id: crypto.randomUUID(),
        label: "Workbook",
        html: "<p>Original grader</p>",
      };
      host.sendCanvas(workbook);
      const ownerSession = ownerChat.ownerContextId!();
      const recordFile = (content: string) =>
        store.append({
          session_id: ownerSession,
          role: "tool_call",
          tool_name: "write_file",
          content: "Wrote " + content.length + " bytes to practice/quiz.txt",
          tool_args: { path: "practice/quiz.txt", content },
          classification: "PUBLIC",
        });
      await recordFile("first grader");
      await say("Owner marker");
      await page.waitForSelector(
        '.message.assistant button[aria-label="Delete last response"]',
      );
      assert(
        await page.$(
          '.user-wrap .message-footer button[aria-label="Rewind to this message"]',
        ),
      );
      await press(rewind);
      assert(
        await page.$eval(
          rewind,
          (button) => (button as HTMLButtonElement).disabled,
        ),
      );
      assert(await page.$(".user-wrap .message-time"));
      await recordFile("later grader");
      await host.manageCanvasOutput!({
        action: "update",
        id: workbook.id,
        html: "<p>Later grader</p>",
      });
      host.sendCanvas({
        ...workbook,
        id: crypto.randomUUID(),
        label: "Later workbook",
      });
      await press(
        '.message-wrap:last-child.user-wrap button[aria-label="Branch chat from this message"]',
      );
      await page.waitForFunction(() =>
        document.querySelector('[role="tab"][aria-selected="true"]')
            ?.getAttribute("data-chat") !== "owner" &&
        document.querySelector(".message.user")?.textContent?.includes(
          "Owner marker",
        )
      );
      assertEquals(
        await page.$$(".message.assistant").then((items) => items.length),
        0,
      );
      const branchId = await page.$eval(
        '[role="tab"][aria-selected="true"]',
        (el) => el.getAttribute("data-chat"),
      );
      const copied = JSON.parse(
        (await storage.get("tidepool:canvas:" + branchId))!,
      );
      assertEquals(
        copied.active.map((item: { message: unknown }) => item.message),
        [workbook],
      );
      assertEquals(copied.history, []);
      await page.waitForSelector('.session-panel button[title="Workbook"]');
      assertEquals(
        await page.$('.session-panel button[title="Later workbook"]'),
        null,
      );
      assertEquals(
        await Deno.readTextFile(
          root + "/workspaces/owner-chat-" + branchId +
            "/public/practice/quiz.txt",
        ),
        "first grader",
      );
      assert(host.ownerCanvasSnapshot!(ownerSession)?.includes("Later grader"));
      const branchSession = "named-conversation-" + branchId;
      const savedPrompt = (await store.loadActive(branchSession)).at(-1)!;
      assertEquals(savedPrompt.role, "user");
      await page.reload();
      const resumePrompt = '.message-wrap:last-child.user-wrap button[aria-label="Resume chat at this point"]';
      await page.waitForSelector(resumePrompt, { visible: true });
      const ownerBranch = '#nav-children-chat .chat-row:has(> [title="Owner chat"]) + ul.branches [data-chat-id="' + branchId + '"] > .destination';
      const ownerBranchButton = await page.waitForSelector(ownerBranch);
      assertEquals(await ownerBranchButton!.evaluate(el => el.getAttribute("title")), "Branched at Owner marker");
      assertEquals(await page.$(branchButton), null);
      await press(resumePrompt);
      await page.waitForFunction(() => document.querySelector(".message.assistant")?.textContent?.includes("Saved owner reply."));
      const branchRows = await store.loadActive(branchSession);
      assertEquals(branchRows.filter(row => row.role === "user").map(row => row.message_id), [savedPrompt.message_id]);
      assertEquals(branchRows.at(-1)?.content, "Saved owner reply.");
      assertEquals(await page.$(resumePrompt), null);
      await press('[role="tab"][data-chat="owner"]');
      await press('button[aria-label="Delete last response"]');
      await page.waitForFunction(() =>
        document.querySelectorAll(".message").length === 1 &&
        !document.querySelector(".message.assistant")
      );
      await say("Continue after editing");
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "Continued from selected history.",
        )
      );
      await page.reload();
      await page.waitForFunction(() =>
        document.querySelector(".message-list")?.textContent?.includes(
          "Continued from selected history.",
        )
      );
      assertEquals(await page.$$(".message").then((items) => items.length), 3);
      await press(rewind);
      await press(
        '.message-wrap:last-child.user-wrap button[aria-label="Resume chat at this point"]',
      );
      await page.waitForFunction(() =>
        document.activeElement?.matches(".input-bar textarea") &&
        document.querySelectorAll(".message").length === 2
      );
    } finally {
      await browser.close();
      await host.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});
