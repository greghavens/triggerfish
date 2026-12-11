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
        assertEquals(expected.slice(0, 2).map(([label]) => label), ["Chats", "Code"]);
        await page.focus('.nav-item[title="Workflows"]');
        await page.keyboard.press("Tab");
        assertEquals(await page.$eval(":focus", (node) => node.getAttribute("title")), "Agents");
        for (
          const name of [
            "Code",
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
            const titles = await page.$$eval("main h1", (headings) => headings
              .filter((heading) => heading.getClientRects().length)
              .map((heading) => [getComputedStyle(heading).fontSize, getComputedStyle(heading).fontWeight]));
            assertEquals(titles, name === "Code" ? [] : [["20px", "600"]], name);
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
            const content = name === "Code" ? "ul" : ".destination";
            await page.waitForSelector(`${panel} ${content}`);
            assert(await page.$eval(panel, (node, selector) => {
              const row = node.previousElementSibling!;
              const next = node.nextElementSibling!;
              const bounds = node.getBoundingClientRect();
              return row.getAttribute("aria-controls") === node.id &&
                row.getBoundingClientRect().bottom === bounds.top &&
                node.querySelector(selector)!.getBoundingClientRect().top - bounds.top === 8 &&
                bounds.height > 0 && bounds.bottom <= next.getBoundingClientRect().top;
            }, content));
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
        entries: Array.from({length: 60}, (_, index) => ({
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
      await page.focus(narrowChange);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.activeElement?.id === "active-chat-tools" ||
        document.activeElement?.id.startsWith("message-"));
      await page.setViewport({ width: 1440, height: 900 });
      await page.focus(wideChange);
      await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.activeElement?.id === "active-chat-tools" ||
        document.activeElement?.id.startsWith("message-"));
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

Deno.test({
  name: "Recorder status recovers keyboard controls and discards stale revision replies",
  ignore: !executablePath,
  async fn() {
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey });
    let revision = 1;
    function status() {
      return { topic: "sentinel", type: "sentinel_state", caseId: "main",
        assessment: { active: false, revision, updatedAt: new Date().toISOString(), reviews: [],
          result: { tasks: [], sharedGraph: { snapshot: { nodes: [], edges: [] }, observations: [] } } } };
    }
    host.registerTopicHandler("sentinel", (request, socket) => {
      socket.send(JSON.stringify({ ...status(), requestId: request.requestId }));
    });
    await host.start(0);
    const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    try {
      for (const width of [390, 1600]) {
        revision = 1;
        const page = await browser.newPage();
        try {
          await page.setViewport({ width, height: 900 });
          await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
          await page.locator('.nav-item[title="Sentinel"]').click();
          await page.waitForSelector(".live-recorder button");
          const state = () => page.$eval(".live-recorder p", node => node.textContent);
          assert((await state())?.includes("Unknown"));
          await page.waitForFunction(() => document.querySelector(".live-recorder [role=status]")?.textContent?.includes("timed out"));
          await page.focus(".live-recorder button:last-of-type");
          await page.keyboard.press("Enter");
          await page.waitForSelector(".live-recorder button:disabled");
          host.broadcastEvent({ type: "response", sentinelTrafficCommand: "/sentinel-traffic main 1 status",
            text: JSON.stringify({ status: { active: true, address: "fixture.invalid", exchangeCount: 1 } }) });
          await page.waitForFunction(() => document.querySelector(".live-recorder p")?.textContent?.includes("fixture.invalid"));
          revision = 2;
          host.broadcastEvent(status());
          await page.waitForFunction(() => document.querySelector(".live-recorder p")?.textContent?.includes("Unknown"));
          host.broadcastEvent({ type: "response", sentinelTrafficCommand: "/sentinel-traffic main 1 status",
            text: JSON.stringify({ status: { active: true, address: "stale.invalid", exchangeCount: 1 } }) });
          await page.waitForFunction(() => !document.querySelector(".live-recorder button:disabled"));
          assert((await state())?.includes("Unknown"));
          assert(!(await state())?.includes("stale.invalid"));
        } finally { await page.close(); }
      }
    } finally {
      await browser.close();
      await host.stop();
    }
  },
});

Deno.test({
  name: "Memory search waits for the socket and unknown health cards remain readable",
  ignore: !executablePath,
  async fn() {
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey });
    const queries: unknown[] = [];
    host.registerTopicHandler("memory", (request, socket) => {
      if (request.action === "search") {
        queries.push((request.payload as Record<string, unknown>).query);
        socket.send(JSON.stringify({ topic: "memory", type: "search_results", entries: [] }));
      }
    });
    host.registerTopicHandler("health", (request, socket) => {
      if (request.action === "snapshot") socket.send(JSON.stringify({
        topic: "health", type: "snapshot", overall: "HEALTHY",
        cards: [
          { id: "new", label: "New monitor", status: "provider-specific", value: "7" },
          { id: "other", label: "Connections", status: "HEALTHY", value: "2" },
        ],
      }));
    });
    await host.start(0);
    const browser = await puppeteer.launch({ executablePath, args: ["--no-sandbox"] });
    try {
      const page = await browser.newPage();
      await page.evaluateOnNewDocument(() => {
        let handshakePending = true;
        const release = new Promise<void>(resolve => window.addEventListener("fixture-release-open", () => {
          handshakePending = false;
          resolve();
        }, { once: true }));
        // A delayed native handshake keeps readyState CONNECTING as well as
        // withholding the open event. The store consults both surfaces.
        const state = Object.getOwnPropertyDescriptor(WebSocket.prototype, "readyState")!;
        Object.defineProperty(WebSocket.prototype, "readyState", {
          ...state,
          get(this: WebSocket) {
            const native = state.get!.call(this);
            return handshakePending && native === WebSocket.OPEN ? WebSocket.CONNECTING : native;
          },
        });
        const open = Object.getOwnPropertyDescriptor(WebSocket.prototype, "onopen")!;
        Object.defineProperty(WebSocket.prototype, "onopen", {
          ...open,
          set(this: WebSocket, listener: (event: Event) => void) {
            open.set!.call(this, async (event: Event) => { await release; listener.call(this, event); });
          },
        });
      });
      for (const width of [390, 1600]) {
        const query = "receipt " + width;
        const before = queries.length;
        await page.setViewport({ width, height: 900 });
        await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}#memory`);
        await page.waitForSelector(".memory-search input");
        await page.type(".memory-search input", query);
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.querySelector(".memory-results [role=status]")?.textContent?.includes("Searching"));
        assertEquals(queries.length, before);
        await page.evaluate(() => window.dispatchEvent(new Event("fixture-release-open")));
        await page.waitForFunction(() => document.querySelector(".memory-results [role=status]")?.textContent?.includes("No memories match"));
        assertEquals(queries.slice(before), [query]);
        await page.focus('.nav-item[title="Health"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector(".metric-card .row-meta");
        const cards = await page.$$eval(".metric-card", rows => rows.map(row =>
          [".card-label", ".card-value", ".row-meta"].map(selector => row.querySelector(selector)?.textContent?.trim())));
        assertEquals(cards, [["New monitor", "7", "Unknown"], ["Connections", "2", "Healthy"]]);
        // Force a new document when the next iteration returns to the same URL.
        await page.goto("about:blank");
      }
    } finally { await browser.close(); await host.stop(); }
  },
});
