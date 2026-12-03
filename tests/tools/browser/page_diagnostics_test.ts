import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import type { Page } from "puppeteer-core";
import type { ToolExecutionContext } from "../../../src/core/types/tool.ts";
import {
  createBrowserToolExecutor,
  createBrowserTools,
} from "../../../src/tools/browser/tools/tools.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "managed Chromium collects bounded document diagnostics, simulates static asset failure, and invalidates retained data",
  ignore: !chromiumPath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    let images = 0;
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (req) => {
        const path = new URL(req.url).pathname;
        if (path === "/private.png") images++;
        return new Response(
          path === "/" ? "<button id='target'>Click</button>" : "fixture",
          {
            headers: {
              "content-type": path === "/" ? "text/html" : "text/plain",
              "cache-control": "no-store",
            },
          },
        );
      },
    );
    const url = "http://diagnostic.fixture.invalid:" + server.addr.port + "/";
    const domainPolicy = createDomainPolicy({
      allowList: ["diagnostic.fixture.invalid"],
      denyList: [],
      classifications: {},
    });
    const manager = createBrowserManager({
      chromiumPath,
      storage: createMemoryStorage(),
      profileBaseDir: dir,
      domainPolicy,
      launchArgs: ["--no-sandbox"],
      egressResolver: () => Promise.resolve({ ok: true, value: "127.0.0.1" }),
    });
    try {
      const initial = await manager.launch("diagnostics-test", "PUBLIC");
      assert(initial.ok);
      const page = initial.value.page as Page;
      const run = createBrowserToolExecutor(
        createBrowserTools({
          page,
          domainPolicy,
          getSessionTaint: () => "PUBLIC",
          dnsChecker: () => Promise.resolve({ ok: true, value: "192.0.2.1" }),
        }),
      );
      let granted = true;
      let scope: object = {};
      const disconnected = new WeakSet<object>();
      let checks: (() => boolean)[] = [];
      const call = async (
        name: string,
        args: Record<string, unknown> = {},
        release = true,
      ) => {
        const commits: ((s: string) => Promise<void>)[] = [];
        checks = [];
        const endpoint = scope;
        const context: ToolExecutionContext = {
          browserSessionScope: endpoint,
          isBrowserSessionCurrent: () => granted && !disconnected.has(endpoint),
          bindResponseSource: (c) => checks.push(c),
          afterApprovedResponse: (c) => commits.push(c),
        };
        const result = await run(name, { url, ...args }, context);
        assert(result, name);
        if (release) { for (const commit of commits) await commit(result); }
        return result;
      };
      await call("browser_navigate");
      const debuggerClient = await page.createCDPSession();
      try {
        await debuggerClient.send("Debugger.enable");
        const paused = Promise.withResolvers<void>();
        debuggerClient.once("Debugger.paused", () => paused.resolve());
        const evaluation = debuggerClient.send("Runtime.evaluate", {
          expression: "debugger; 73",
        });
        await paused.promise;
        assertEquals(await call("browser_resume"), "Done.");
        assertEquals((await evaluation).result.value, 73);
      } finally {
        await debuggerClient.detach();
      }
      await call("browser_tracing_start", {}, false);
      assertStringIncludes(await call("browser_tracing_stop"), "Error:");
      assertEquals(
        await call("browser_tracing_start"),
        "Browser trace started.",
      );
      await call("browser_route", { pattern: "**/*.png", status: 404 }, false);
      assertEquals(JSON.parse(await call("browser_route_list")).routes, []);

      assertEquals(
        await call("browser_route", { pattern: "**/*.png", status: 404 }),
        "Done.",
      );
      assertEquals(JSON.parse(await call("browser_route_list")).routes, [{
        pattern: "**/*.png",
        status: 404,
      }]);
      const image = () =>
        page.evaluate(() =>
          new Promise<void>((resolve) => {
            const img = new Image();
            img.onload = img.onerror = () => resolve();
            img.src = "/private.png?secret=never-publish";
          })
        );
      await image();
      assertEquals(images, 0);
      await call("browser_click", { selector: "#target" });
      const summary = await call("browser_requests");
      assert(
        !summary.includes("private.png") && !summary.includes("never-publish"),
      );
      const items: { id: string; status: number; type: string }[] =
        JSON.parse(summary).requests;
      const failed = items.find((x) => x.status === 404 && x.type === "Image");
      assert(failed, summary);
      assertEquals(
        JSON.parse(await call("browser_request", { id: failed.id })).status,
        404,
      );
      const originalScope = scope;
      scope = {};
      assertStringIncludes(await call("browser_tracing_stop"), "Error:");
      scope = originalScope;
      const pendingTrace = await call("browser_tracing_stop", {}, false);
      const content = JSON.parse(pendingTrace).traceEvents as {
        name: string;
      }[];
      assert(
        content.some((e) => e.name === "browser_click") &&
          content.some((e) => e.name === "Image"),
        pendingTrace,
      );
      assertEquals(await call("browser_tracing_stop"), pendingTrace);
      await call("browser_unroute", { pattern: "**/*.png" });
      await image();
      assertEquals(images, 1);
      await call("browser_request", { id: failed.id });
      const previous = checks;
      await page.reload();
      assert(previous.some((c) => !c()));
      assertStringIncludes(
        await call("browser_request", { id: failed.id }),
        "Error:",
      );
      await call("browser_tracing_start");
      await call("browser_route", { pattern: "**/*.png" });
      granted = false;
      assertStringIncludes(await call("browser_tracing_stop"), "Error:");
      assertStringIncludes(await call("browser_route_list"), "Error:");
      granted = true;
      assertEquals(JSON.parse(await call("browser_route_list")).routes, []);
      await call("browser_tracing_start");
      disconnected.add(scope);
      scope = {};
      // An authenticated reconnect may use a protected command immediately;
      // the old socket's trace cannot survive the handoff.
      assertStringIncludes(await call("browser_tracing_stop"), "Error:");
      assertEquals(
        await call("browser_tracing_start"),
        "Browser trace started.",
      );
      assert(
        Array.isArray(
          JSON.parse(await call("browser_tracing_stop")).traceEvents,
        ),
      );
    } finally {
      await manager.close("diagnostics-test");
      await server.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
