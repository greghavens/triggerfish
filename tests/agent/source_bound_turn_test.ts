import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createMessageStore } from "../../src/core/conversation/conversation_store.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createLineageStore } from "../../src/core/session/lineage_store.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { SOURCE_READ_REQUIRED } from "../../src/agent/dispatch/source_bound_turn.ts";
import { createToolApprovalService } from "../../src/core/tool_approval_service.ts";
import type { AgentTurnCheckpoint } from "../../src/core/types/orchestrator.ts";

for (
  const mode of [
    "native",
    "legacy",
    "checkpoint",
    "stream-revocation",
    "derived-write",
    "approval-read",
    "provider-error",
  ] as const
) {
  Deno.test(`Live source output stays turn-local under ${mode}`, async () => {
    const session = createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    });
    const messageStore = createMessageStore(createMemoryStorage());
    const lineageStore = createLineageStore(createMemoryStorage());
    const lineage: unknown[] = [];
    const registry = createProviderRegistry();
    const raw = "Protected retained result for selected service";
    const derived = "Reviewed the protected service in full.";
    const events: unknown[] = [];
    const privateDiagnostic = "private upstream request diagnostic";
    let protectedFailures = 0;
    let allowed = true;
    let calls = 0;
    const seen: string[] = [];
    const challengesInbox = mode === "derived-write" ||
      mode === "approval-read";
    const nextTool = mode === "approval-read"
      ? "operator_runs"
      : "fixture_write";
    const complete = (messages: readonly unknown[]) => {
      seen.push(JSON.stringify(messages));
      calls++;
      if (mode === "provider-error" && calls === 3) {
        throw new Error(privateDiagnostic);
      }
      const toolCalls = calls === 2
        ? [{
          ...(mode !== "legacy" && { id: "read-1" }),
          type: "function",
          function: { name: "fixture_read", arguments: "{}" },
        }]
        : challengesInbox && calls === 3
        ? [{
          id: "write-1",
          type: "function",
          function: {
            name: nextTool,
            arguments: JSON.stringify(
              mode === "approval-read"
                ? { action: "search_case_evidence", query: raw }
                : { copied: raw },
            ),
          },
        }]
        : [];
      const content = calls === 1
        ? "The earlier public context is retained."
        : calls === (challengesInbox ? 4 : 3)
        ? derived
        : calls === (challengesInbox ? 5 : 4)
        ? "This is a separate follow-up."
        : "";
      return { content, toolCalls, usage: { inputTokens: 1, outputTokens: 1 } };
    };
    registry.register({
      name: "fixture",
      supportsStreaming: mode === "stream-revocation",
      complete: (messages) => Promise.resolve(complete(messages)),
      ...(mode === "stream-revocation" &&
        {
          async *stream(messages: readonly unknown[]) {
            const r = complete(messages);
            yield { text: r.content, done: false };
            yield {
              text: "",
              done: true,
              toolCalls: r.toolCalls,
              usage: r.usage,
            };
          },
        }),
    });
    registry.setDefault("fixture");
    const hooks = createHookRunner(createPolicyEngine());
    const approvalDir = challengesInbox ? await Deno.makeTempDir() : undefined;
    const inbox = approvalDir &&
      createToolApprovalService(approvalDir + "/approval.db");
    let adviceCalls = 0;
    let inboxCalls = 0;
    const agent = createOrchestrator({
      providerRegistry: registry,
      hookRunner: {
        ...(inbox && {
          toolApprovalInbox: {
            ...inbox,
            wait: () => {
              inboxCalls++;
              throw new Error("Source-derived operation reached the inbox");
            },
          },
          reviewApprovalAdvice: () => {
            adviceCalls++;
            return Promise.resolve();
          },
        }),
        async evaluateHook(hook, context) {
          const r = await hooks.evaluateHook(hook, context);
          if (
            challengesInbox && hook === "PRE_TOOL_CALL" &&
            context.input.tool_name === nextTool
          ) {
            if (mode === "derived-write") {
              assert(!JSON.stringify(context).includes(raw));
            }
            assert(!JSON.stringify(context.auditInput).includes(raw));
            return {
              ...r,
              action: "REQUIRE_APPROVAL",
              allowed: false,
              ruleId: "source-fixture",
            };
          }
          if (
            mode === "stream-revocation" && hook === "PRE_OUTPUT" &&
            context.input.content === derived
          ) allowed = false;
          return r;
        },
      },
      messageStore,
      lineageStore: {
        ...lineageStore,
        create(input) {
          lineage.push(input);
          return lineageStore.create(input);
        },
      },
      onEvent: (e) => events.push(e),
      onProtectedModelFailure: () => protectedFailures++,
      tools: ["fixture_read", "fixture_write", "operator_runs"].map((name) => ({
        name,
        description: "Fixture",
        parameters: {},
      })),
      toolExecutor: (name, _args, context) => {
        assertEquals(name, "fixture_read");
        context!.bindResponseSource!(
          () => true,
          () => Promise.resolve(allowed),
        );
        return Promise.resolve(raw);
      },
    });
    const options = { session, targetClassification: "PUBLIC" as const };
    assert(
      (await agent.executeAgentTurn({
        ...options,
        message: "prior public context",
      })).ok,
    );
    let checkpoint: AgentTurnCheckpoint | undefined;
    const read = () =>
      agent.executeAgentTurn({
        ...options,
        message: "read retained result",
        ...(mode === "checkpoint" &&
          {
            onToolBatchCheckpoint(value: AgentTurnCheckpoint) {
              checkpoint = value;
              return Promise.resolve();
            },
          }),
      });
    if (mode === "provider-error") {
      const error = await assertRejects(read, Error);
      assertEquals(error.message, "The protected model call failed");
      assertStringIncludes(seen[2], raw);
      assertEquals(protectedFailures, 1);
      assert(!JSON.stringify(events).includes(privateDiagnostic));
      for (
        const value of [
          agent.getHistory(session.id),
          await messageStore.loadActive(session.id),
          lineage,
        ]
      ) {
        const projection = JSON.stringify(value);
        assert(!projection.includes(privateDiagnostic));
        assert(!projection.includes(raw));
      }
      return;
    }
    const result = await read();
    if (mode === "checkpoint") {
      assert(checkpoint);
      assert(!JSON.stringify(checkpoint).includes(raw));
      assertStringIncludes(seen[2], raw);
      assertStringIncludes(JSON.stringify(checkpoint), SOURCE_READ_REQUIRED);
    } else {
      assertStringIncludes(seen[2], raw);
    }
    if (mode === "stream-revocation") {
      assert(!result.ok);
      assert(!JSON.stringify(events).includes(derived));
    } else assert(result.ok);
    const memory = JSON.stringify(agent.getHistory(session.id));
    const durable = JSON.stringify(await messageStore.loadActive(session.id));
    for (const projection of [memory, durable, JSON.stringify(lineage)]) {
      assert(!projection.includes(raw));
      assert(!projection.includes(derived));
      assertStringIncludes(projection, "prior public context");
    }
    assertStringIncludes(memory, SOURCE_READ_REQUIRED);
    allowed = false;
    assert(
      (await agent.executeAgentTurn({ ...options, message: "follow up" })).ok,
    );
    assert(!seen.at(-1)!.includes(raw));
    assertStringIncludes(seen.at(-1)!, "prior public context");
    assertEquals(calls, challengesInbox ? 5 : 4);
    if (inbox && approvalDir) {
      try {
        assertEquals(inbox.list().records, []);
        assertEquals(inboxCalls, 0);
        assertEquals(adviceCalls, 0);
      } finally {
        await Deno.remove(approvalDir, { recursive: true });
      }
    }
    if (challengesInbox) {
      assertStringIncludes(
        seen[3],
        mode === "derived-write"
          ? "current tool source is unavailable"
          : "Request this approval in a separate owner turn",
      );
      assert(
        !events.some((event) =>
          JSON.stringify(event).includes(nextTool) &&
          JSON.stringify(event).includes(raw)
        ),
      );
    }
  });
}
