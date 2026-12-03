import { assert, assertEquals, assertThrows } from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { pinSubagentModel } from "../../src/agent/providers/subagent_model.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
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
