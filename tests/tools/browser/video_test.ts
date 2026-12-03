import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../src/core/types/tool.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import {
  createBrowserToolExecutor,
  createBrowserTools,
} from "../../../src/tools/browser/tools/tools.ts";

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Managed video requires POST, displays chapter and action pixels in a playable WebM, and fences document, tab, owner and resource provenance",
  ignore: !chromiumPath,
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (request) => {
        if (request.headers.get("upgrade") === "websocket") {
          const { socket, response } = Deno.upgradeWebSocket(request);
          socket.onmessage = () => socket.close();
          return response;
        }
        return new Response(
          "<body style='background:lime'><button>test</button></body>",
          { headers: { "content-type": "text/html" } },
        );
      },
    );
    const url = `http://video.fixture.invalid:${server.addr.port}/`;
    const other = `http://child.fixture.invalid:${server.addr.port}/`;
    let domainAccess = true;
    const basePolicy = createDomainPolicy({
      allowList: ["video.fixture.invalid", "child.fixture.invalid"],
      denyList: [],
      classifications: {},
    });
    const domainPolicy = {
      ...basePolicy,
      isAllowed: (u: string) => domainAccess && basePolicy.isAllowed(u),
    };
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir: dir,
      headless: true,
      launchArgs: ["--no-sandbox"],
      storage: createMemoryStorage(),
      domainPolicy,
      getSessionTaint: () => "PUBLIC",
      egressResolver: () => Promise.resolve({ ok: true, value: "127.0.0.1" }),
    });
    try {
      const launched = await manager.launch("video", "PUBLIC");
      assert(launched.ok, launched.ok ? "" : launched.error);
      const page = launched.value.page as Page;
      const browser = createBrowserTools({
        page,
        domainPolicy,
        getSessionTaint: () => "PUBLIC",
        dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.50" }),
      });
      assert((await browser.navigate(url)).ok);
      const execute = createBrowserToolExecutor(browser);
      let owner = true;
      const ownerScope = {};
      const invoke = async (
        name: string,
        args: Record<string, unknown> = {},
        approved = true,
      ) => {
        const commits: ((s: string) => Promise<void>)[] = [];
        const grants: (() => boolean)[] = [];
        const lifetime = new AbortController();
        const ctx: ToolExecutionContext = {
          signal: lifetime.signal,
          isDispatchCurrent: () =>
            !lifetime.signal.aborted && grants.every((cb) => cb()),
          browserSessionScope: ownerScope,
          isBrowserSessionCurrent: () => owner,
          bindResponseSource: (cb) => grants.push(cb),
          afterApprovedResponse: (cb) => commits.push(cb),
        };
        const result = await execute(name, { url, ...args }, ctx);
        assert(result);
        if (approved && !result.startsWith("Error:")) {
          for (const commit of commits) {
            await commit(result);
          }
        }
        lifetime.abort();
        return { result, current: () => grants.every((cb) => cb()) };
      };
      const refused = async (
        name: string,
        args: Record<string, unknown> = {},
      ) => assertStringIncludes((await invoke(name, args)).result, "Error:");
      await refused("browser_video_start", { filename: "../unsafe.webm" });
      assertStringIncludes(
        (await execute("browser_video_start", { url }))!,
        "Error:",
      );
      await invoke("browser_video_start", {}, false);
      await refused("browser_video_stop");
      const start = await invoke("browser_video_start", {
        filename: "review.webm",
      });
      assertEquals(start.result, "Recording started.");
      await refused("browser_video_start");
      await refused("browser_video_chapter", {
        title: "missing duration",
        duration: 1,
      });
      await invoke("browser_video_show_actions", {
        position: "top-right",
        duration: 1500,
      });
      assert(
        !(await invoke("browser_click", { selector: "button" })).result
          .startsWith("Error:"),
      );
      await new Promise((r) => setTimeout(r, 450));
      await invoke("browser_video_hide_actions");
      await invoke("browser_video_chapter", {
        title: "Review",
        description: "Page ready",
        duration: 450,
      });
      const stop = await invoke("browser_video_stop");
      assert(!stop.result.startsWith("Error:"), stop.result);
      const movie = JSON.parse(stop.result);
      assertEquals(movie.mimeType, "video/webm");
      assertEquals(movie.filename, "review.webm");
      assertEquals(movie.byteLength, atob(movie.data).length);
      // Use the browser's video decoder, rather than checking only EBML magic.
      const viewer = await page.browserContext().newPage();
      try {
        const decoded = await viewer.evaluate(async (data: string) => {
          const player = document.createElement("video");
          const bitmap = document.createElement("canvas");
          const loaded = new Promise<void>((resolve, reject) => {
            player.onloadeddata = () => resolve();
            player.onerror = () => reject(new Error("video decode failed"));
          });
          player.src = URL.createObjectURL(
            new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], {
              type: "video/webm",
            }),
          );
          await loaded;
          bitmap.width = player.videoWidth;
          bitmap.height = player.videoHeight;
          const ctx = bitmap.getContext("2d")!;
          let renderedPage = false, chapter = false, action = false;
          for (let t = 0.02; t < player.duration; t += 0.10) {
            const seeked = new Promise<void>((resolve) => {
              player.onseeked = () => resolve();
            });
            player.currentTime = t;
            await seeked;
            ctx.drawImage(player, 0, 0);
            const center = ctx.getImageData(200, 170, 1, 1).data;
            if (center[1] > 170) renderedPage = true;
            if (center[1] < 90) chapter = true;
            // The viewport is letterboxed; the badge extends over the black
            // right margin. Detect its white letters on the top-right.
            const pixels = ctx.getImageData(562, 14, 66, 30).data;
            if (
              center[1] > 170 &&
              pixels.some((v, i) =>
                i % 4 === 0 && v > 170 && pixels[i + 1] > 170 &&
                pixels[i + 2] > 170
              )
            ) action = true;
          }
          URL.revokeObjectURL(player.src);
          return {
            w: player.videoWidth,
            h: player.videoHeight,
            renderedPage,
            chapter,
            action,
          };
        }, movie.data);
        assertEquals(decoded, {
          w: 640,
          h: 360,
          renderedPage: true,
          chapter: true,
          action: true,
        });
      } finally {
        await viewer.close();
      }
      assert(stop.current());
      domainAccess = false;
      assert(!stop.current());
      domainAccess = true;
      // The original owner's authority cannot substitute for the current caller.
      await invoke("browser_video_start");
      assertStringIncludes(
        (await execute("browser_video_stop", { url }, {
          isBrowserSessionCurrent: () => false,
          bindResponseSource() {},
          afterApprovedResponse() {},
        }))!,
        "Error:",
      );
      assertStringIncludes(
        (await execute("browser_video_stop", { url }, {
          browserSessionScope: {},
          isBrowserSessionCurrent: () => true,
          bindResponseSource() {},
          afterApprovedResponse() {},
        }))!,
        "Error:",
      );
      assert(!(await invoke("browser_video_stop")).result.startsWith("Error:"));
      await invoke("browser_video_start");
      const otherWrapper = createBrowserToolExecutor(createBrowserTools({
        page,
        domainPolicy,
        getSessionTaint: () => "PUBLIC",
        dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.50" }),
      }));
      await otherWrapper("browser_snapshot", { url }, {
        browserSessionScope: {},
      });
      await refused("browser_video_stop");
      const shot = await page.screenshot({ type: "png" });
      const bigFrame = new Uint8Array(3 * 1024 * 1024);
      bigFrame.set(shot);
      Object.defineProperty(page, "screenshot", {
        configurable: true,
        value: () => Promise.resolve(bigFrame),
      });
      try {
        await invoke("browser_video_start");
        await new Promise((r) => setTimeout(r, 700));
        const capped = JSON.parse((await invoke("browser_video_stop")).result);
        assert(capped.limited);
        assert(capped.durationMs > 0 && capped.byteLength > 100);
      } finally {
        Reflect.deleteProperty(page, "screenshot");
      }

      owner = false;
      assert(!stop.current());
      owner = true;
      await invoke("browser_video_start");
      const original =
        JSON.parse((await execute("browser_tab_list", {}))!).active;
      const next = await invoke("browser_tab_new", { url });
      assert(!next.result.startsWith("Error:"));
      await invoke("browser_tab_select", { tab: original });
      await refused("browser_video_stop");
      assert(!stop.current());
      await invoke("browser_video_start");
      await page.reload({ waitUntil: "domcontentloaded" });
      await refused("browser_video_stop");
      await invoke("browser_video_start");
      owner = false;
      await refused("browser_video_stop");
      owner = true;
      await refused("browser_video_stop");
      await invoke("browser_video_start");
      await page.evaluate(async (other: string) => {
        const frame = document.createElement("iframe");
        const loaded = new Promise<void>((r) => {
          frame.onload = () => r();
        });
        frame.src = other;
        document.body.append(frame);
        await loaded;
      }, other);
      await refused("browser_video_stop");
      await refused("browser_video_start");
      await page.evaluate(() => document.querySelector("iframe")?.remove());
      // The main realm could retain data received from the detached frame.
      await refused("browser_video_start");
      const tryVisualFromNewWrapper = (target: Page) =>
        createBrowserToolExecutor(createBrowserTools({
          page: target,
          domainPolicy,
          dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.50" }),
        }))("browser_video_start", { url }, {
          browserSessionScope: ownerScope,
          isBrowserSessionCurrent: () => true,
          bindResponseSource() {},
          afterApprovedResponse() {},
        });
      assertStringIncludes((await tryVisualFromNewWrapper(page))!, "Error:");
      const latePage = await page.browserContext().newPage();
      try {
        await latePage.goto(url, { waitUntil: "domcontentloaded" });
        assertStringIncludes(
          (await tryVisualFromNewWrapper(latePage))!,
          "Error:",
        );
      } finally {
        await latePage.close();
      }

      const fresh = await invoke("browser_tab_new", { url });
      assert(!fresh.result.startsWith("Error:"));
      await invoke("browser_video_start");
      const freshPage = (await page.browserContext().pages()).findLast((p) =>
        p.url() === url && p !== page
      )!;
      await freshPage.evaluate(async () => {
        const w = new Worker(
          URL.createObjectURL(
            new Blob(["postMessage(1)"], { type: "application/javascript" }),
          ),
        );
        await new Promise<void>((resolve, reject) => {
          w.onmessage = () => resolve();
          w.onerror = () => reject(new Error("worker fixture"));
        });
        w.terminate();
      });
      await refused("browser_video_stop");
      await refused("browser_video_start");
      const newFixturePage = async () => {
        const before = await page.browserContext().pages();
        await invoke("browser_tab_new", { url });
        return (await page.browserContext().pages()).find((p) =>
          !before.includes(p)
        )!;
      };
      const socketPage = await newFixturePage();
      await socketPage.evaluate(async (remote: string) => {
        const socket = new WebSocket(remote);
        await new Promise<void>((resolve, reject) => {
          socket.onopen = () => {
            socket.close();
            resolve();
          };
          socket.onerror = () => reject(new Error("WebSocket fixture failed"));
        });
      }, other.replace("http:", "ws:"));
      assertStringIncludes(
        (await tryVisualFromNewWrapper(socketPage))!,
        "Error:",
      );
      const swapped = await newFixturePage();
      const frame = swapped.mainFrame();
      const replacement = await swapped.createCDPSession();
      Object.defineProperty(frame, "client", {
        configurable: true,
        value: replacement,
      });
      try {
        assertStringIncludes(
          (await tryVisualFromNewWrapper(swapped))!,
          "Error:",
        );
      } finally {
        Reflect.deleteProperty(frame, "client");
        await replacement.detach();
      }
      // Restoring the original connection cannot reconstruct the missing interval.
      assertStringIncludes((await tryVisualFromNewWrapper(swapped))!, "Error:");
    } finally {
      await manager.close("video");
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
