import { createMemorySecretStore } from "../../src/core/secrets/mod.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { searchToolsDefinition } from "../../src/agent/dispatch/tool_search.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createWorkflowStore } from "../../src/workflow/store.ts";
import {
  buildWorkflowToolDefinitions,
  createWorkflowToolExecutor,
} from "../../src/workflow/tools.ts";

const workflow = (tasks: string) =>
  `document:
  dsl: "1.0"
  namespace: test
  name: policy-test
do:
${tasks}`;

const readStep = workflow(`  - evidence:
      call: triggerfish:memory
      with:
        operation: list
  - after:
      set:
        reached: true`);

type Decision =
  | "allow"
  | "pre"
  | "post"
  | "hidden"
  | "revoke"
  | "late"
  | "live";
async function fixture(
  name: string,
  args: Record<string, unknown>,
  decision: Decision,
  extra?: import("../../src/core/types/tool.ts").ToolDefinition,
) {
  const session = createSession({
    userId: "operator" as UserId,
    channelId: "cli" as ChannelId,
  });
  const engine = createPolicyEngine();
  for (const rule of createDefaultRules()) engine.addRule(rule);
  const hooks = createHookRunner(engine);
  const audit: string[] = [];
  const handlers: string[] = [];
  const results: string[] = [];
  let visible = decision !== "hidden" && decision !== "late";
  const registry = createProviderRegistry();
  registry.register({
    name: "fixture",
    supportsStreaming: false,
    complete(messages) {
      if (decision === "late") visible = true;
      const result = messages.findLast((item) => item.role === "tool");
      if (result) results.push(String(result.content));
      return Promise.resolve({
        content: result ? "Done." : "",
        toolCalls: result ? [] : [{
          id: "one",
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        }],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  });
  registry.setDefault("fixture");
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "PUBLIC",
  });
  const agent = createOrchestrator({
    providerRegistry: registry,
    hookRunner: {
      async evaluateHook(hook, ctx) {
        const tool = ctx.input.tool_name;
        if (tool) audit.push(`${hook}:${tool}`);
        const allowed = await hooks.evaluateHook(hook, ctx);
        if (tool === "memory_list") {
          if (hook === "PRE_TOOL_CALL" && decision === "revoke") {
            visible = false;
          }
          if (
            (hook === "PRE_TOOL_CALL" && decision === "pre") ||
            (hook === "POST_TOOL_RESPONSE" && decision === "post")
          ) {
            return { ...allowed, action: "BLOCK", allowed: false };
          }
        }
        return allowed;
      },
    },
    tools: [...buildWorkflowToolDefinitions(), searchToolsDefinition],
    getExtraTools: () =>
      visible
        ? [
          extra ?? {
            name: "memory_list",
            description: "Read the fixture index",
            parameters: {},
          },
        ]
        : [],
    async toolExecutor(tool, input, context) {
      handlers.push(tool);
      const handled = await workflows(tool, input, context);
      if (decision === "live" && tool === "memory_list") {
        context?.bindResponseSource?.(() => true, () => Promise.resolve(true));
      }
      return handled ?? "retained evidence";
    },
  });
  const turn = await agent.executeAgentTurn({
    session,
    message: "Review the fixture.",
    targetClassification: "PUBLIC",
  });
  assert(turn.ok);
  assertEquals(results.length, 1);
  return { result: results[0], handlers, audit };
}

Deno.test("Workflow stops before journaling or forwarding a source-bound child result", async () => {
  const { result, handlers } = await fixture(
    "workflow_run",
    { yaml: readStep },
    "live",
  );
  const run = JSON.parse(result);
  assertEquals(run.status, "failed");
  assertEquals(run.output.reached, undefined);
  assert(!result.includes("retained evidence"));
  assertEquals(handlers, ["workflow_run", "memory_list"]);
});

for (
  const decision of [
    "allow",
    "pre",
    "post",
    "hidden",
    "revoke",
    "late",
  ] as const
) {
  Deno.test(`workflow steps enforce the session tool policy (${decision})`, async () => {
    const { result, handlers, audit } = await fixture("workflow_run", {
      yaml: readStep,
    }, decision);
    const run = JSON.parse(result);
    assertEquals(run.status, decision === "allow" ? "completed" : "failed");
    assertEquals(run.output.reached, decision === "allow" ? true : undefined);
    assertEquals(
      handlers,
      decision === "allow" || decision === "post"
        ? ["workflow_run", "memory_list"]
        : ["workflow_run"],
    );
    assertEquals(result.includes("retained evidence"), decision === "allow");
    assertEquals(
      audit.includes("PRE_TOOL_CALL:memory_list"),
      decision !== "hidden" && decision !== "late",
    );
    assertEquals(
      audit.includes("POST_TOOL_RESPONSE:memory_list"),
      decision === "allow" || decision === "post",
    );
  });
}

Deno.test("native requests require both offered and currently available tool names", async () => {
  for (const decision of ["hidden", "late", "revoke"] as const) {
    const { handlers, result } = await fixture("memory_list", {}, decision);
    assertEquals(handlers, []);
    assertStringIncludes(result, "unavailable");
  }
});

Deno.test("tool discovery returns schemas only within the offered and live tool set", async () => {
  for (const decision of ["hidden", "late", "allow"] as const) {
    const { result, handlers, audit } = await fixture(
      searchToolsDefinition.name,
      { query: "select:memory_list" },
      decision,
    );
    assertEquals(handlers, []);
    assertEquals(
      JSON.parse(result).tools.map((t: { name: string }) => t.name),
      decision === "allow" ? ["memory_list"] : [],
    );
    assert(audit.includes("PRE_TOOL_CALL:search_tools"));
    assert(audit.includes("POST_TOOL_RESPONSE:search_tools"));
  }
});

Deno.test("gateway workflows require a trusted per-invocation step dispatcher", async () => {
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "PUBLIC",
  });
  const run = await workflows("workflow_run", {
    yaml: readStep,
    dispatchWorkflowStep: "allow",
  });
  assertEquals(JSON.parse(run!).status, "failed");
});

Deno.test("saved child workflows inherit the scheduler shell restriction", async () => {
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "PUBLIC",
    allowShellExecution: false,
  });
  await workflows("workflow_save", {
    name: "child",
    yaml: workflow(`  - local:
      run:
        shell:
          command: fixture`),
  });
  let calls = 0;
  const result = await workflows("workflow_run", {
    yaml: workflow(`  - child:
      run:
        workflow:
          name: child`),
  }, {
    dispatchWorkflowStep: () => {
      calls++;
      return Promise.resolve("unexpected");
    },
  });
  assertEquals(calls, 0);
  assertEquals(JSON.parse(result!).status, "failed");
});

Deno.test("MCP workflow steps bind the exact connector and method even when their public names collide", async () => {
  const yaml = workflow(`  - lookup:
      call: triggerfish:mcp
      with:
        server: inventory
        tool: admin_list
        arguments: {}`);
  for (const serverId of ["inventory", "inventory_admin"]) {
    const match = serverId === "inventory";
    const { result, handlers } = await fixture(
      "workflow_run",
      { yaml },
      "allow",
      {
        name: "mcp_inventory_admin_list",
        description: "inventory fixture",
        parameters: {},
        mcpTarget: { serverId, toolName: match ? "admin_list" : "list" },
      },
    );
    assertEquals(JSON.parse(result).status, match ? "completed" : "failed");
    assertEquals(handlers.includes("mcp_inventory_admin_list"), match);
  }
});

Deno.test("pagination enforces the source session, classification and current source policy", async () => {
  const user = (name: string) =>
    createSession({ userId: name as UserId, channelId: "cli" as ChannelId });
  const owner = user("operator"), other = user("other");
  let visible = true, denied = false;
  let taint: "PUBLIC" | "INTERNAL" = "INTERNAL";
  let reads = 0;
  const base = createHookRunner(createPolicyEngine());
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    getSessionTaint: () => taint,
    maxToolResponseChars: 16,
    hookRunner: {
      async evaluateHook(hook, context) {
        const allow = await base.evaluateHook(hook, context);
        return denied && hook === "PRE_TOOL_CALL" &&
            context.input.tool_name === "fixture_read"
          ? { ...allow, allowed: false, action: "BLOCK" }
          : allow;
      },
    },
    getExtraTools: () =>
      visible
        ? [{
          name: "fixture_read",
          parameters: {},
          description: "read fixture",
        }]
        : [],
    toolExecutor() {
      reads++;
      return Promise.resolve("0123456789ABCDEFretained-page");
    },
  });
  const call = (
    session: typeof owner,
    name: string,
    args: Record<string, unknown>,
  ) =>
    agent.executeOperatorTool({ name, args }, {
      session,
      targetClassification: "INTERNAL",
      requireActiveTool: true,
    });
  const first = await call(owner, "fixture_read", {});
  assert(first.ok);
  const cache_id = first.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
  assert(cache_id);
  const more = (session = owner) =>
    call(session, "read_more", { cache_id, offset: 16 });
  assertEquals((await more(other)).ok, false);
  taint = "PUBLIC";
  assertEquals((await more()).ok, false);
  taint = "INTERNAL";
  visible = false;
  assertEquals((await more()).ok, false);
  visible = true;
  denied = true;
  assertEquals((await more()).ok, false);
  denied = false;
  assertEquals(await more(), { ok: true, value: "retained-page" });
  agent.clearHistory(owner.id);
  assertEquals((await more()).ok, false);
  assertEquals(reads, 1);
});

Deno.test("Tidepool saved workflow execution uses the owner's live dispatcher and returns a complete receipt", async () => {
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "tidepool" as ChannelId,
  });
  const hooks = createHookRunner(createPolicyEngine());
  let deny = "workflow_run";
  const called: string[] = [];
  const store = createWorkflowStore(createMemoryStorage());
  const executor = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "PUBLIC",
  });
  await executor("workflow_save", { name: "approved", yaml: readStep });
  const chat = createChatSession({
    session,
    providerRegistry: createProviderRegistry(),
    tools: [...buildWorkflowToolDefinitions(), {
      name: "memory_list",
      parameters: {},
      description: "fixture",
    }],
    hookRunner: {
      async evaluateHook(hook, context) {
        const result = await hooks.evaluateHook(hook, context);
        if (
          hook === "PRE_TOOL_CALL" && context.input.tool_name === deny
        ) return { ...result, allowed: false, action: "BLOCK" };
        return result;
      },
    },
    async toolExecutor(name, args, ctx) {
      called.push(name);
      return await executor(name, args, ctx) ?? "x".repeat(13_000);
    },
  });
  assert(chat.runSavedWorkflow);
  await assertRejects(
    () => chat.runSavedWorkflow!("approved"),
    Error,
    "blocked",
  );
  assertEquals(called, []);
  deny = "memory_list";
  assertEquals(
    JSON.parse(await chat.runSavedWorkflow("approved")).status,
    "failed",
  );
  assertEquals(called, ["workflow_run"]);
  deny = "";
  const completed = JSON.parse(await chat.runSavedWorkflow("approved"));
  assertEquals(completed.status, "completed");
  assertEquals(completed.output.evidence.length, 13_000);
});

Deno.test("saved workflow steps keep resolved credentials out of stored and returned output", async () => {
  const marker = "fixture-credential";
  const reference = "{{secret:fixture}}";
  const keychain = createMemorySecretStore();
  await keychain.setSecret("fixture", marker);
  const session = createSession({
    userId: "operator" as UserId,
    channelId: "cli" as ChannelId,
  });
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "INTERNAL",
  });
  let dispatched: unknown;
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    getSessionTaint: () => "INTERNAL",
    secretStore: keychain,
    tools: [...buildWorkflowToolDefinitions(), {
      name: "web_fetch",
      description: "fixture",
      parameters: {},
    }],
    async toolExecutor(name, input, ctx) {
      if (name === "web_fetch") {
        dispatched = input.headers;
        return JSON.stringify(input.headers);
      }
      return await workflows(name, input, ctx) ?? "Error: unexpected";
    },
  });
  const execute = (name: string, args: Record<string, unknown>) =>
    agent.executeOperatorTool({ name, args }, {
      session,
      targetClassification: "INTERNAL",
      requireActiveTool: true,
    });
  const yaml = workflow(`  - request:
      call: http
      with:
        endpoint: https://fixture.invalid/
        headers:
          X-API-Key: "${reference}"`);
  assert((await execute("workflow_save", { name: "retained", yaml })).ok);
  assertEquals(
    (await store.loadWorkflowDefinition("retained", "INTERNAL"))?.yaml,
    yaml,
  );
  const run = await execute("workflow_run", { name: "retained" });
  assert(run.ok);
  const result = JSON.parse(run.value);
  assertEquals(result.status, "completed");
  assertEquals(dispatched, { "X-API-Key": marker });
  assert(!run.value.includes(marker));
  assert(
    !JSON.stringify(await store.loadWorkflowRun(result.runId, "INTERNAL"))
      .includes(marker),
  );
});

Deno.test("a denied workflow POST leaves no receipt in saved run history", async () => {
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "INTERNAL",
  });
  const base = createHookRunner(createPolicyEngine());
  let denied = true;
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    tools: buildWorkflowToolDefinitions(),
    getSessionTaint: () => "INTERNAL",
    hookRunner: {
      async evaluateHook(hook, context) {
        const decision = await base.evaluateHook(hook, context);
        return denied && hook === "POST_TOOL_RESPONSE"
          ? { ...decision, allowed: false, action: "BLOCK" }
          : decision;
      },
    },
    toolExecutor: async (name, args, context) =>
      await workflows(name, args, context) ?? "unknown",
  });
  const tool = agent.getSessionTool("workflow_run", session);
  assert(tool);
  const args = {
    yaml: workflow(`  - evidence:
      set:
        observed: fixture`),
  };
  assert((await tool.invoke(args)).blocked);
  assertEquals(await store.listWorkflowRuns("INTERNAL"), []);
  const withheld = await store.listWorkflowRuns("RESTRICTED");
  assertEquals(withheld.length, 1);
  assertEquals(withheld[0].status, "completed");
  assertEquals(withheld[0].output, {});
  assertEquals(withheld[0].events, []);
  assert(!JSON.stringify(withheld).includes("fixture"));
  denied = false;
  const result = await tool.invoke(args);
  assert(!result.blocked);
  assertEquals((await store.listWorkflowRuns("INTERNAL")).length, 1);
  assertEquals(
    await store.loadWorkflowRun(
      JSON.parse(result.resultText).runId,
      "INTERNAL",
    ),
    JSON.parse(result.resultText),
  );
});

Deno.test("a cached page uses the completed exact approval and a thrown handler never attests a return", async () => {
  const { createToolApprovalService } = await import(
    "../../src/core/tool_approval_service.ts"
  );
  const dir = await Deno.makeTempDir();
  try {
    const inbox = createToolApprovalService(dir + "/approval.db");
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "cli" as ChannelId,
    });
    const base = createHookRunner(createPolicyEngine());
    let ruleId = "fixture-read";
    let runs = 0;
    const agent = createOrchestrator({
      providerRegistry: createProviderRegistry(),
      tools: [{ name: "fixture_read", description: "", parameters: {} }],
      maxToolResponseChars: 12,
      hookRunner: {
        toolApprovalInbox: inbox,
        async evaluateHook(hook, context) {
          const result = await base.evaluateHook(hook, context);
          return hook === "PRE_TOOL_CALL" &&
              context.input.tool_name === "fixture_read"
            ? { ...result, ruleId, action: "REQUIRE_APPROVAL", allowed: false }
            : result;
        },
      },
      toolExecutor(_name, args) {
        runs++;
        if (args.fail) throw new Error("upstream body");
        return Promise.resolve("0123456789ABpage-two");
      },
    });
    const call = (name: string, args: Record<string, unknown>) =>
      agent.executeOperatorTool({ name, args }, {
        session,
        targetClassification: "PUBLIC",
        signal: AbortSignal.timeout(3000),
      });
    for (const fail of [false, true]) {
      const pending = call("fixture_read", { fail });
      let request;
      for (let i = 0; i < 150 && !request; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        request = inbox.list().records.find((item) =>
          item.status === "pending"
        );
      }
      assert(request);
      assert(inbox.decide(request.id, "approved"));
      const result = await pending;
      assert(result.ok);
      const receipt = inbox.list().records.find((item) =>
        item.id === request.id
      );
      assert(receipt);
      assertEquals(receipt.dispatchOutcome, fail ? "failed" : "returned");
      assertEquals(receipt.handlerReturnedAt !== undefined, !fail);
      if (fail) continue;
      const cache_id = result.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
      assert(cache_id);
      const page = () => call("read_more", { cache_id, offset: 12 });
      assertEquals(await page(), { ok: true, value: "page-two" });
      ruleId = "different-rule";
      assertEquals((await page()).ok, false);
      assertEquals(runs, 1);
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("resolved credentials cannot replace a tool destination or enter its policy input", async () => {
  const store = createMemorySecretStore();
  const secret = "https://private.fixture.invalid/";
  await store.setSecret("destination", secret);
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "cli" as ChannelId,
  });
  const base = createHookRunner(createPolicyEngine());
  const policyInputs: unknown[] = [];
  let sends = 0;
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    tools: [{ name: "web_fetch", description: "", parameters: {} }],
    secretStore: store,
    getSessionTaint: () => "INTERNAL",
    hookRunner: {
      async evaluateHook(hook, context) {
        policyInputs.push(context.input);
        return await base.evaluateHook(hook, context);
      },
    },
    toolExecutor() {
      sends++;
      return Promise.resolve("sent");
    },
  });
  const handle = agent.getSessionTool("web_fetch", session);
  assert(handle);
  const result = await handle.invoke({ url: "{{secret:destination}}" });
  assertStringIncludes(result.resultText, "denied by policy");
  assertEquals(sends, 0);
  assert(!JSON.stringify(policyInputs).includes(secret));
});

Deno.test("canceling a saved workflow wakes its wait and releases the owner turn", async () => {
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "tidepool" as ChannelId,
  });
  const store = createWorkflowStore(createMemoryStorage());
  const { createWorkflowRunRegistry } = await import(
    "../../src/workflow/registry.ts"
  );
  const registry = createWorkflowRunRegistry();
  const started = Promise.withResolvers<string>();
  registry.subscribe((event) => {
    if (event.type === "task_progress") started.resolve(event.runId);
  });
  const workflows = createWorkflowToolExecutor({
    registry,
    store,
    getSessionTaint: () => "PUBLIC",
  });
  const yaml = workflow("  - pause:\n      wait: PT30S");
  await workflows("workflow_save", { name: "waiting", yaml });
  const chat = createChatSession({
    session,
    providerRegistry: createProviderRegistry(),
    tools: buildWorkflowToolDefinitions(),
    hookRunner: createHookRunner(createPolicyEngine()),
    toolExecutor: async (name, args, ctx) => {
      return await workflows(name, args, ctx) ?? "Error: Missing tool.";
    },
  });
  const lifetime = new AbortController();
  const run = chat.runSavedWorkflow!("waiting", lifetime.signal);
  const runId = await started.promise;
  lifetime.abort();
  await assertRejects(() => run);
  const withheld = await store.loadWorkflowRun(runId, "RESTRICTED");
  assertEquals(withheld?.status, "cancelled");
  assertEquals(withheld?.output, {});
  assertEquals(await store.loadWorkflowRun(runId, "PUBLIC"), null);
  const cancelled = AbortSignal.abort();
  await assertRejects(() => chat.runSavedWorkflow!("waiting", cancelled));
});

Deno.test("approved credentials authorize the reviewed request and never attest a refused destination", async () => {
  const { createToolApprovalService } = await import(
    "../../src/core/tool_approval_service.ts"
  );
  const directory = await Deno.makeTempDir();
  try {
    const inbox = createToolApprovalService(directory + "/inbox.db");
    const secrets = createMemorySecretStore();
    await secrets.setSecret("key", "fixture-key");
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    });
    const base = createHookRunner(createPolicyEngine());
    const requests: unknown[] = [];
    const agent = createOrchestrator({
      providerRegistry: createProviderRegistry(),
      secretStore: secrets,
      getSessionTaint: () => "INTERNAL",
      tools: [{ name: "web_fetch", description: "", parameters: {} }],
      hookRunner: {
        toolApprovalInbox: inbox,
        async evaluateHook(hook, context) {
          const result = await base.evaluateHook(hook, context);
          return hook === "PRE_TOOL_CALL"
            ? {
              ...result,
              allowed: false,
              action: "REQUIRE_APPROVAL",
              ruleId: "review-web",
            }
            : result;
        },
      },
      toolExecutor(_name, args) {
        requests.push(args);
        return Promise.resolve("ok");
      },
    });
    for (const url of ["https://fixture.invalid/", "{{secret:key}}"]) {
      const tool = agent.getSessionTool(
        "web_fetch",
        session,
        AbortSignal.timeout(3000),
      );
      assert(tool);
      const pending = tool.invoke({
        url,
        headers: { Authorization: "{{secret:key}}" },
      });
      let request;
      for (let i = 0; i < 150 && !request; i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        request = inbox.list().records.find((item) =>
          item.status === "pending"
        );
      }
      assert(request && inbox.decide(request.id, "approved"));
      const result = await pending;
      const refused = url.startsWith("{{");
      assertEquals(result.blocked, refused);
      const receipt = inbox.list().records.find((item) =>
        item.id === request.id
      );
      assert(receipt);
      assertEquals(receipt.handlerReturnedAt !== undefined, !refused);
      assertEquals(receipt.dispatchOutcome, refused ? "blocked" : "returned");
    }
    assertEquals(requests, [{
      url: "https://fixture.invalid/",
      headers: { Authorization: "fixture-key" },
    }]);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});

Deno.test("closing the Tidepool workflow socket cancels the dispatched run", async () => {
  const { createWorkflowsTopicDispatcher } = await import(
    "../../src/tools/tidepool/host/host_dispatch_workflows.ts"
  );
  const { createTidepoolWorkflowsHandler } = await import(
    "../../src/tools/tidepool/host/host_workflows.ts"
  );
  const { createWorkflowRunRegistry } = await import(
    "../../src/workflow/registry.ts"
  );
  const store = createWorkflowStore(createMemoryStorage());
  const workflows = createWorkflowToolExecutor({
    store,
    getSessionTaint: () => "PUBLIC",
  });
  await workflows("workflow_save", {
    name: "waiting",
    yaml: workflow("  - pause:\n      wait: PT30S"),
  });
  const entered = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>();
  const handler = createTidepoolWorkflowsHandler(
    store,
    createWorkflowRunRegistry(),
    {
      workflowExecutor: async (_name, _args, signal) => {
        assert(signal);
        entered.resolve();
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true })
        );
        stopped.resolve();
        return "{}";
      },
    },
  );
  const dispatch = createWorkflowsTopicDispatcher(handler, () => "PUBLIC");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (req) => {
      const { socket, response } = Deno.upgradeWebSocket(req);
      socket.onmessage = ({ data }) => dispatch(JSON.parse(data), socket);
      return response;
    },
  );
  const client = new WebSocket(`ws://127.0.0.1:${server.addr.port}`);
  client.onopen = () =>
    client.send(
      JSON.stringify({ action: "start", payload: { name: "waiting" } }),
    );
  const timeout = setTimeout(() => {
    entered.reject(new Error("start timeout"));
    stopped.reject(new Error("disconnect timeout"));
  }, 3000);
  try {
    await entered.promise;
    client.close();
    await stopped.promise;
  } finally {
    clearTimeout(timeout);
    if (client.readyState < WebSocket.CLOSING) client.close();
    await server.shutdown();
  }
});
