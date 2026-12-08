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
      await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      await page.waitForSelector(".chat-history");
      async function checkChatGeometry(width: number) {
        await page.setViewport({ width, height: 900 });
        const bounds = await page.evaluate(() => {
          const list = document.querySelector(".message-list")!.getBoundingClientRect();
          const column = document.querySelector(".message-column")!.getBoundingClientRect();
          const composer = document.querySelector(".input-bar")!.getBoundingClientRect();
          const viewport = document.querySelector(".message-list")!;
          if (viewport.scrollWidth > viewport.clientWidth) throw Error("Horizontal transcript overflow");
          const region = document.querySelector(".chat-screen")!.getBoundingClientRect();
          const panel = document.querySelector(".session-panel")!.getBoundingClientRect();
          const main = document.querySelector(".chat-main")!.getBoundingClientRect();
          return { topInset: list.top - main.top, panelGap: panel.left - list.right,
            pane: region.width, sideBySide: panel.left >= list.right, panelWidth: panel.width,
            outerRight: region.right - panel.right, left: column.left - list.left, right: list.right - column.right,
            composerLeft: composer.left - list.left, composerRight: list.right - composer.right };
        });
        const inset = Math.max(16, Math.min(100, (bounds.pane - 736) / 2));
        assertEquals(bounds.topInset, 16);
        if (bounds.sideBySide) {
          assertEquals(bounds.panelGap, 16);
          assertEquals(bounds.panelWidth, 176);
          assertEquals(bounds.outerRight, 16);
        }
        const right = bounds.sideBySide ? 16 : inset;
        assert(Math.abs(bounds.right - right) < 1 && Math.abs(bounds.composerRight - right) < 1, JSON.stringify(bounds));
        for (const edge of [bounds.left, bounds.composerLeft]) {
          assert(Math.abs(edge - inset) < 1, JSON.stringify({ width, ...bounds }));
        }
      }
      for (const width of [600, 1440, 5120]) await checkChatGeometry(width);
      await page.waitForSelector(".session-panel .wide .empty", {visible: true});
      const composerBorder = () => page.$eval(".input-bar", node => getComputedStyle(node).borderColor);
      const resting = await composerBorder();
      await page.click(".input-bar textarea");
      assertEquals(await page.$eval(".input-bar textarea", node => getComputedStyle(node).outlineStyle), "none");
      const focused = await composerBorder();
      assert(focused !== resting && focused !== "rgb(61, 255, 192)", focused);
      await page.keyboard.press("Tab");
      assertEquals(await page.$eval(".send-btn", node => getComputedStyle(node).outlineStyle), "solid");
      const rawHtml = '<!doctype html><html><head><style>body{margin:0;color:#172033}</style></head><body><button onclick="this.textContent=1">0</button></body></html>';
      const result = await tools("tidepool_render_html", {
        html: rawHtml,
        label: "Counter",
      });
      assert(result?.includes("window loaded"), result ?? undefined);
      const iframe = "#canvas-owner iframe";
      const frame = await (await page.waitForSelector(iframe))!.contentFrame();
      assert(frame);
      assertEquals(await page.$eval(iframe, element => (element as HTMLIFrameElement).srcdoc), rawHtml);
      assertEquals(await frame.evaluate(() => getComputedStyle(document.body).padding), "0px");
      assertEquals(await page.$eval(iframe, element => getComputedStyle(element).backgroundColor), "rgb(255, 255, 255)");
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
            "Projects",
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
          if (name !== "Chats") {
            // Each active view identifies itself with the same title geometry.
            const titles = await page.$$eval("main h1", (headings) => headings
              .filter((heading) => heading.getClientRects().length)
              .map((heading) => [getComputedStyle(heading).fontSize, getComputedStyle(heading).fontWeight]));
            assertEquals(titles, [["20px", "600"]], name);
          }
          const navStyle = await page.$eval(row, (button) => {
            const style = getComputedStyle(button);
            return [style.backgroundColor, style.color, button.getAttribute("aria-current")];
          });
          assertEquals(navStyle, ["rgb(26, 34, 48)", "rgb(208, 220, 232)", "page"]);
          if (name === "Health") {
            assertEquals(await page.$eval(".overall-label", (node) =>
              getComputedStyle(node.previousElementSibling!).animationName), "none");
          }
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
                node.querySelector(".destination")!.getBoundingClientRect().top - bounds.top === 8 &&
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
      for (const width of [600, 1440, 5120]) await checkChatGeometry(width);
      host.broadcastChatEvent({
        type: "chat_history",
        messages: Array.from({length: 60}, (_, index) => ({
          role: index % 2 ? "assistant" : "user", text: index === 1 ? "y".repeat(8000) : `Turn ${index}`, timestamp: Date.now(),
        })),
      });
      await page.waitForFunction(() => document.querySelectorAll(".message-time").length === 60);
      await page.$eval(".message-list", (node) => { node.scrollTop = node.scrollHeight / 2; });
      await page.waitForFunction(() => {
        const meter = document.querySelector('.scroll-position[role="meter"]');
        return meter && Number(meter.getAttribute("aria-valuenow")) > 0 && meter.querySelector(".in-view");
      });
      await checkChatGeometry(5120);
      await page.$eval(".message-list", (node) => { node.scrollTop = node.scrollHeight; });
      await page.waitForSelector(".scroll-position", {hidden: true});
      const filePath = "scratch/very-long-inventory-report-for-this-workspace.json";
      const fileChange = `button[title="${filePath}"]`;
      for (const [name, result] of [
        ["write_file", `Wrote 35 bytes to ${filePath}`], ["edit_file", "Error: file missing"],
        ["read_file", "Wrote 35 bytes to misleading.ts"],
      ]) {
        host.broadcastChatEvent({ type: "tool_call", name, args: {} });
        host.broadcastChatEvent({ type: "tool_result", name, result, blocked: false });
      }
      const wideChange = `.session-panel .wide ${fileChange}`;
      await page.waitForSelector(wideChange, { visible: true });
      assertEquals(
        await page.$eval(wideChange, (row) => {
          const path = row.querySelector("span")!;
          const label = row.querySelector("small")!;
          const range = document.createRange();
          range.selectNodeContents(path);
          const pathWraps = range.getClientRects().length > 1;
          range.selectNodeContents(label);
          const labelFits = range.getClientRects().length === 1 &&
            range.getBoundingClientRect().right <= row.getBoundingClientRect().right;
          return [pathWraps, labelFits, label.textContent];
        }),
        [true, true, "Written"],
      );
      assertEquals(await page.$('.session-panel button[title="misleading.ts"]'), null);
      await checkChatGeometry(600);
      await page.focus(".session-panel summary");
      await page.keyboard.press("Enter");
      const narrowChange = `.session-panel details ${fileChange}`;
      await page.waitForSelector(narrowChange, { visible: true });
      assertEquals(
        await page.$eval(`${narrowChange} small`, (label) => label.textContent),
        "Written",
      );
      await page.setViewport({ width: 1440, height: 900 });
      await page.click('.session-panel .wide button[title="Counter"]');
      await page.waitForSelector(iframe, { visible: true });
      await checkChatGeometry(1440);
      assertEquals(await frame.$eval("button", (b) => b.textContent), "1");
      await tools("tidepool_resize", { width_percent: 0 });
      await page.waitForSelector(iframe, { hidden: true });
      await tools("tidepool_resize", { width_percent: 35 });
      await page.waitForSelector(iframe, { visible: true });
      await tools("tidepool_render_html", { label:"Second", html:"<h1>Second</h1>" });
      await page.waitForFunction(() => [...document.querySelectorAll<HTMLIFrameElement>(".canvas-frame")]
        .some(f => f.getBoundingClientRect().width && f.srcdoc.includes("<h1>Second</h1>")));
      await page.setViewport({width:2560,height:900});
      await page.click('.session-panel .wide button[title="Counter"]');
      await page.waitForFunction(() => document.querySelector<HTMLButtonElement>('.wide button[title="Counter"]')?.getAttribute("aria-pressed") === "true");
      assertEquals(await frame.$eval("button", (b) => [b.textContent,b.getBoundingClientRect().width > 0]), ["1",true]);
      await page.focus('.session-panel .wide button[aria-label="Delete Second"]');
      await page.keyboard.press("Enter");
      await page.waitForSelector('.session-panel .wide button[title="Second"]',{hidden:true});
      const share = await page.$eval(
        "#canvas-owner",
        (slot) =>
          slot.getBoundingClientRect().width /
          slot.parentElement!.getBoundingClientRect().width,
      );
      assert(Math.abs(share - 0.5) < 0.01);
      assertEquals(await frame.$eval("button", (b) => b.textContent), "1");
    } finally {
      await browser.close();
      await host.stop();
    }
  },
});
