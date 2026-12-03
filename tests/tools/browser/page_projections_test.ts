import { assert, assertEquals } from "@std/assert";
import type { Dialog, Page } from "puppeteer-core";
import { createOrchestrator } from "../../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../../src/agent/llm.ts";
import { createHookRunner } from "../../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../../src/core/policy/engine.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../../src/core/types/session.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import { watermarkKey } from "../../../src/tools/browser/executor/watermark.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import {
  buildBrowserToolDefinitions,
  createAutoLaunchBrowserExecutor,
} from "../../../src/tools/browser/tools/tools.ts";

const chrome = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Registered managed projections execute only fixed reads and highlights clear only owned outlines",
  ignore: !chrome,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const stop = new AbortController();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {}, signal: stop.signal },
      () =>
        new Response(
          '<title>Managed visible title</title><p id="first" aria-label="Visible label" data-testid="sample">Visible example</p><p id="second">Next</p><input id="private" value="discard"><p hidden id="hidden">hidden</p>',
          { headers: { "content-type": "text/html" } },
        ),
    );
    const host = "93.184.216.35",
      url = "http://" + host + ":" + server.addr.port + "/page",
      storage = createMemoryStorage();
    const domainPolicy = createDomainPolicy({
      allowList: [host],
      denyList: [],
      classifications: {},
    });
    const manager = createBrowserManager({
      chromiumPath: chrome,
      headless: true,
      launchArgs: ["--no-sandbox"],
      profileBaseDir: dir,
      storage,
      domainPolicy,
      egressResolver: (h) =>
        Promise.resolve(
          h === host
            ? { ok: true, value: "127.0.0.1" }
            : { ok: false, error: "blocked" },
        ),
    });
    const handle = createAutoLaunchBrowserExecutor({
      agentId: "owner",
      getSessionTaint: () => "PUBLIC",
      manager,
    });
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "cli" as ChannelId,
    });
    const base = createHookRunner(createPolicyEngine());
    let deny = "", owner = true, revokeHighlight = false;
    let highlightHook: (() => Promise<void>) | undefined;
    const scope = {};
    const make = (limit?: number) =>
      createOrchestrator({
        getSessionTaint: () => "PUBLIC",
        isOwnerSession: () => owner,
        captureBrowserSession: () => ({ current: () => owner, scope }),
        tools: buildBrowserToolDefinitions(),
        maxToolResponseChars: limit,
        providerRegistry: createProviderRegistry(),
        hookRunner: {
          async evaluateHook(hook, ctx) {
            const result = await base.evaluateHook(hook, ctx);
            if (
              hook === "POST_TOOL_RESPONSE" &&
              ctx.input.tool_name === "browser_highlight"
            ) await highlightHook?.();
            if (
              revokeHighlight && hook === "POST_TOOL_RESPONSE" &&
              ctx.input.tool_name === "browser_highlight"
            ) await storage.set(watermarkKey("owner"), "RESTRICTED");
            return hook === "POST_TOOL_RESPONSE" && deny === ctx.input.tool_name
              ? { ...result, allowed: false, action: "BLOCK" }
              : result;
          },
        },
        async toolExecutor(name, args, ctx) {
          return await handle.executor(name, args, ctx) ??
            "Error: Unknown tool.";
        },
      });
    const agent = make(),
      opts = {
        session,
        targetClassification: "PUBLIC" as const,
        requireActiveTool: true,
      };
    const call = (
      name: string,
      args: Record<string, unknown> = {},
      use = agent,
    ) => use.executeOperatorTool({ name, args: { url, ...args } }, opts);
    const ok = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(name, args);
      assert(r.ok && !r.value.startsWith("Error:"), JSON.stringify(r));
      return r.value;
    };
    const refused = async (
      name: string,
      args: Record<string, unknown> = {},
    ) => {
      const r = await call(name, args);
      assert(
        !r.ok || r.value.startsWith("Error:") ||
          r.value.startsWith("Browser launch failed:"),
        JSON.stringify(r),
      );
    };
    try {
      await ok("browser_navigate");
      const live = await manager.launch("owner", "PUBLIC");
      assert(live.ok);
      const page = live.value.page as Page;
      const evaluate = async (expression: string, selector?: string) =>
        JSON.parse(
          await ok("browser_eval", {
            expression,
            ...(selector && { selector }),
          }),
        ).value;
      assertEquals(await evaluate("document.title"), "Managed visible title");
      assertEquals(await evaluate("location.href"), url);
      assertEquals(await evaluate("location.origin"), new URL(url).origin);
      assertEquals(await evaluate("el => el.id", "#first"), "first");
      assertEquals(await evaluate("el => el.className", "#first"), "");
      assertEquals(
        await evaluate("el => getComputedStyle(el).display", "#first"),
        "block",
      );
      assertEquals(
        await evaluate("window.innerWidth"),
        await page.evaluate(() => innerWidth),
      );
      assertEquals(
        await evaluate("window.innerHeight"),
        await page.evaluate(() => innerHeight),
      );
      assertEquals(
        JSON.parse(
          await ok("browser_run_code", { code: "async page => page.url()" }),
        ).value,
        url,
      );
      await page.evaluate(() => {
        const image = document.createElement("img");
        image.name = "readyState";
        document.body.append(image);
      });
      assertEquals(await evaluate("document.readyState"), "complete");
      owner = false;
      await refused("browser_eval", { expression: "document.title" });
      owner = true;
      assertEquals(await evaluate("document.title"), "Managed visible title");
      assertEquals(
        await evaluate("el => el.textContent", "#first"),
        "Visible example",
      );
      assertEquals(
        await evaluate("el => el.getAttribute('data-testid')", "#first"),
        "sample",
      );
      assertEquals(
        await evaluate("el => el.getAttribute('aria-label')", "#first"),
        "Visible label",
      );
      assertEquals(
        JSON.parse(
          await ok("browser_run_code", {
            code: "async page => {\n  return await page.title();\n}",
          }),
        ).value,
        "Managed visible title",
      );
      const size = page.viewport()!;
      assertEquals(
        JSON.parse(
          await ok("browser_run_code", {
            code: "async page => { return page.viewportSize(); }",
          }),
        ).value,
        { width: size.width, height: size.height },
      );
      for (
        const args of [
          { expression: "document.cookie" },
          { expression: "document.title; document.title = 'changed'" },
          { expression: "el => el.id", selector: "#first:has(~input[value])" },
          { expression: "el => el.textContent", selector: "#private" },
          { expression: "el => el.textContent", selector: "#hidden" },
        ]
      ) await refused("browser_eval", args);
      await refused("browser_run_code", {
        code: "async page => page.content()",
      });
      await refused("browser_run_code", { filename: "helper.js" });
      assertEquals(await page.title(), "Managed visible title");
      await page.evaluate(() => {
        document.querySelector("#second")!.animate([{ opacity: 1 }], {
          duration: 50000,
          id: "triggerfish-outline",
        });
        Object.defineProperty(Document.prototype, "title", {
          get: () => "untrusted replacement",
          configurable: true,
        });
      });
      assertEquals(await evaluate("document.title"), "Managed visible title");
      await ok("browser_highlight", {
        selector: "#first",
        style: "outline: 3px dashed red",
      });
      await ok("browser_highlight", { selector: "#second" });
      await ok("browser_highlight", { selector: "#second", hide: true });
      assertEquals(
        await page.$eval("#second", (el) => el.getAnimations().length),
        1,
      );
      await ok("browser_highlight", { selector: "#second" });
      for (
        const selector of [
          'input[value^="a"]',
          "meta[content]",
          "#first:has(~input[value])",
        ]
      ) {
        await refused("browser_highlight", { selector });
        await refused("browser_highlight", { selector, hide: true });
      }
      await refused("browser_highlight", { selector: "#hidden" });
      await ok("browser_highlight", { selector: "#hidden", hide: true });
      await ok("browser_highlight", { selector: "#missing", hide: true });
      assertEquals(
        await page.$eval("#first", (el) => getComputedStyle(el).outlineStyle),
        "dashed",
      );
      await refused("browser_highlight", {
        selector: "#first",
        style: "outline: 3px dashed red; opacity:0",
      });
      deny = "browser_highlight";
      await refused("browser_highlight", { hide: true });
      assertEquals(
        await page.$eval("#first", (el) => getComputedStyle(el).outlineStyle),
        "dashed",
      );
      deny = "";
      let pending: Dialog | undefined;
      highlightHook = async () => {
        const opening = new Promise<Dialog>((resolve) =>
          page.once("dialog", resolve)
        );
        await page.evaluate(() => {
          setTimeout(() => alert("fixture"), 0);
        });
        pending = await opening;
      };
      await refused("browser_highlight", { hide: true });
      assert(pending);
      await pending.dismiss();
      highlightHook = undefined;
      assertEquals(
        await page.$eval("#first", (el) => getComputedStyle(el).outlineStyle),
        "dashed",
      );
      revokeHighlight = true;
      await refused("browser_highlight", { hide: true });
      assertEquals(
        await page.$eval("#first", (el) => getComputedStyle(el).outlineStyle),
        "dashed",
      );
      revokeHighlight = false;
      await storage.set(watermarkKey("owner"), "PUBLIC");
      await ok("browser_highlight", { hide: true });
      assertEquals(
        await page.evaluate(() =>
          document.getAnimations().filter((a) => a.id === "triggerfish-outline")
            .length
        ),
        1,
      );
      deny = "browser_eval";
      await refused("browser_eval", { expression: "document.title" });
      deny = "";
      const cap = make(7);
      const paged = async () => {
        const r = await call(
          "browser_eval",
          { expression: "document.title" },
          cap,
        );
        assert(r.ok);
        const cache_id = r.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
        assert(cache_id);
        return () =>
          cap.executeOperatorTool({
            name: "read_more",
            args: { cache_id, offset: 7 },
          }, opts);
      };
      const high = await paged();
      assert((await high()).ok);
      await storage.set(watermarkKey("owner"), "RESTRICTED");
      assert(!(await high()).ok);
      await refused("browser_eval", { expression: "document.title" });
      await storage.set(watermarkKey("owner"), "PUBLIC");
      const moved = await paged();
      assert((await moved()).ok);
      await page.evaluate(() => history.pushState({}, "", "?private=metadata"));
      await refused("browser_eval", {
        url: url + "?private=metadata",
        expression: "location.href",
      });
      assert(!(await moved()).ok);
      assertEquals(
        JSON.parse(
          await ok("browser_eval", {
            url: url + "?private=metadata",
            expression: "document.title",
          }),
        ).value,
        "Managed visible title",
      );
      await page.evaluate(() =>
        new Promise<void>((resolve) => {
          const child = document.createElement("iframe");
          child.setAttribute("sandbox", "");
          child.srcdoc = "<p>opaque frame</p>";
          child.onload = () => resolve();
          document.body.append(child);
        })
      );
      await refused("browser_eval", {
        url: url + "?private=metadata",
        expression: "document.title",
      });
      owner = false;
      await refused("browser_run_code", {
        url: url + "?private=metadata",
        code: "async page => page.title()",
      });
    } finally {
      stop.abort();
      await handle.close();
      await server.finished;
      await Deno.remove(dir, { recursive: true });
    }
  },
});
