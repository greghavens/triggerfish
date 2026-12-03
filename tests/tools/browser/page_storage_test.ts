/// <reference lib="dom" />
import { assert, assertEquals, assertRejects } from "@std/assert";
import type { Dialog, Page } from "puppeteer-core";
import { createProviderRegistry } from "../../../src/agent/llm.ts";
import { createOrchestrator } from "../../../src/agent/orchestrator/orchestrator.ts";
import { createPolicyEngine } from "../../../src/core/policy/engine.ts";
import { createHookRunner } from "../../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../../src/core/types/session.ts";
import { createMemoryStorage } from "../../../src/core/storage/memory.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { buildBrowserToolDefinitions } from "../../../src/tools/browser/executor/tools_defs.ts";
import { createAutoLaunchBrowserExecutor } from "../../../src/tools/browser/executor/tools_executor.ts";
import { watermarkKey } from "../../../src/tools/browser/executor/watermark.ts";

Deno.test("durable workflow steps cannot reopen or clear a managed browser storage area", async () => {
  const names = ["browser_localstorage_get", "browser_sessionstorage_clear"];
  const control = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    isOwnerSession: () => true,
    tools: ["workflow_run", ...names].map((name) => ({
      name,
      description: name,
      parameters: {},
    })),
    async toolExecutor(name, _input, context) {
      assertEquals(name, "workflow_run");
      assert(context?.dispatchWorkflowStep);
      for (const command of names) {
        await assertRejects(
          () => context.dispatchWorkflowStep!(command, {}),
          Error,
          "unavailable",
        );
      }
      return "checked";
    },
  });
  const owner = createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  const workflow = control.getSessionTool("workflow_run", owner);
  assert(workflow);
  assertEquals((await workflow.invoke({})).resultText, "checked");
});

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Managed Chromium storage uses typed values, exact documents and origin partitions, and commits only after allowing POST",
  ignore: !chromiumPath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const directory = await Deno.makeTempDir();
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () =>
        new Response("<p>Fixture</p>", {
          headers: { "content-type": "text/html" },
        }),
    );
    const hosts = ["93.184.216.34", "93.184.216.35"];
    const url = "http://" + hosts[0] + ":" + server.addr.port + "/fixture";
    const foreign = url.replace(hosts[0], hosts[1]);
    const storage = createMemoryStorage();
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir: directory,
      headless: true,
      launchArgs: ["--no-sandbox"],
      storage,
      getSessionTaint: () => "PUBLIC",
      domainPolicy: createDomainPolicy({
        allowList: hosts,
        denyList: [],
        classifications: {},
      }),
      egressResolver: (hostname) =>
        Promise.resolve(
          hosts.includes(hostname)
            ? { ok: true, value: "127.0.0.1" }
            : { ok: false, error: "unexpected fixture hostname" },
        ),
    });
    const handle = createAutoLaunchBrowserExecutor({
      manager,
      agentId: "owner",
      getSessionTaint: () => "PUBLIC",
    });
    try {
      const launched = await manager.launch("owner", "PUBLIC");
      assert(launched.ok);
      const page = launched.value.page as Page;
      await page.goto(url);
      const other = await page.browserContext().newPage();
      await other.goto(foreign);
      await other.evaluate(() => localStorage.setItem("keep", "other origin"));
      const peer = await page.browserContext().newPage();
      await peer.goto(url);
      await peer.evaluate(() => sessionStorage.setItem("keep", "other tab"));
      await page.evaluate(() => {
        localStorage.setItem("credential", "opaque-secret");
        localStorage.setItem("language", "arbitrary-private-value");
        sessionStorage.setItem("credential", "session-secret");
        Object.defineProperty(Storage.prototype, "getItem", {
          value: () => "site-overrode-get",
        });
      });
      const policy = createHookRunner(createPolicyEngine());
      let veto: string | undefined;
      let onPost: (() => Promise<void>) | undefined;
      let ownerCurrent = true;
      const ownerScope = {};
      const makeAgent = (maxToolResponseChars?: number) =>
        createOrchestrator({
          maxToolResponseChars,
          captureBrowserSession: () => ({
            current: () => ownerCurrent,
            scope: ownerScope,
          }),
          isOwnerSession: () => true,
          tools: buildBrowserToolDefinitions(),
          providerRegistry: createProviderRegistry(),
          getSessionTaint: () => "PUBLIC",
          async toolExecutor(name, args, context) {
            return await handle.executor(name, args, context) ?? "Unknown";
          },
          hookRunner: {
            async evaluateHook(hook, ctx) {
              if (hook === "POST_TOOL_RESPONSE" && onPost) {
                const next = onPost;
                onPost = undefined;
                await next();
              }
              return hook === veto
                ? {
                  allowed: false,
                  action: "BLOCK",
                  ruleId: "fixture",
                  duration: 0,
                }
                : policy.evaluateHook(hook, ctx);
            },
          },
        });
      const agent = makeAgent();
      const session = createSession({
        userId: "owner" as UserId,
        channelId: "cli" as ChannelId,
      });
      const call = (name: string, args: Record<string, unknown> = {}) =>
        agent.executeOperatorTool({ name, args: { url, ...args } }, {
          session,
          targetClassification: "PUBLIC",
          requireActiveTool: true,
        });
      const success = async (
        name: string,
        args: Record<string, unknown> = {},
      ) => {
        const result = await call(name, args);
        assert(result.ok, result.ok ? "" : result.error);
        assert(!result.value.startsWith("Error:"), result.value);
        return result.value;
      };
      const blocked = async (
        name: string,
        args: Record<string, unknown> = {},
      ) => {
        const result = await call(name, args);
        assert(
          !result.ok || result.value.startsWith("Error:"),
          JSON.stringify(result),
        );
      };
      assertEquals(
        JSON.parse(await success("browser_localstorage_list")).preferences,
        {},
      );
      await blocked("browser_localstorage_get", { key: "credential" });
      await blocked("browser_localstorage_list", { url: url + "#different" });
      await blocked("browser_localstorage_delete", { key: "" });
      await blocked("browser_localstorage_delete", {
        key: String.fromCharCode(0xd800),
      });
      await success("browser_localstorage_set", {
        key: "language",
        value: "en",
      });
      assertEquals(
        await peer.evaluate(() => localStorage.getItem("language")),
        "en",
      );
      await blocked("browser_sessionstorage_set", {
        key: "token",
        value: "dark",
      });
      await blocked("browser_localstorage_set", {
        key: "theme",
        value: "free-form",
      });
      await success("browser_localstorage_set", {
        key: "theme",
        value: "dark",
      });
      await success("browser_sessionstorage_set", {
        key: "theme",
        value: "light",
      });
      assertEquals(
        JSON.parse(await success("browser_localstorage_get", { key: "theme" }))
          .preferences,
        { theme: "dark" },
      );
      assertEquals(
        JSON.parse(await success("browser_sessionstorage_list")).preferences,
        { theme: "light" },
      );
      const paginated = makeAgent(6);
      const options = {
        session,
        targetClassification: "PUBLIC" as const,
        requireActiveTool: true,
      };
      const pageOfPreferences = await paginated.executeOperatorTool({
        name: "browser_localstorage_list",
        args: { url },
      }, options);
      assert(pageOfPreferences.ok);
      const cache_id = pageOfPreferences.value.match(/cache_id="([a-f0-9]+)"/)
        ?.[1];
      assert(cache_id);
      const reread = () =>
        paginated.executeOperatorTool({
          name: "read_more",
          args: { cache_id, offset: 6 },
        }, options);
      assert((await reread()).ok);
      await storage.set(watermarkKey("owner"), "RESTRICTED");
      assert(!(await reread()).ok);
      await storage.set(watermarkKey("owner"), "PUBLIC");
      const newPage = await paginated.executeOperatorTool({
        name: "browser_localstorage_list",
        args: { url },
      }, options);
      assert(newPage.ok);
      const secondCache = newPage.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
      assert(secondCache);
      ownerCurrent = false;
      assert(
        !(await paginated.executeOperatorTool({
          name: "read_more",
          args: { cache_id: secondCache, offset: 6 },
        }, options)).ok,
      );
      assert(!(await reread()).ok);
      await blocked("browser_localstorage_clear");
      ownerCurrent = true;
      veto = "PRE_TOOL_CALL";
      await blocked("browser_localstorage_clear");
      veto = "POST_TOOL_RESPONSE";
      await blocked("browser_localstorage_clear");
      veto = undefined;
      assertEquals(
        await peer.evaluate(() => localStorage.getItem("credential")),
        "opaque-secret",
      );
      const endpoint = {
        browserSessionScope: ownerScope,
        isBrowserSessionCurrent: () => ownerCurrent,
      };
      const originalTab =
        JSON.parse((await handle.executor("browser_tab_list", {}, endpoint))!)
          .active;
      onPost = async () => {
        await handle.executor("browser_tab_new", { url: foreign }, endpoint);
      };
      await blocked("browser_localstorage_clear");
      await handle.executor(
        "browser_tab_select",
        { tab: originalTab, url },
        endpoint,
      );
      const dialog = Promise.withResolvers<Dialog>();
      onPost = async () => {
        page.once("dialog", dialog.resolve);
        await page.evaluate(() => {
          setTimeout(() => alert("Storage fixture"), 0);
        });
        await dialog.promise;
      };
      await blocked("browser_localstorage_clear");
      await (await dialog.promise).dismiss();
      assertEquals(
        await peer.evaluate(() => localStorage.getItem("credential")),
        "opaque-secret",
      );
      onPost = async () => {
        await page.reload();
      };
      await blocked("browser_localstorage_clear");
      assertEquals(
        await page.evaluate(() => localStorage.getItem("credential")),
        "opaque-secret",
      );
      onPost = async () => {
        await storage.set(watermarkKey("owner"), "RESTRICTED");
      };
      await blocked("browser_sessionstorage_clear");
      assertEquals(
        await page.evaluate(() => sessionStorage.getItem("credential")),
        "session-secret",
      );
      await storage.set(watermarkKey("owner"), "PUBLIC");
      await success("browser_localstorage_delete", { key: "credential" });
      assertEquals(
        await peer.evaluate(() => localStorage.getItem("credential")),
        null,
      );
      await success("browser_sessionstorage_delete", { key: "theme" });
      assertEquals(
        JSON.parse(
          await success("browser_sessionstorage_get", { key: "theme" }),
        ).preferences,
        {},
      );
      await success("browser_localstorage_clear");
      await success("browser_sessionstorage_clear");
      assertEquals(
        await page.evaluate(() => [localStorage.length, sessionStorage.length]),
        [0, 0],
      );
      assertEquals(
        await other.evaluate(() => localStorage.getItem("keep")),
        "other origin",
      );
      assertEquals(
        await peer.evaluate(() => sessionStorage.getItem("keep")),
        "other tab",
      );
    } finally {
      await handle.close();
      await server.shutdown();
      await Deno.remove(directory, { recursive: true });
    }
  },
});
