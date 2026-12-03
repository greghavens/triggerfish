import { assert, assertEquals } from "@std/assert";
import type { Page } from "puppeteer-core";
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
    "HTTPS browser preferences filter site cookies, mutate only managed names and recheck live authority",
  ignore: !chrome,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const fixtures = new URL("../../core/security/fixtures/", import.meta.url);
    const cert = await Deno.readTextFile(
      new URL("egress-server.pem", fixtures),
    );
    const key = await Deno.readTextFile(
      new URL("egress-server-key.pem", fixtures),
    );
    const abort = new AbortController();
    const server = Deno.serve({
      signal: abort.signal,
      hostname: "127.0.0.1",
      port: 0,
      cert,
      key,
      onListen() {},
    }, (req) => {
      const headers = new Headers({ "content-type": "text/html" });
      if (new URL(req.url).pathname === "/prefs") {
        for (
          const value of [
            "theme=dark; Path=/; Secure; SameSite=Lax",
            "language=opaqueSiteValue; Path=/; Secure; SameSite=Strict",
            "session_token=private-cookie-value; HttpOnly; Path=/; Secure; SameSite=Strict",
          ]
        ) {
          headers.append("set-cookie", value);
        }
      }
      return new Response("<title>Cookie fixture</title>", { headers });
    });
    const host = "93.184.216.35",
      url = `https://${host}:${server.addr.port}/prefs`;
    const memory = createMemoryStorage();
    let onProfileRead: (() => Promise<void>) | undefined;
    let ownerActive = true;
    const storage = {
        ...memory,
        async get(key: string) {
          if (key === watermarkKey("owner")) await onProfileRead?.();
          return await memory.get(key);
        },
      },
      domainPolicy = createDomainPolicy({
        allowList: [host],
        denyList: [],
        classifications: {},
      });
    const manager = createBrowserManager({
      chromiumPath: chrome,
      headless: true,
      launchArgs: ["--no-sandbox", "--ignore-certificate-errors"],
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
    const base = createHookRunner(createPolicyEngine());
    let deny = "", change: (() => Promise<void>) | undefined;
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "cli" as ChannelId,
    });
    const ownerScope = {};
    const makeAgent = (limit?: number) =>
      createOrchestrator({
        getSessionTaint: () => "PUBLIC",
        isOwnerSession: () => true,
        captureBrowserSession: () => ({
          scope: ownerScope,
          current: () => ownerActive,
        }),
        tools: buildBrowserToolDefinitions(),
        providerRegistry: createProviderRegistry(),
        maxToolResponseChars: limit,
        hookRunner: {
          async evaluateHook(hook, ctx) {
            const verdict = await base.evaluateHook(hook, ctx);
            if (
              hook === "POST_TOOL_RESPONSE" &&
              ctx.input.tool_name === "browser_cookie_set" && change
            ) await change();
            return hook === "POST_TOOL_RESPONSE" && ctx.input.tool_name === deny
              ? { ...verdict, allowed: false, action: "BLOCK" }
              : verdict;
          },
        },
        async toolExecutor(name, args, context) {
          return (await handle.executor(name, args, context)) ??
            "Error: Unknown tool.";
        },
      });
    const agent = makeAgent(),
      options = {
        session,
        targetClassification: "PUBLIC" as const,
        requireActiveTool: true,
      };
    const call = (
      name: string,
      args: Record<string, unknown> = {},
      use = agent,
    ) => use.executeOperatorTool({ name, args: { url, ...args } }, options);
    const ok = async (name: string, args: Record<string, unknown> = {}) => {
      const r = await call(name, args);
      assert(r.ok && !r.value.startsWith("Error:"), JSON.stringify(r));
      return r.value;
    };
    const denied = async (name: string, args: Record<string, unknown>) => {
      const r = await call(name, args);
      assert(!r.ok || r.value.startsWith("Error:"), JSON.stringify(r));
    };
    try {
      await ok("browser_navigate");
      const launched = await manager.launch("owner", "PUBLIC");
      assert(launched.ok);
      const page = launched.value.page as Page;
      assertEquals(
        JSON.parse(await ok("browser_cookie_list", { source: "site" })),
        { source: "site", preferences: { theme: "dark" } },
      );
      assertEquals(JSON.parse(await ok("browser_cookie_list")), {
        source: "managed",
        preferences: {},
      });
      await denied("browser_cookie_get", {
        key: "session_token",
        source: "site",
      });
      await denied("browser_cookie_set", { key: "theme", value: "token" });
      await denied("browser_cookie_set", {
        key: "theme",
        value: "dark",
        source: "site",
      });
      await denied("browser_cookie_set", {
        key: "theme",
        value: "dark",
        domain: ".invalid",
      });
      deny = "browser_cookie_set";
      await denied("browser_cookie_set", { key: "theme", value: "light" });
      deny = "";
      assertEquals(JSON.parse(await ok("browser_cookie_list")).preferences, {});
      await ok("browser_cookie_set", { key: "theme", value: "light" });
      await ok("browser_cookie_set", { key: "language", value: "ja" });
      assertEquals(
        JSON.parse(await ok("browser_cookie_get", { key: "theme" }))
          .preferences,
        { theme: "light" },
      );
      const capped = makeAgent(12);
      const previous = await call("browser_cookie_list", {}, capped);
      assert(previous.ok);
      const cache_id = previous.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
      assert(cache_id);
      const more = () =>
        capped.executeOperatorTool({
          name: "read_more",
          args: { cache_id, offset: 12 },
        }, options);
      assert((await more()).ok);
      await storage.set(watermarkKey("owner"), "RESTRICTED");
      assert(!(await more()).ok);
      await storage.set(watermarkKey("owner"), "PUBLIC");
      await ok("browser_cookie_delete", { key: "theme" });
      assertEquals(JSON.parse(await ok("browser_cookie_list")).preferences, {
        language: "ja",
      });
      await ok("browser_cookie_clear");
      assertEquals(JSON.parse(await ok("browser_cookie_list")).preferences, {});
      const actual = await page.browserContext().cookies();
      assert(
        actual.some((c) =>
          c.name === "session_token" && c.httpOnly &&
          c.value === "private-cookie-value"
        ),
      );
      assert(actual.some((c) => c.name === "theme" && c.value === "dark"));
      assert(
        actual.some((c) =>
          c.name === "language" && c.value === "opaqueSiteValue"
        ),
      );
      assert(!actual.some((c) => c.name.startsWith("__Host-triggerfish-")));
      const saved = JSON.parse(await ok("browser_state_save"));
      assertEquals(saved, {
        state: {
          version: 1,
          origin: new URL(url).origin,
          localstorage: {},
          sessionstorage: {},
          cookies: {},
        },
        lastLoad: null,
      });
      const state = {
        ...saved.state,
        localstorage: { language: "fr" },
        sessionstorage: { theme: "system" },
        cookies: { theme: "dark" },
      };
      await denied("browser_state_load", {
        state: { ...state, origin: "https://other.invalid" },
      });
      await denied("browser_state_load", {
        state: { ...state, cookies: { session_token: "dark" } },
      });
      await denied("browser_state_load", {
        state: { ...state, localstorage: { theme: "token" } },
      });
      deny = "browser_state_load";
      await denied("browser_state_load", { state });
      deny = "";
      assertEquals(JSON.parse(await ok("browser_state_save")), saved);
      for (let i = 0; i < 2; i++) {
        assertEquals(
          JSON.parse(await ok("browser_state_load", { state })).stores,
          ["localstorage", "sessionstorage", "cookies"],
        );
        assertEquals(JSON.parse(await ok("browser_state_save")), {
          state,
          lastLoad: {
            localstorage: "verified",
            sessionstorage: "verified",
            cookies: "verified",
          },
        });
      }
      onProfileRead = async () => {
        if (
          await page.evaluate(() => localStorage.getItem("language") === "de")
        ) ownerActive = false;
      };
      await denied("browser_state_load", {
        state: { ...state, localstorage: { language: "de" } },
      });
      onProfileRead = undefined;
      ownerActive = true;
      const interrupted = JSON.parse(await ok("browser_state_save"));
      assertEquals(interrupted.state.localstorage, { language: "de" });
      assertEquals(interrupted.lastLoad, null);
      await page.evaluate(() => {
        localStorage.removeItem("language");
        const source = "x".repeat(8 * 1024 * 1024);
        let low = 0, high = source.length;
        while (low < high) {
          const mid = Math.ceil((low + high) / 2);
          try {
            localStorage.setItem("filler", source.slice(0, mid));
            low = mid;
          } catch {
            high = mid - 1;
          }
        }
        sessionStorage.setItem("session_token", "opaque");
      });
      const partial = {
        ...state,
        sessionstorage: { theme: "light" },
        cookies: {},
      };
      await ok("browser_state_load", { state: partial });
      const result = JSON.parse(await ok("browser_state_save"));
      assertEquals(result.lastLoad, {
        localstorage: "failed",
        sessionstorage: "verified",
        cookies: "skipped",
      });
      assertEquals(result.state.localstorage, {});
      assertEquals(result.state.sessionstorage, { theme: "light" });
      assertEquals(result.state.cookies, { theme: "dark" });
      assertEquals(
        await page.evaluate(
          () => [
            localStorage.getItem("language"),
            sessionStorage.getItem("session_token"),
          ],
        ),
        [null, "opaque"],
      );
      await ok("browser_cookie_clear");
      change = async () => {
        await page.evaluate(() => {
          history.pushState({}, "", "?new");
        });
      };
      await denied("browser_cookie_set", { key: "theme", value: "system" });
      assert(
        !(await page.browserContext().cookies()).some((c) =>
          c.name.startsWith("__Host-triggerfish-")
        ),
      );
    } finally {
      abort.abort();
      await handle.close();
      await server.finished;
      await Deno.remove(dir, { recursive: true });
    }
  },
});
