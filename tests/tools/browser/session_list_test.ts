import { assert, assertEquals, assertStringIncludes } from "@std/assert";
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
import type { ClassificationLevel } from "../../../src/core/types/classification.ts";
import type { ToolExecutionContext } from "../../../src/core/types/tool.ts";
import { filterToolsForRole } from "../../../src/gateway/tools/defs/role_filter.ts";
import { createDomainPolicy } from "../../../src/tools/browser/domains.ts";
import { createBrowserManager } from "../../../src/tools/browser/manager/manager.ts";
import { buildBrowserToolDefinitions } from "../../../src/tools/browser/executor/tools_defs.ts";
import { createAutoLaunchBrowserExecutor } from "../../../src/tools/browser/executor/tools_executor.ts";
import { watermarkKey } from "../../../src/tools/browser/executor/watermark.ts";

const name = "browser_session_list";
const domainPolicy = createDomainPolicy({
  allowList: [],
  denyList: [],
  classifications: {},
});

function observer() {
  let current: (() => boolean) | undefined;
  let authorize: (() => Promise<boolean>) | undefined;
  const context: ToolExecutionContext = {
    bindResponseSource(verify, reauthorize) {
      current = verify;
      authorize = reauthorize;
    },
  };
  return {
    context,
    current: () => current?.(),
    authorize: () => authorize?.(),
  };
}

Deno.test("idle browser listing is owner-only and reads just the trusted agent watermark without launching", async () => {
  const storage = createMemoryStorage();
  const keys: string[] = [];
  const manager = createBrowserManager({
    profileBaseDir: "/missing/fixture",
    chromiumPath: "/missing/chrome",
    domainPolicy,
    storage: {
      ...storage,
      get(key) {
        keys.push(key);
        return storage.get(key);
      },
    },
  });
  let launches = 0;
  const handle = createAutoLaunchBrowserExecutor({
    manager: {
      ...manager,
      launch() {
        launches++;
        throw Error("unexpected launch");
      },
    },
    agentId: "owner",
    getSessionTaint: () => "PUBLIC",
  });
  const tools = buildBrowserToolDefinitions();
  assert(filterToolsForRole(tools, true).some((tool) => tool.name === name));
  assert(!filterToolsForRole(tools, false).some((tool) => tool.name === name));
  const grant = observer();
  assertEquals(
    await handle.executor(name, {}, grant.context),
    '{"sessions":[]}',
  );
  assertEquals(
    await handle.executor(name, { agentId: "other" }),
    "Error: Browser session list takes no arguments.",
  );
  assertEquals(await storage.list(), []);
  assertEquals(keys, [watermarkKey("owner")]);
  assert(grant.current() && await grant.authorize());
  await storage.set(watermarkKey("owner"), "RESTRICTED");
  assertEquals(await grant.authorize(), false);
  assertStringIncludes((await handle.executor(name, {}))!, "unavailable");
  await handle.close();
  assertEquals(grant.current(), false);
  assertEquals(launches, 0);
});

Deno.test("browser listing withholds metadata on persisted-policy failure or revocation during I/O", async () => {
  const read = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let disposed = false, broken = false;
  const manager = createBrowserManager({
    profileBaseDir: "/missing/fixture",
    chromiumPath: "/missing/chrome",
    domainPolicy,
    storage: {
      ...createMemoryStorage(),
      async get() {
        read.resolve();
        await release.promise;
        if (broken) throw Error("storage detail");
        return null;
      },
    },
  });
  const handle = createAutoLaunchBrowserExecutor({
    manager,
    agentId: "owner",
    getSessionTaint: () => "PUBLIC",
  });
  const listing = handle.executor(name, {}, {
    isDispatchCurrent: () => !disposed,
  });
  await read.promise;
  disposed = true;
  release.resolve();
  assertEquals(
    await listing,
    "Error: Managed browser session metadata unavailable.",
  );
  broken = true;
  assertEquals(
    await handle.executor(name, {}),
    "Error: Managed browser session metadata unavailable.",
  );
});

Deno.test("browser listing and read_more recheck profile authority after the model-facing hooks", async () => {
  const storage = createMemoryStorage(), key = watermarkKey("owner");
  const manager = createBrowserManager({
    profileBaseDir: "/missing/fixture",
    chromiumPath: "/missing/chrome",
    domainPolicy,
    storage,
  });
  const handle = createAutoLaunchBrowserExecutor({
    manager,
    agentId: "owner",
    getSessionTaint: () => "PUBLIC",
  });
  const base = createHookRunner(createPolicyEngine());
  let revokePost = false;
  const agent = createOrchestrator({
    isOwnerSession: () => true,
    maxToolResponseChars: 6,
    tools: buildBrowserToolDefinitions(),
    async toolExecutor(tool, args, context) {
      const result = await handle.executor(tool, args, context);
      assert(result !== null);
      return result;
    },
    providerRegistry: createProviderRegistry(),
    hookRunner: {
      async evaluateHook(kind, context) {
        const result = await base.evaluateHook(kind, context);
        if (kind === "POST_TOOL_RESPONSE" && revokePost) {
          await storage.set(key, "RESTRICTED");
        }
        return result;
      },
    },
  });
  const owner = createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  const options = {
    session: owner,
    targetClassification: "PUBLIC" as const,
    requireActiveTool: true,
  };
  const list = () => agent.executeOperatorTool({ name, args: {} }, options);
  const first = await list();
  assert(first.ok);
  const cache_id = first.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
  assert(cache_id);
  const reread = () =>
    agent.executeOperatorTool({
      name: "read_more",
      args: { cache_id, offset: 6 },
    }, options);
  assert((await reread()).ok);
  await storage.set(key, "RESTRICTED");
  assert(!(await reread()).ok);
  await storage.delete(key);
  revokePost = true;
  assert(!(await list()).ok);
  await handle.close();
});

const chromiumPath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "live browser list binds exact owner instance, classification, replacement and all-tab close",
  ignore: !chromiumPath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const profileBaseDir = await Deno.makeTempDir();
    const storage = createMemoryStorage();
    const manager = createBrowserManager({
      chromiumPath,
      profileBaseDir,
      headless: true,
      launchArgs: ["--no-sandbox"],
      storage,
      domainPolicy,
    });
    let taint: ClassificationLevel = "PUBLIC", launches = 0;
    const handle = createAutoLaunchBrowserExecutor({
      agentId: "owner",
      getSessionTaint: () => taint,
      manager: {
        ...manager,
        launch(...args) {
          launches++;
          return manager.launch(...args);
        },
      },
    });
    try {
      const outsider = await manager.launch("another", "PUBLIC");
      assert(outsider.ok);
      const idle = observer();
      assertEquals(
        await handle.executor(name, {}, idle.context),
        '{"sessions":[]}',
      );
      const session = await manager.launch("owner", "PUBLIC");
      assert(session.ok);
      const page = session.value.page as import("puppeteer-core").Page;
      const secondTab = await page.browserContext().newPage();
      const live = observer();
      const entry = JSON.parse(
        (await handle.executor(name, {}, live.context))!,
      );
      assertEquals(entry.sessions.length, 1);
      const id = entry.sessions[0].id;
      assertMatchUuid(id);
      assertEquals(entry, { sessions: [{ id }] });
      assertEquals(launches, 0);
      assertEquals(idle.current(), false);
      assert(live.current() && await live.authorize());
      taint = "INTERNAL";
      assertEquals(live.current(), false);
      taint = "PUBLIC";
      assertEquals((await manager.launch("owner", "RESTRICTED")).ok, true);
      assertEquals(live.current(), false);
      assertEquals(await live.authorize(), false);
      assertStringIncludes((await handle.executor(name, {}))!, "unavailable");
      taint = "RESTRICTED";
      const highest = observer();
      assertEquals(
        JSON.parse((await handle.executor(name, {}, highest.context))!),
        entry,
      );
      assertEquals(
        await handle.executor("browser_close", {}),
        "Browser closed.",
      );
      assert(page.isClosed() && secondTab.isClosed());
      assert(manager.isRunning("another"));
      assertEquals(highest.current(), false);
      assertEquals(idle.current(), false);
      assertEquals(await handle.executor(name, {}), '{"sessions":[]}');
      assert((await manager.launch("owner", "RESTRICTED")).ok);
      const next = JSON.parse((await handle.executor(name, {}))!);
      assert(next.sessions[0].id !== id);
    } finally {
      await handle.close();
      await manager.close("another");
      await Deno.remove(profileBaseDir, { recursive: true });
    }
  },
});

function assertMatchUuid(value: unknown) {
  assert(typeof value === "string" && /^[0-9a-f-]{36}$/.test(value));
}
