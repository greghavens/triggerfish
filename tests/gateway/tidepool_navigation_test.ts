import { assert, assertEquals } from "@std/assert";
import puppeteer from "puppeteer-core";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";
import {
  createTidepoolToolExecutor,
  createTidePoolTools,
} from "../../src/tools/tidepool/mod.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name:
    "Navigation expands each section below its own row and preserves an open Canvas",
  ignore: !executablePath,
  async fn() {
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey });
    const tools = createTidepoolToolExecutor(() => createTidePoolTools(host));
    await host.start(0);
    const browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox"],
    });
    try {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      await page.waitForSelector(".chat-history");
      const result = await tools("tidepool_render_html", {
        html: '<button onclick="this.textContent=1">0</button>',
        label: "Counter",
      });
      assert(result?.includes("window loaded"), result ?? undefined);
      const iframe = "#canvas-owner iframe";
      const frame = await (await page.waitForSelector(iframe))!.contentFrame();
      assert(frame);
      await frame.click("button");
      for (const width of [1280, 800, 600]) {
        await page.setViewport({ width, height: 800 });
        const buttons = page.locator(".nav-bar");
        await buttons.wait();
        const geometry = () =>
          page.$$eval(".nav-item", (items) =>
            items.map((item) => {
              const { x, width, height } = item.getBoundingClientRect();
              return [item.textContent?.trim(), x, width, height];
            }));
        const expected = await geometry();
        for (
          const name of [
            "Agents",
            "Workflows",
            "Settings",
            "Health",
            "Logs",
            "Tools",
            "Memory",
            "Sentinel",
            "Chats",
          ]
        ) {
          const row = `.nav-item[title="${name}"]`;
          await page.click(row);
          assertEquals(await geometry(), expected);
          const submenu = await page.$eval(row, (node) => node.getAttribute("aria-controls"));
          const expanded = await page.$$(".nav-children:not([hidden])");
          assertEquals(expanded.length, submenu ? 1 : 0);
          assertEquals(await page.$(".nav-bar aside, .nav-bar .session-card, .nav-bar .workflow-list, .nav-bar .empty"), null);
          if (name === "Sentinel") {
            await page.waitForSelector(".queue .empty", { visible: true });
            assertEquals(await page.$(".queue .case-hints, .queue [name=workerLimit]"), null);
            const settings = page.locator("h3 button::-p-text(Case settings)");
            await settings.click();
            await page.waitForSelector(".case-settings .case-hints", { visible: true });
            await settings.click();
            await page.waitForSelector(".case-settings", { hidden: true });
          }
          if (name === "Agents") {
            assertEquals(submenu, null);
            await page.waitForSelector("main .session-list", { visible: true });
          }
          if (name === "Workflows") {
            assertEquals(await page.$$eval("#nav-children-workflows > button", items => items.map(i => i.textContent?.trim())), ["Run history", "Saved workflows"]);
            await page.click('#nav-children-workflows button[title="Saved workflows"]');
            await page.waitForSelector("main .workflow-list .empty", { visible: true });
            await page.click('#nav-children-workflows button[title="Run history"]');
          }
          if (submenu) {
            const panel = `#${submenu}`;
            await page.waitForSelector(`${panel} .destination`, { visible: true });
            assert(await page.$eval(panel, (node) => {
              const row = node.previousElementSibling!;
              const next = node.nextElementSibling!;
              const bounds = node.getBoundingClientRect();
              return row.getAttribute("aria-controls") === node.id &&
                row.getBoundingClientRect().bottom === bounds.top &&
                bounds.height > 0 && bounds.bottom <= next.getBoundingClientRect().top;
            }));
            await page.focus(row);
            await page.keyboard.press("Enter");
            await page.waitForSelector(panel, { hidden: true });
            await page.keyboard.press("Space");
            await page.waitForSelector(panel, { visible: true });
          }
        }
      }
      assertEquals(await frame.$eval("button", (b) => b.textContent), "1");
      await page.click('button[aria-label="Collapse Canvas"]');
      await page.waitForSelector(iframe, { hidden: true });
      await page.click('button[aria-label="Expand Canvas"]');
      assertEquals(await frame.$eval("button", (b) => b.textContent), "1");
      await tools("tidepool_resize", { width_percent: 0 });
      await page.waitForSelector(iframe, { hidden: true });
      await tools("tidepool_resize", { width_percent: 35 });
      await page.waitForSelector(iframe, { visible: true });
      const share = await page.$eval(
        "#canvas-owner",
        (slot) =>
          slot.getBoundingClientRect().width /
          slot.parentElement!.getBoundingClientRect().width,
      );
      assert(Math.abs(share - 0.35) < 0.01);
      assertEquals(await frame.$eval("button", (b) => b.textContent), "1");
    } finally {
      await browser.close();
      await host.stop();
    }
  },
});
