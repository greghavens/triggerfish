import { assert, assertEquals, assertThrows } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { pinSubagentModel } from "../../src/agent/providers/subagent_model.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import { createToolApprovalService } from "../../src/core/tool_approval_service.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { buildAgentInlineDefinitions } from "../../src/gateway/tools/defs/agent_tool_defs.ts";
import { dispatchSubagentTask } from "../../src/gateway/tools/executor/executor_handlers.ts";

Deno.test("Claude and Codex use the same registered assignment and independent model policy", async () => {
  const registry = createProviderRegistry();
  const result = {
    content: "Verified",
    toolCalls: [],
    usage: { inputTokens: 2, outputTokens: 1 },
  };
  const claude = {
    name: "anthropic",
    model: "claude-sonnet",
    supportsStreaming: false,
    complete: () => Promise.resolve(result),
  };
  const codex = { ...claude, name: "openai", model: "gpt-5.3-codex" };
  registry.register(claude);
  registry.register(codex);
  registry.setDefault("anthropic");
  const allowed = { PUBLIC: ["anthropic", "openai"] };
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "owner" as ChannelId,
  });
  const base = createHookRunner(createPolicyEngine());
  let hooks: string[] = [];
  const assignments: unknown[] = [];
  let connected = true;
  const orchestrator = createOrchestrator({
    tools: buildAgentInlineDefinitions(),
    isOwnerSession: () => true,
    providerRegistry: registry,
    hookRunner: {
      async evaluateHook(hook, context) {
        hooks.push(hook);
        return await base.evaluateHook(hook, context);
      },
    },
    toolExecutor(_name, args, ctx) {
      return dispatchSubagentTask(args, (message, tools, options) => {
        const selected = options?.model;
        assert(selected);
        const bound = pinSubagentModel(registry, selected, allowed);
        assertEquals(bound.getDefault(), undefined);
        assertEquals(bound.getForClassification("INTERNAL"), undefined);
        const provider = bound.getForClassification("PUBLIC");
        assertEquals(provider, selected.agent === "claude" ? claude : codex);
        assignments.push({ message: JSON.parse(message), tools });
        return Promise.resolve(result.content);
      }, ctx);
    },
  });
  const tool = orchestrator.getSessionTool("subagent", session);
  assert(tool);
  const args = {
    task_name: "review_policy",
    task: "Review this change",
    context: "Preserve other edits",
    tools: "read_file",
  };
  for (const agent of ["claude", "codex"] as const) {
    hooks = [];
    assertEquals(
      await withChatSocket(
        session,
        true,
        () => connected,
        () => tool.invoke({ ...args, agent }),
      ),
      { resultText: "Verified", blocked: false },
    );
    assertEquals(hooks, ["PRE_TOOL_CALL", "POST_TOOL_RESPONSE"]);
  }
  assertEquals(assignments, [{
    message: { name: args.task_name, task: args.task, context: args.context },
    tools: args.tools,
  }, {
    message: { name: args.task_name, task: args.task, context: args.context },
    tools: args.tools,
  }]);
  const blocked = await withChatSocket(
    session,
    false,
    () => connected,
    () => tool.invoke({ ...args, agent: "claude" }),
  );
  assert(blocked.resultText.startsWith("Error:"));
  assertEquals(assignments.length, 2);
  const selection = {
    agent: "codex",
    classification: "PUBLIC",
    isCurrent: () => connected,
  } as const;
  assertThrows(() =>
    pinSubagentModel(registry, selection, { PUBLIC: ["anthropic"] })
  );
  const bound = pinSubagentModel(registry, selection, allowed);
  connected = false;
  assertEquals(bound.getForClassification("PUBLIC"), undefined);
});

Deno.test("Installed coding CLI selection uses the owner session and preserves app defaults", async () => {
  const valid = () => true;
  const task = "Review the supplied function";
  const owner = { subagentAuthority: { classification: "PUBLIC", isCurrent: valid } } as const;
  const allow = (
    message: string,
    tools: string | undefined,
    options?: import("../../src/gateway/startup/factory/subagent.ts").SubagentSpawnOptions,
  ) => {
    assertEquals(message, task);
    assertEquals(tools, undefined);
    assertEquals(options?.model, undefined);
    return Promise.resolve(JSON.stringify(options?.codingCli));
  };
  for (const agent of ["claude-code", "codex-cli", "opencode"]) {
    const result = await dispatchSubagentTask({ agent, task }, allow, owner);
    assertEquals(JSON.parse(result), { agent, classification: "PUBLIC" });
    assert((await dispatchSubagentTask({ agent, task }, allow)).startsWith("Error:"));
  }
  const agent = "opencode";
  const model = "openai/gpt-6-sol";
  const reasoning = "high";
  assertEquals(
    JSON.parse(await dispatchSubagentTask({ agent, task, model, reasoning }, allow, owner)),
    { agent, model, reasoning, classification: "PUBLIC" },
  );
  assertEquals(
    JSON.parse(await dispatchSubagentTask({
      agent: "codex-cli", task, backend: "openai", model: "gpt-6-sol", reasoning,
    }, allow, owner)),
    { agent: "codex-cli", backend: "openai", model: "gpt-6-sol", reasoning, classification: "PUBLIC" },
  );
  for (const input of [{ reasoning }, { model: "gpt-6-sol" }, { tools: "run_command" }]) {
    assert((await dispatchSubagentTask({ agent, task, ...input }, allow, owner)).startsWith("Error:"));
  }
  const classified = { subagentAuthority: { classification: "INTERNAL", isCurrent: valid } } as const;
  assert((await dispatchSubagentTask({ agent, task }, allow, classified)).startsWith("Error:"));
  assertEquals(
    JSON.parse(await dispatchSubagentTask({ agent, task }, allow, {
      ...classified, toolApprovalRequestId: "approved",
      reauthorizeOwnerApproval: () => Promise.resolve(true),
    })),
    { agent, classification: "INTERNAL" },
  );
});

Deno.test("An installed coding CLI receives a classified assignment after owner approval", async () => {
  const path = await Deno.makeTempDir();
  const approvals = createToolApprovalService(path + "/approval.db");
  const session = {
    ...createSession({ userId: "owner" as UserId, channelId: "owner" as ChannelId }),
    taint: "INTERNAL" as const,
  };
  const base = createHookRunner(createPolicyEngine());
  let launched = 0;
  const orchestrator = createOrchestrator({
    tools: buildAgentInlineDefinitions(),
    isOwnerSession: () => true,
    providerRegistry: createProviderRegistry(),
    hookRunner: { ...base, toolApprovalInbox: approvals },
    toolExecutor(_name, args, context) {
      return dispatchSubagentTask(args, (_task, _tools, options) => {
        assertEquals(options?.codingCli?.agent, "codex-cli");
        launched++;
        return Promise.resolve("Reviewed");
      }, context);
    },
  });
  const signal = AbortSignal.timeout(3000);
  const entry = orchestrator.getSessionTool("subagent", session, signal);
  assert(entry);
  const invocation = withChatSocket(session, true, () => !signal.aborted, () =>
    entry.invoke({ agent: "codex-cli", task: "Review the code formatting" }));
  try {
    let pending = approvals.list().records.find(({ status }) => status === "pending");
    while (!pending && !signal.aborted) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      pending = approvals.list().records.find(({ status }) => status === "pending");
    }
    assert(pending);
    assertEquals(launched, 0);
    assert(approvals.decide(pending.id, "approved"));
    assertEquals(await invocation, { resultText: "Reviewed", blocked: false });
    assertEquals(launched, 1);
  } finally {
    await invocation;
    await Deno.remove(path, { recursive: true });
  }
});

Deno.test("coding CLI provider headers use explicit credentials and fail before an incomplete request", async () => {
  const { configureCodexCli } = await import("../../src/exec/codex_cli_config.ts");
  const { assertRejects } = await import("@std/assert");
  const dir = await Deno.makeTempDir();
  const oldHome = Deno.env.get("CODEX_HOME");
  const oldTenant = Deno.env.get("TF_FIXTURE_TENANT");
  const selection = { agent: "codex-cli", isCurrent: () => true, classification: "PUBLIC" } as const;
  try {
    Deno.env.set("CODEX_HOME", dir);
    Deno.env.set("TF_FIXTURE_TENANT", "tenant-example");
    await Deno.writeTextFile(dir + "/config.toml", [
      'model_provider = "fixture"', '[model_providers.fixture]',
      'base_url = "https://example.invalid"', 'env_http_headers = { X-Tenant = "TF_FIXTURE_TENANT" }',
    ].join("\n"));
    const { overrides, env } = await configureCodexCli(selection);
    const header = Object.keys(env).find((key) => env[key] === "tenant-example");
    assert(header && overrides.join(" ").includes(header));
    assert(!overrides.join(" ").includes("tenant-example"));
    assert(!Object.hasOwn(env, "TF_FIXTURE_TENANT"));
    Deno.env.delete("TF_FIXTURE_TENANT");
    await assertRejects(() => configureCodexCli(selection), Error, "header is unavailable");
  } finally {
    for (const [key, value] of [["CODEX_HOME", oldHome], ["TF_FIXTURE_TENANT", oldTenant]] as const) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test({
  name: "coding CLI uses the selected account, proxy and CA, and operator cancellation reaps a stuck worker",
  ignore: Deno.build.os === "windows",
  async fn() {
    const { buildSubagentFactory } = await import("../../src/gateway/startup/factory/subagent.ts");
    const { openExecutionTraces } = await import("../../src/core/execution_traces.ts");
    const dir = await Deno.makeTempDir();
    const variables = {
      PATH: dir + ":" + Deno.env.get("PATH"), CLAUDE_CONFIG_DIR: dir,
      HTTPS_PROXY: "http://example.invalid", SSL_CERT_FILE: dir + "/ca",
      ANTHROPIC_API_KEY: "unselected-key", ANTHROPIC_BASE_URL: "https://unselected.invalid",
    };
    const saved = Object.keys(variables).map((key) => [key, Deno.env.get(key)] as const);
    const path = dir + "/traces.sqlite";
    const controller = new AbortController();
    const traces = openExecutionTraces(path);
    let active: Promise<string> | undefined;
    try {
      for (const [key, value] of Object.entries(variables)) Deno.env.set(key, value);
      await Deno.writeTextFile(dir + "/claude", [
        "#!/bin/sh", "read -r task",
        'if [ "$task" = ready ]; then',
        '  printf "%s|%s|%s|%s" "$HTTPS_PROXY" "$SSL_CERT_FILE" "$ANTHROPIC_API_KEY" "$ANTHROPIC_BASE_URL"',
        'elif [ "$task" = large ]; then',
        '  head -c 1048577 /dev/zero; exec sleep 60',
        'else',
        '  trap "" TERM; echo "$$" > "$CLAUDE_CONFIG_DIR/running"; exec sleep 60',
        'fi',
      ].join("\n"));
      await Deno.chmod(dir + "/claude", 0o700);
      const spawn = buildSubagentFactory({ create: () => { throw Error("Unexpected native assignment"); } },
        { executionTracePath: path });
      const options = { codingCli: { agent: "claude-code", classification: "CONFIDENTIAL", isCurrent: () => true },
        signal: controller.signal } as const;
      assertEquals(await spawn("ready\n", undefined, options), variables.HTTPS_PROXY + "|" + variables.SSL_CERT_FILE + "||");
      const safetyTimer = setTimeout(() => controller.abort(), 5000);
      try {
        assert((await spawn("large\n", undefined, options)).startsWith("Error:"));
        active = spawn("wait\n", undefined, options);
        let pid = "";
        while (!pid && !controller.signal.aborted) {
          pid = await Deno.readTextFile(dir + "/running").catch(() => "");
          if (!pid) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert(pid);
        assertEquals(traces.listRuns({ role: "delegated", ceiling: "PUBLIC" })?.runs.length, 0);
        const runs = traces.listRuns({ role: "delegated", ceiling: "CONFIDENTIAL" })?.runs ?? [];
        assert(runs.some((run) => run.status === "completed"));
        assert(runs.some((run) => run.status === "failed"));
        const run = runs.find((run) => run.status === "running");
        assert(run);
        assert(traces.cancelRun("delegated", run.scope.runId, "CONFIDENTIAL")?.operatorCancelled);
        assertEquals(await active, "Sub-agent error: Run cancelled by operator.");
        if (Deno.build.os === "linux") {
          assert(!await Deno.stat("/proc/" + pid.trim()).then(() => true, () => false));
        }
      } finally {
        clearTimeout(safetyTimer);
      }
    } finally {
      controller.abort();
      await active;
      traces.close();
      for (const [key, value] of saved) {
        if (value === undefined) Deno.env.delete(key);
        else Deno.env.set(key, value);
      }
      await Deno.remove(dir, { recursive: true });
    }
  },
});
