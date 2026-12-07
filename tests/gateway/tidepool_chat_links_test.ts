import { assert, assertEquals } from "@std/assert";
import puppeteer from "puppeteer-core";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name: "Tidepool opens chat website links outside the conversation",
  ignore: !executablePath,
  async fn() {
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey });
    const site = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response("External link fixture"),
    );
    const website = `http://127.0.0.1:${site.addr.port}`;
    const markdownLink = `${website}/markdown`;
    const htmlLink = `${website}/html`;
    let browser;
    try {
      await host.start(0);
      browser = await puppeteer.launch({
        executablePath,
        args: ["--no-sandbox"],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1440, height: 900 });
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      await page.waitForFunction(() =>
        document.querySelector(".gateway-status")?.textContent?.includes(
          "Gateway connected",
        )
      );
      const chatLocation = page.url();
      host.broadcastChatEvent({
        type: "chat_history",
        entries: [{
          role: "assistant",
          timestamp: Date.now(),
          text: [
            `[Markdown link](${markdownLink})`,
            `<a href="${htmlLink}" target="_self" rel="opener">HTML link</a>`,
            "[In-page link](#chat)",
            '<a href="javascript:void(0)">Unsafe URL</a>',
          ].join("\n\n"),
        }],
      });

      for (
        const [width, url, keyboard] of [
          [1440, markdownLink, false],
          [600, htmlLink, true],
        ] as const
      ) {
        await page.setViewport({ width, height: 900 });
        const link = `.message-content a[href="${url}"]`;
        await page.waitForSelector(link, { visible: true });
        if (keyboard) {
          await page.focus(link);
          await page.keyboard.press("Enter");
        } else {
          await page.click(link);
        }
        const destination = await browser.waitForTarget(
          (target) => target.url() === url,
          { timeout: 5000 },
        );
        const tab = await destination.page();
        assert(tab);
        try {
          assertEquals(
            await tab.evaluate(() => ({
              referrer: document.referrer,
              hasOpener: document.defaultView?.opener !== null,
            })),
            { referrer: "", hasOpener: false },
          );
          assertEquals(page.url(), chatLocation);
          assert(await page.$(".input-bar textarea"));
        } finally {
          await tab.close();
        }
      }

      assertEquals(
        await page.$eval(
          '.message-content a[href="#chat"]',
          (link) => link.getAttribute("target"),
        ),
        null,
      );
      assertEquals(
        await page.$('.message-content a[href^="javascript:"]'),
        null,
      );
    } finally {
      await browser?.close();
      await host.stop();
      await site.shutdown();
    }
  },
});
