import { assert, assertEquals, assertRejects } from "@std/assert";
import { join } from "@std/path";
import puppeteer from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { namedConversations } from "../../src/core/named_records.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import {
  namedConversationSessionId,
  readNamedConversationContext,
  resetNamedConversation,
  startNamedConversationTurn,
} from "../../src/gateway/named_conversation_turns.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import { registerTidepoolChats } from "../../src/gateway/startup/services/tidepool_chats.ts";
import { registerTidepoolProjects } from "../../src/gateway/startup/services/tidepool_projects.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";
import type { TidepoolProject } from "../../src/tools/tidepool/project_protocol.ts";

const chrome = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name:
    "Projects collect chat links, Canvas outputs, images, and binary files and retain copies after chat deletion",
  ignore: !chrome,
  async fn() {
    const root = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    // Use the same key for the fixture's authenticated HTTP and browser requests.
    const key = crypto.randomUUID();
    const tidepool = createA2UIHost({ sessionKey: key });
    const records = namedConversations(root);
    const messages = createMessageStore(storage);
    const chatId = crypto.randomUUID();
    const name = "Project source";
    records.apply(crypto.randomUUID(), [{
      id: chatId,
      expectedVersion: 0,
      name,
    }]);
    await resetNamedConversation(storage, chatId);
    const previous =
      (await readNamedConversationContext(storage, chatId)).contextId;
    await resetNamedConversation(storage, chatId);
    const current =
      (await readNamedConversationContext(storage, chatId)).contextId;
    const workspace = (id: string) =>
      join(root, "workspaces", "owner-chat-" + id);
    const workspaces = [chatId, previous, current].map(workspace);
    const sibling = workspace(crypto.randomUUID());
    const pendingId = crypto.randomUUID();
    records.apply(crypto.randomUUID(), [{
      id: pendingId,
      expectedVersion: 0,
      name: "Interrupted cleanup",
    }]);
    records.apply(crypto.randomUUID(), [{
      id: pendingId,
      expectedVersion: 1,
      deleted: true,
    }]);
    await storage.set("tidepool:deleted-workspace:" + pendingId, "pending");
    for (const path of [...workspaces, sibling, workspace(pendingId)]) {
      await Deno.mkdir(path, { recursive: true });
      await Deno.writeTextFile(join(path, "notes.txt"), "workspace notes");
    }
    const raster =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/7X6xzAAAAABJRU5ErkJggg==";
    await messages.append({
      session_id: namedConversationSessionId(current),
      role: "assistant",
      content: "Generated image.",
      classification: "PUBLIC",
      generatedImage: { media_type: "image/png", data: raster },
    });
    const html = "<p>Original project result</p>";
    await storage.set(
      "tidepool:canvas:" + current,
      JSON.stringify([{
        type: "canvas_render_html",
        id: crypto.randomUUID(),
        label: "Saved result",
        html,
      }]),
    );
    const hookRunner = createHookRunner(createPolicyEngine());
    const registry = createProviderRegistry();
    const config = {
      models: {
        primary: { provider: "openai", model: "fixture" },
        providers: { openai: { apiKey: "fixture" } },
      },
      channels: {},
      classification: { mode: "personal" as const },
    };
    registerTidepoolChats({
      host: tidepool,
      storage,
      baseDir: root,
      messages,
      registry,
      hookRunner,
      factory: createOrchestratorFactory(config, root, undefined, storage),
      mainModel: () => "default",
    });
    registerTidepoolProjects(tidepool, {
      storage,
      baseDir: root,
      messages,
      ownerContextId: () => undefined,
    });
    const raw = new Uint8Array([0, 1, 127, 128, 255]);
    const file = join(root, "sample.bin");
    await Deno.writeFile(file, raw);
    const downloads = join(root, "downloads");
    await Deno.mkdir(downloads);
    let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
    let reservation: ReturnType<typeof startNamedConversationTurn>;
    try {
      await tidepool.start(0);
      const origin = "http://127.0.0.1:" + tidepool.port;
      const unauthenticated = await fetch(origin + "/projects");
      assertEquals(unauthenticated.status, 401);
      await unauthenticated.body?.cancel();
      browser = await puppeteer.launch({
        executablePath: chrome,
        args: ["--no-sandbox"],
      });
      const page = await browser.newPage();
      const browserSession = await page.createCDPSession();
      await browserSession.send("Browser.setDownloadBehavior", {
        behavior: "allow",
        downloadPath: downloads,
      });
      await page.setViewport({ width: 1440, height: 820 });
      await page.goto(origin + "/?key=" + key);
      const projectNav = '.nav-item[title="Projects"]';
      assertEquals(
        await page.$eval(
          projectNav,
          (row) =>
            row.previousElementSibling?.previousElementSibling?.getAttribute(
              "title",
            ),
        ),
        "Chats",
      );
      await page.focus(projectNav);
      await page.keyboard.press("Enter");
      const projects = ".projects-screen";
      const dialog = '[role="dialog"]';
      const create = async (title: string) => {
        await page.locator(projects + " button::-p-text(New project)").click();
        await page.type("#project-name", title);
        await page.keyboard.press("Enter");
        await page.waitForSelector(dialog, { hidden: true });
      };
      await create("Another project");
      await page.setViewport({ width: 760, height: 780 });
      await create("Research");
      await page.click('.nav-item[title="Chats"]');
      const row = `[data-chat-id="${chatId}"]`;
      await page.waitForSelector(row);
      await page.click(row + " .destination");
      const add = async (button: string) => {
        await page.waitForSelector(button, { visible: true });
        await page.focus(button);
        await page.keyboard.press("Enter");
        await page.waitForFunction(() =>
          document.querySelector("#destination-project")?.children.length === 2
        );
        const values = await page.$$eval(
          "#destination-project option",
          (options) =>
            options.map((option) => ({
              id: (option as HTMLOptionElement).value,
              name: option.textContent,
            })),
        );
        await page.select(
          "#destination-project",
          values.find((option) => option.name === "Research")!.id,
        );
        await page.locator(dialog + " button::-p-text(Add)").click();
        await page.waitForSelector(dialog, { hidden: true });
      };
      await page.hover(row);
      await add(row + ' button[aria-label="Add Project source to project"]');
      const narrowPanel = ".session-panel details";
      await page.focus(narrowPanel + " summary");
      await page.keyboard.press("Enter");
      await add(
        narrowPanel + ' button[aria-label="Add Saved result to project"]',
      );
      await add(narrowPanel + ' button[aria-label="Add Image 1 to project"]');

      await page.click(projectNav);
      await page.waitForSelector("#active-project");
      const projectList = await fetch(origin + "/projects", {
        headers: { Authorization: "Bearer " + key },
      });
      const saved: TidepoolProject[] = await projectList.json();
      const project = saved.find((entry) => entry.name === "Research")!;
      assertEquals(project.items.map((item) => item.kind), [
        "chat",
        "canvas",
        "image",
      ]);
      assertEquals(
        saved.find((entry) => entry.name === "Another project")?.items,
        [],
      );
      // Chat links are resolved against live jail policy, while explicitly
      // copied Canvas and image outputs retain their independent lifecycle.
      await storage.set("tidepool:jail:" + chatId, "true");
      const privateView = await fetch(origin + "/projects", { headers: { Authorization: "Bearer " + key } });
      const visible = (await privateView.json() as TidepoolProject[]).find(p => p.id === project.id)!;
      assertEquals(visible.items.map(item => item.kind), ["canvas", "image"]);
      assert(!JSON.stringify(visible.items).includes(name));
      await storage.set("tidepool:jail:" + chatId, "false");
      await page.select("#active-project", project.id);
      const [chooser] = await Promise.all([
        page.waitForFileChooser(),
        page.locator(projects + " button::-p-text(Add files)").click(),
      ]);
      await chooser.accept([file]);
      await page.waitForSelector(
        projects + ' button[aria-label="Download sample.bin"]',
      );
      await page.reload();
      await page.waitForSelector("#active-project");
      await page.select("#active-project", project.id);
      await page.waitForSelector(
        projects + ' button[aria-label="Download sample.bin"]',
      );
      await page.click(projects + ' button[aria-label="Download sample.bin"]');
      const downloaded = join(downloads, "sample.bin");
      for (let attempt = 0; attempt < 100; attempt++) {
        if (await Deno.stat(downloaded).catch(() => undefined)) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assertEquals(await Deno.readFile(downloaded), raw);
      await assertRejects(
        () => Deno.stat(workspace(pendingId)),
        Deno.errors.NotFound,
      );
      assertEquals(
        await storage.get("tidepool:deleted-workspace:" + pendingId),
        null,
      );

      await page.click(projects + ' button[aria-label="Open Project source"]');
      await page.waitForSelector(row);
      await page.evaluate(() =>
        localStorage.setItem("triggerfish.tidepool.chatDeleteChoice", "delete")
      );
      await page.hover(row);
      const remove = row + ' button[aria-label="Delete Project source"]';
      await page.focus(remove);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() =>
        document.querySelector('[aria-label="Delete chat?"]')?.textContent
          ?.includes("deletes its workspace files")
      );
      await page.keyboard.press("Escape");
      assert(
        await page.$eval(remove, (button) => button === document.activeElement),
      );
      reservation = startNamedConversationTurn(root, chatId);
      assert(reservation);
      await page.keyboard.press("Enter");
      await page.locator('[aria-label="Delete chat?"] button::-p-text(OK)')
        .click();
      await page.waitForSelector(row, { hidden: true });
      assert(reservation.signal.aborted);
      assertEquals(await storage.get("tidepool:deleted-workspace:" + chatId), "pending");
      for (const path of workspaces) {
        assert((await Deno.stat(path)).isDirectory);
      }
      reservation.finish();
      for (const path of workspaces) {
        for (let attempt = 0; attempt < 100; attempt++) {
          if (!(await Deno.stat(path).catch(() => undefined))) break;
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
      }
      assert((await Deno.stat(sibling)).isDirectory);
      await page.click(projectNav);
      await page.waitForSelector("#active-project");
      await page.select("#active-project", project.id);
      await page.click(projects + ' button[aria-label="Open Saved result"]');
      const frame = await (await page.waitForSelector(dialog + " iframe"))!
        .contentFrame();
      await frame?.waitForSelector("p");
      assertEquals(
        await frame?.$eval("p", (paragraph) => paragraph.textContent),
        "Original project result",
      );
    } finally {
      reservation?.finish();
      await browser?.close();
      await tidepool.stop();
      await storage.close();
      await Deno.remove(root, { recursive: true });
    }
  },
});
