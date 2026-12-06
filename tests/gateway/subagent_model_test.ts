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
    assertEquals(JSON.parse(result), { agent });
    assert((await dispatchSubagentTask({ agent, task }, allow)).startsWith("Error:"));
  }
  const agent = "opencode";
  const model = "openai/gpt-6-sol";
  const reasoning = "high";
  assertEquals(
    JSON.parse(await dispatchSubagentTask({ agent, task, model, reasoning }, allow, owner)),
    { agent, model, reasoning },
  );
  assertEquals(
    JSON.parse(await dispatchSubagentTask({
      agent: "codex-cli", task, backend: "openai", model: "gpt-6-sol", reasoning,
    }, allow, owner)),
    { agent: "codex-cli", backend: "openai", model: "gpt-6-sol", reasoning },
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
    { agent },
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
