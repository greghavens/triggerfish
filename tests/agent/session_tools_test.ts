import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { bindModelCallScope } from "../../src/agent/providers/monitoring.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { fingerprintToolJson } from "../../src/core/mcp_tool_binding.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { TOOL_GROUPS } from "../../src/gateway/tools/defs/tool_groups.ts";
import { sentinelBuiltinToolDefinitions } from "../../src/gateway/sentinel_agent.ts";
import { operatorRunTool } from "../../src/gateway/operator_run_tool.ts";
import { buildReadMoreToolDefinition } from "../../src/agent/dispatch/response_cap.ts";
import { createPlanManager } from "../../src/agent/plan/plan.ts";
import { TERMINAL_TOOL_NAMES } from "../../src/core/terminal_tool.ts";

const session = createSession({
  userId: "owner" as UserId,
  channelId: "cli" as ChannelId,
});

Deno.test("durable workflow steps cannot capture private terminal transcripts", async () => {
  let reached = false;
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    isOwnerSession: () => true,
    tools: ["run_command", "workflow_run", ...TERMINAL_TOOL_NAMES].map(
      (name) => ({
        name,
        description: name,
        parameters: {},
      }),
    ),
    async toolExecutor(name, _, context) {
      if (name !== "workflow_run") {
        reached = true;
        return "unexpected terminal handler";
      }
      assert(context?.dispatchWorkflowStep);
      for (const terminal of TERMINAL_TOOL_NAMES) {
        assert(agent.getSessionTool(terminal, session));
        await assertRejects(
          () => context.dispatchWorkflowStep!(terminal, {}),
          Error,
          "unavailable",
        );
      }
      return "checked";
    },
  });
  const workflow = agent.getSessionTool("workflow_run", session);
  assert(workflow);
  assertEquals((await workflow.invoke({})).resultText, "checked");
  assertFalse(reached);
});

Deno.test("each registered model tool enforces PRE and POST on direct invocation", async () => {
  const tools = [
    ...Object.values(TOOL_GROUPS).flatMap((group) => group()),
    ...sentinelBuiltinToolDefinitions(),
    operatorRunTool,
    buildReadMoreToolDefinition(),
  ];
  const names = new Set(tools.map((tool) => tool.name));
  const base = createHookRunner(createPolicyEngine());
  const plansDir = await Deno.makeTempDir();
  try {
    let denial: "PRE_TOOL_CALL" | "POST_TOOL_RESPONSE" | undefined;
    const events: string[] = [];
    const plans = createPlanManager({ plansDir });
    const agent = createOrchestrator({
      tools,
      planManager: plans,
      isOwnerSession: () => true,
      providerRegistry: createProviderRegistry(),
      hookRunner: {
        async evaluateHook(hook, context) {
          events.push(hook);
          const decision = await base.evaluateHook(hook, context);
          return hook === denial
            ? { ...decision, allowed: false, action: "BLOCK" }
            : decision;
        },
      },
      toolExecutor(name) {
        events.push("handler:" + name);
        return Promise.resolve("test result");
      },
    });
    for (const name of names) {
      const tool = agent.getSessionTool(name, session);
      assert(tool, name);
      assertEquals(Object.keys(tool), ["invoke"]);
      for (
        denial of ["PRE_TOOL_CALL", "POST_TOOL_RESPONSE", undefined] as const
      ) {
        events.length = 0;
        const result = await tool.invoke({});
        assertEquals(events[0], "PRE_TOOL_CALL", name);
        if (denial === "PRE_TOOL_CALL") {
          assertEquals(events, ["PRE_TOOL_CALL"], name);
          assert(result.blocked, name);
          continue;
        }
        assertEquals(events.at(-1), "POST_TOOL_RESPONSE", name);
        const internal = [
          "read_more",
          "search_tools",
          "sleep",
          "plan_manage",
          "plan_step_complete",
          "plan_status",
        ].includes(name);
        assertEquals(
          events.filter((event) => event === "handler:" + name).length,
          internal ? 0 : 1,
          name,
        );
        assertEquals(result.blocked, denial !== undefined, name);
        if (denial) {
          assertEquals(
            result.resultText,
            "Tool response withheld by policy.",
            name,
          );
        }
      }
    }
  } finally {
    await Deno.remove(plansDir, { recursive: true });
  }
});

Deno.test("a held tool loses authority when its session or registration changes", async () => {
  let active = session.id as string;
  const target = {
    serverId: "inventory",
    toolName: "read",
    connectionId: "one",
  };
  const def = {
    name: "mcp_inventory_read",
    parameters: {},
    description: "",
    mcpTarget: target,
  };
  let runs = 0;
  const agent = createOrchestrator({
    tools: [def],
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    isToolSessionCurrent: (id) => id === active,
    toolExecutor() {
      runs++;
      return Promise.resolve("read");
    },
  });
  const tool = agent.getSessionTool(def.name, session);
  assert(tool);
  active = "peer";
  assert((await tool.invoke({})).blocked);
  active = session.id;
  target.connectionId = "two";
  assert((await tool.invoke({})).blocked);
  assertEquals(runs, 0);
  assertFalse(!!agent.getSessionTool("unregistered", session));
});

Deno.test("nested workflow authority expires when the workflow returns", async () => {
  let lateStep: import("../../src/core/types/tool.ts").ToolExecutionContext[
    "dispatchWorkflowStep"
  ];
  let runs = 0;
  const agent = createOrchestrator({
    tools: ["workflow_run", "read_file"].map((name) => ({
      name,
      description: "",
      parameters: {},
    })),
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    toolExecutor(name, _args, context) {
      if (name === "workflow_run") lateStep = context?.dispatchWorkflowStep;
      else runs++;
      return Promise.resolve("done");
    },
  });
  const outer = agent.getSessionTool("workflow_run", session);
  assert(outer);
  assertEquals((await outer.invoke({})).resultText, "done");
  assert(lateStep);
  await assertRejects(() => lateStep!("read_file", {}));
  assertEquals(runs, 0);
});

Deno.test("direct tool execution sanitizes exceptions before POST", async () => {
  const responses: unknown[] = [];
  const base = createHookRunner(createPolicyEngine());
  const agent = createOrchestrator({
    tools: [{ name: "read_file", description: "", parameters: {} }],
    providerRegistry: createProviderRegistry(),
    hookRunner: {
      evaluateHook(hook, context) {
        if (hook === "POST_TOOL_RESPONSE") {
          responses.push(context.input.tool_response);
        }
        return base.evaluateHook(hook, context);
      },
    },
    toolExecutor() {
      throw new Error("sensitive upstream error");
    },
  });
  const tool = agent.getSessionTool("read_file", session);
  assert(tool);
  assertEquals(
    (await tool.invoke({})).resultText,
    "Error: Tool execution failed.",
  );
  assertEquals(responses, ["Error: Tool execution failed."]);
});

Deno.test("resetting a session retires its direct tool handles", async () => {
  const other = createSession({
    userId: "other" as UserId,
    channelId: "cli" as ChannelId,
  });
  const agent = createOrchestrator({
    tools: [{ name: "read_file", description: "", parameters: {} }],
    providerRegistry: createProviderRegistry(),
    hookRunner: createHookRunner(createPolicyEngine()),
    toolExecutor: () => Promise.resolve("read"),
  });
  const old = agent.getSessionTool("read_file", session),
    peer = agent.getSessionTool("read_file", other);
  assert(old && peer);
  agent.clearHistory(session.id);
  assert((await old.invoke({})).blocked);
  assertEquals((await peer.invoke({})).resultText, "read");
});

Deno.test("a classification change during either hook invalidates its decision", async () => {
  const base = createHookRunner(createPolicyEngine());
  for (const phase of ["PRE_TOOL_CALL", "POST_TOOL_RESPONSE"]) {
    let taint: "PUBLIC" | "INTERNAL" = "PUBLIC";
    let runs = 0;
    const agent = createOrchestrator({
      tools: [{ name: "read_file", parameters: {}, description: "" }],
      providerRegistry: createProviderRegistry(),
      getSessionTaint: () => taint,
      hookRunner: {
        async evaluateHook(hook, ctx) {
          const verdict = await base.evaluateHook(hook, ctx);
          if (hook === phase) taint = "INTERNAL";
          return verdict;
        },
      },
      toolExecutor() {
        runs++;
        return Promise.resolve("classified result");
      },
    });
    const tool = agent.getSessionTool("read_file", session);
    assert(tool);
    const result = await tool.invoke({});
    assert(result.blocked);
    assertFalse(result.resultText.includes("classified result"));
    assertEquals(runs, phase === "PRE_TOOL_CALL" ? 0 : 1);
  }
});

Deno.test("owner control calls keep their policy hooks under a restricted skill", async () => {
  const hooks = createHookRunner(createPolicyEngine());
  const checked: string[] = [];
  const agent = createOrchestrator({
    tools: ["operator_runs", "healthcheck", "workflow_run"].map((name) => ({
      name,
      description: "",
      parameters: {},
    })),
    isOwnerSession: () => true,
    getActiveSkillContext: () => ({
      name: "reader",
      requiresTools: [],
      networkDomains: [],
      classificationCeiling: "PUBLIC",
    }),
    providerRegistry: createProviderRegistry(),
    hookRunner: {
      async evaluateHook(hook, context) {
        checked.push(hook);
        return await hooks.evaluateHook(hook, context);
      },
    },
    toolExecutor: () => Promise.resolve("read"),
  });
  for (const name of ["operator_runs", "healthcheck"]) {
    assertFalse(!!agent.getSessionTool(name, session));
    assert(
      (await agent.executeOperatorTool({ name, args: {} }, {
        session,
        targetClassification: "PUBLIC",
      })).ok,
    );
    assert(
      checked.includes("PRE_TOOL_CALL") &&
        checked.includes("POST_TOOL_RESPONSE"),
    );
    checked.length = 0;
  }
  assertFalse(
    (await agent.executeOperatorTool({ name: "workflow_run", args: {} }, {
      session,
      targetClassification: "PUBLIC",
      requireActiveTool: true,
    })).ok,
  );
});

Deno.test("a plan refusal runs PRE without raising session taint", async () => {
  const plansDir = await Deno.makeTempDir();
  try {
    const planManager = createPlanManager({ plansDir });
    planManager.enter(session.id, "Read the configuration");
    const hookRunner = createHookRunner(createPolicyEngine());
    const hooks: string[] = [];
    let escalations = 0;
    const agent = createOrchestrator({
      providerRegistry: createProviderRegistry(),
      tools: [{ name: "write_file", description: "", parameters: {} }],
      planManager,
      isOwnerSession: () => true,
      toolClassifications: new Map([["write_file", "INTERNAL"]]),
      escalateTaint: () => {
        escalations++;
      },
      hookRunner: {
        async evaluateHook(hook, context) {
          hooks.push(hook);
          return await hookRunner.evaluateHook(hook, context);
        },
      },
      toolExecutor: () => Promise.reject(new Error("unexpected handler")),
    });
    const tool = agent.getSessionTool("write_file", session);
    assert(tool);
    assert((await tool.invoke({ path: "file" })).blocked);
    assertEquals(hooks, ["PRE_TOOL_CALL"]);
    assertEquals(escalations, 0);
  } finally {
    await Deno.remove(plansDir, { recursive: true });
  }
});

Deno.test("browser descriptions authorize the captured image for its live classified model route", async () => {
  const base = createHookRunner(createPolicyEngine());
  const registry = createProviderRegistry();
  const receives: string[] = [];
  const provider = (name: string) => ({
    name,
    supportsStreaming: false,
    complete(messages: readonly unknown[]) {
      assert(JSON.stringify(messages).includes("fixture-png-bytes"));
      receives.push(name);
      return Promise.resolve({
        content: "Page description",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  });
  const primary = provider("primary");
  const restricted = provider("internal-route");
  registry.register(primary);
  registry.setDefault(primary.name);
  registry.registerClassificationOverride("INTERNAL", restricted);
  registry.registerClassificationOverride("CONFIDENTIAL", restricted);
  let sourceLevel: ClassificationLevel = "INTERNAL";
  let action: "block" | "change-page" | "swap-route" | "allow" = "block";
  let pageCurrent = true;
  let afterDeny = false;
  const agent = createOrchestrator({
    providerRegistry: bindModelCallScope(registry, {
      caseId: "browser-case",
      runId: "browser-run",
      revision: 1,
    }),
    visionProvider: provider("public-vision"),
    getSessionTaint: () => sourceLevel,
    tools: [{
      name: "browser_describe",
      description: "fixture",
      parameters: {},
    }],
    hookRunner: {
      async evaluateHook(hook, context) {
        const result = await base.evaluateHook(hook, context);
        if (hook === "PRE_OUTPUT") {
          assertEquals(context.input.destination, "internal-route");
          assertEquals(context.input.target_classification, "CONFIDENTIAL");
          assertEquals(
            context.auditInput?.content_digest,
            fingerprintToolJson(JSON.parse(String(context.input.content))),
          );
          assert(String(context.input.content).includes("fixture-png-bytes"));
          assert(
            !JSON.stringify(context.auditInput).includes("fixture-png-bytes"),
          );
          if (action === "block") {
            return { ...result, action: "BLOCK", allowed: false };
          }
          if (action === "change-page") {
            pageCurrent = false;
          }
          if (action === "swap-route") {
            registry.registerClassificationOverride("INTERNAL", primary);
          }
        }
        if (hook === "POST_TOOL_RESPONSE" && afterDeny) {
          return { ...result, action: "BLOCK", allowed: false };
        }
        return result;
      },
    },
    toolExecutor(_name, _args, context) {
      assert(context?.describeBrowserPage);
      return context.describeBrowserPage(
        "Describe",
        "fixture-png-bytes",
        () => pageCurrent,
      );
    },
  });
  const tool = agent.getSessionTool("browser_describe", session);
  assert(tool);
  sourceLevel = "RESTRICTED";
  assert((await tool.invoke({})).blocked);
  assertEquals(receives, []);
  sourceLevel = "INTERNAL";
  for (action of ["block", "change-page", "swap-route"] as const) {
    pageCurrent = true;
    assert((await tool.invoke({})).blocked);
    assertEquals(receives, []);
  }
  registry.registerClassificationOverride("INTERNAL", restricted);
  action = "allow";
  assertEquals((await tool.invoke({})).resultText, "Page description");
  afterDeny = true;
  assert((await tool.invoke({})).blocked);
  assertEquals(receives, ["internal-route", "internal-route"]);
});

for (const entryPoint of ["browser_pdf", "workflow_run"] as const) {
  Deno.test(`${entryPoint} cached output retains all browser source permissions`, async () => {
    let source = true;
    let destination = true;
    let sourcePolicy = true;
    const agent = createOrchestrator({
      providerRegistry: createProviderRegistry(),
      tools: ["browser_pdf", "workflow_run"].map((name) => ({
        name,
        description: "fixture",
        parameters: {},
      })),
      hookRunner: createHookRunner(createPolicyEngine()),
      maxToolResponseChars: 12,
      toolExecutor(name, args, context) {
        if (name === "workflow_run") {
          assert(context?.dispatchWorkflowStep);
          return context.dispatchWorkflowStep("browser_pdf", args);
        }
        assert(context?.bindResponseSource);
        context.bindResponseSource(
          () => source,
          entryPoint === "browser_pdf"
            ? () => Promise.resolve(sourcePolicy)
            : undefined,
        );
        context.bindResponseSource(() => destination);
        return Promise.resolve("0123456789ABcached screenshot data");
      },
    });
    const options = {
      session,
      targetClassification: "PUBLIC" as const,
      requireActiveTool: true,
    };
    const first = await agent.executeOperatorTool({
      name: entryPoint,
      args: { url: "https://fixture.invalid/" },
    }, options);
    assert(first.ok);
    const cache_id = first.value.match(/cache_id="([a-f0-9]+)"/)?.[1];
    assert(cache_id);
    const read = () =>
      agent.executeOperatorTool({
        name: "read_more",
        args: { cache_id, offset: 12 },
      }, options);
    assert((await read()).ok);
    if (entryPoint === "browser_pdf") {
      sourcePolicy = false;
      assert(!(await read()).ok);
      sourcePolicy = true;
    }
    source = false;
    assert(!(await read()).ok);
    source = true;
    destination = false;
    assert(!(await read()).ok);
  });
}
