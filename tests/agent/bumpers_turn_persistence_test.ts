/**
 * Bumpers-blocked turn persistence tests.
 *
 * A turn that bumpers force-end must be recorded like any completed turn:
 * the completed tool calls and results, the assistant message carrying the
 * blocked batch, and the canned bumpers message as the final response. The
 * model is still not called again within the blocked turn.
 */
import { assert, assertEquals } from "@std/assert";
import type { LlmMessage, LlmProvider } from "../../src/agent/llm.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import type { ToolDefinition } from "../../src/agent/orchestrator/orchestrator_types.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../src/core/policy/hooks/hooks.ts";
import { createSession } from "../../src/core/types/session.ts";
import type { ChannelId, UserId } from "../../src/core/types/session.ts";
import { BUMPER_BLOCK_MESSAGE } from "../../src/core/session/bumpers.ts";
import {
  BUMPERS_BLOCK_USER_RESPONSE,
  BUMPERS_SKIPPED_TOOL_RESULT,
} from "../../src/agent/dispatch/tool_dispatch.ts";
import { createMessageStore } from "../../src/core/conversation/conversation_store.ts";
import type {
  ConversationRecord,
  MessageStore,
} from "../../src/core/conversation/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { chatHistoryEntries } from "../../src/gateway/chat_history.ts";
import { buildBrowserToolDefinitions } from "../../src/tools/browser/executor/tools_defs.ts";
import type { OrchestratorEvent } from "../../src/agent/orchestrator/orchestrator.ts";
import { createLineageStore } from "../../src/core/session/lineage_store.ts";
import type { LineageStore } from "../../src/core/session/lineage_types.ts";

// ─── Harness ────────────────────────────────────────────────────────────────

interface ScriptedCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

type Script = readonly (readonly ScriptedCall[] | string)[];

const TOOLS: readonly ToolDefinition[] = [
  {
    name: "gmail_read",
    description: "Read Gmail",
    parameters: { id: { type: "string", description: "Email ID" } },
  },
  {
    name: "echo",
    description: "Echo text",
    parameters: { text: { type: "string", description: "Text" } },
  },
];

/** A provider that replays a script and records every request it receives. */
function scriptedProvider(
  script: Script,
  requests: LlmMessage[][],
  options: { readonly omitIds: boolean },
): LlmProvider {
  return {
    name: "mock",
    supportsStreaming: false,
    complete(messages) {
      const step = script[requests.length] ?? "No more responses";
      requests.push(structuredClone(messages) as LlmMessage[]);
      return Promise.resolve({
        content: typeof step === "string" ? step : "",
        toolCalls: typeof step === "string" ? [] : step.map((call) => ({
          ...(!options.omitIds && { id: call.id }),
          type: "function",
          function: { name: call.name, arguments: JSON.stringify(call.args) },
        })),
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    },
  };
}

interface Turn {
  readonly orchestrator: ReturnType<typeof createOrchestrator>;
  readonly requests: LlmMessage[][];
  readonly responses: string[];
  readonly events: OrchestratorEvent[];
  readonly executed: string[];
}

/** Optional runtime settings for {@link createTurn}. */
interface TurnOptions {
  readonly maxIterations?: number;
  readonly isOwnerSession?: () => boolean;
  readonly lineageStore?: LineageStore;
  /** Emit native tool calls without IDs (legacy result format). */
  readonly omitIds?: boolean;
}

/** Create an orchestrator with bumpers on, as a named-conversation runtime. */
function createTurn(
  store: MessageStore,
  script: Script,
  options: TurnOptions = {},
): Turn {
  const { omitIds = false, ...extra } = options;
  const requests: LlmMessage[][] = [];
  const responses: string[] = [];
  const events: OrchestratorEvent[] = [];
  const executed: string[] = [];
  const registry = createProviderRegistry();
  registry.register(scriptedProvider(script, requests, { omitIds }));
  registry.setDefault("mock");
  const engine = createPolicyEngine();
  for (const rule of createDefaultRules()) engine.addRule(rule);
  const orchestrator = createOrchestrator({
    hookRunner: createHookRunner(engine),
    providerRegistry: registry,
    tools: TOOLS,
    messageStore: store,
    toolExecutor: (name, args) => {
      executed.push(name);
      return Promise.resolve(`Executed ${name}: ${JSON.stringify(args)}`);
    },
    toolClassifications: new Map([["gmail_", "CONFIDENTIAL"]]),
    checkBumpersBlock: (level) =>
      level === "PUBLIC" ? null : BUMPER_BLOCK_MESSAGE,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "response") responses.push(event.text);
    },
    ...extra,
  });
  return { orchestrator, requests, responses, events, executed };
}

const session = createSession({
  userId: "owner" as UserId,
  channelId: "tidepool" as ChannelId,
});

async function runTurn(turn: Turn, message: string) {
  return await turn.orchestrator.executeAgentTurn({
    session,
    message,
    targetClassification: "PUBLIC",
  });
}

/** Compact view of the stored transcript: role, content, tool ids. */
function describeRecords(records: readonly ConversationRecord[]) {
  return [...records].sort((a, b) => a.sequence - b.sequence).map((r) => ({
    role: r.role,
    ...(r.role === "tool_call" && { tool: r.tool_name, id: r.tool_call_id }),
    ...(r.tool_calls && {
      calls: r.tool_calls.map((call) => (call as { id: string }).id),
    }),
    ...(r.role !== "tool_call" && !r.tool_calls && { content: r.content }),
  }));
}

/** Every tool_call_id requested by an assistant message has a tool result. */
function assertToolCallsPaired(messages: readonly LlmMessage[]): void {
  messages.forEach((message, index) => {
    const calls = (message as { tool_calls?: { id: string }[] }).tool_calls;
    if (message.role !== "assistant" || !calls?.length) return;
    const answered = new Set<string>();
    for (const next of messages.slice(index + 1)) {
      if (next.role !== "tool") break;
      answered.add((next as { tool_call_id?: string }).tool_call_id ?? "");
    }
    for (const call of calls) {
      assert(answered.has(call.id), `tool_call ${call.id} has no tool result`);
    }
  });
}

function toolResult(messages: readonly LlmMessage[], id: string) {
  return messages.find((m) =>
    m.role === "tool" && (m as { tool_call_id?: string }).tool_call_id === id
  )?.content;
}

/** Turn 1: echo, then a batch of echo + blocked gmail_read + unrun echo. */
const BLOCKED_SCRIPT: Script = [
  [{ id: "c1", name: "echo", args: { text: "first" } }],
  [
    { id: "c2", name: "echo", args: { text: "second" } },
    { id: "c3", name: "gmail_read", args: { id: "msg-1" } },
    { id: "c4", name: "echo", args: { text: "never runs" } },
  ],
  "The model must not be called after the bumpers block.",
];

const BLOCKED_TRANSCRIPT = [
  { role: "user", content: "Check my mail" },
  { role: "assistant", calls: ["c1"] },
  { role: "tool_call", tool: "echo", id: "c1" },
  { role: "assistant", calls: ["c2", "c3", "c4"] },
  { role: "tool_call", tool: "echo", id: "c2" },
  { role: "assistant", content: BUMPERS_BLOCK_USER_RESPONSE },
];

// ─── Tests ──────────────────────────────────────────────────────────────────

Deno.test("Bumpers-blocked turn: message store holds the turn's tool calls, results and bumpers message", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, BLOCKED_SCRIPT);
  const result = await runTurn(turn, "Check my mail");

  assert(result.ok);
  assertEquals(result.value.response, BUMPERS_BLOCK_USER_RESPONSE);
  assertEquals(turn.requests.length, 2, "model is not called after the block");
  assertEquals(turn.responses, [BUMPERS_BLOCK_USER_RESPONSE]);
  const records = await store.loadActive(session.id);
  assertEquals(describeRecords(records), BLOCKED_TRANSCRIPT);
  const echoed = records.find((r) => r.tool_call_id === "c1");
  assertEquals(echoed?.content, 'Executed echo: {"text":"first"}');

  // What Tidepool serves when it reloads the chat after the turn.
  const visible = chatHistoryEntries(records);
  assertEquals(visible.map((e) => [e.role, e.text]), [
    ["user", "Check my mail"],
    ["assistant", BUMPERS_BLOCK_USER_RESPONSE],
  ]);
});

Deno.test("Bumpers-blocked turn: next turn on the same runtime sees the batch with valid tool_call pairing", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, [...BLOCKED_SCRIPT.slice(0, 2), "Okay."]);
  await runTurn(turn, "Check my mail");
  const followUp = await runTurn(turn, "What happened?");

  assert(followUp.ok);
  assertEquals(followUp.value.response, "Okay.");
  const sent = turn.requests[2];
  assertToolCallsPaired(sent);
  assertEquals(toolResult(sent, "c1"), 'Executed echo: {"text":"first"}');
  assertEquals(toolResult(sent, "c2"), 'Executed echo: {"text":"second"}');
  assertEquals(toolResult(sent, "c3"), BUMPER_BLOCK_MESSAGE);
  assertEquals(toolResult(sent, "c4"), BUMPERS_SKIPPED_TOOL_RESULT);
  const blockedIndex = sent.findIndex((m) =>
    (m as { tool_call_id?: string }).tool_call_id === "c4"
  );
  assertEquals(sent[blockedIndex + 1], {
    role: "assistant",
    content: BUMPERS_BLOCK_USER_RESPONSE,
  });
});

Deno.test("Bumpers-blocked turn: next turn restored from the message store includes the bumpers message", async () => {
  const store = createMessageStore(createMemoryStorage());
  await runTurn(createTurn(store, BLOCKED_SCRIPT), "Check my mail");
  // Named conversations build a fresh runtime per turn, restoring from the store.
  const next = createTurn(store, ["Okay."]);
  const followUp = await runTurn(next, "What happened?");

  assert(followUp.ok);
  const sent = next.requests[0];
  assertToolCallsPaired(sent);
  assertEquals(
    sent.filter((m) => m.role !== "system").map((m) => [m.role, m.content]),
    [
      ["user", "Check my mail"],
      ["assistant", BUMPERS_BLOCK_USER_RESPONSE],
      ["user", "What happened?"],
    ],
  );
});

Deno.test("Normal turn: persisted transcript and response are unchanged", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, [
    [{ id: "n1", name: "echo", args: { text: "hi" } }],
    "Done echoing.",
  ]);
  const result = await runTurn(turn, "Echo hi");

  assert(result.ok);
  assertEquals(result.value.response, "Done echoing.");
  assertEquals(turn.responses, ["Done echoing."]);
  assertEquals(describeRecords(await store.loadActive(session.id)), [
    { role: "user", content: "Echo hi" },
    { role: "assistant", calls: ["n1"] },
    { role: "tool_call", tool: "echo", id: "n1" },
    { role: "assistant", content: "Done echoing." },
  ]);
});

Deno.test("Iteration-limit turn: the forced final answer is persisted", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, [
    [{ id: "f1", name: "echo", args: { text: "hi" } }],
    "Here is what I found.",
  ], { maxIterations: 1 });
  const result = await runTurn(turn, "Echo hi");

  assert(result.ok);
  assertEquals(result.value.response, "Here is what I found.");
  assertEquals(turn.responses, ["Here is what I found."]);
  assertEquals(describeRecords(await store.loadActive(session.id)), [
    { role: "user", content: "Echo hi" },
    { role: "assistant", calls: ["f1"] },
    { role: "tool_call", tool: "echo", id: "f1" },
    { role: "assistant", content: "Here is what I found." },
  ]);
});

Deno.test("Browser decision turn: a bumpers block ends the turn with the persisted bumpers message", async () => {
  const store = createMessageStore(createMemoryStorage());
  const registry = createProviderRegistry();
  let chatCalls = 0;
  registry.register({
    name: "chat",
    supportsStreaming: false,
    complete() {
      chatCalls++;
      return Promise.resolve({
        content: "ordinary chat",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  });
  registry.setDefault("chat");
  registry.setSystemOne!({
    name: "decisions",
    model: "test",
    ask: () => Promise.reject(new Error("No decision is reached")),
  });
  let executed = 0;
  const agent = createOrchestrator({
    providerRegistry: registry,
    hookRunner: createHookRunner(createPolicyEngine()),
    messageStore: store,
    isOwnerSession: () => true,
    getSessionTaint: () => "PUBLIC",
    captureBrowserSession: () => ({ current: () => true, scope: {} }),
    tools: buildBrowserToolDefinitions(),
    toolClassifications: new Map([["browser_", "CONFIDENTIAL"]]),
    checkBumpersBlock: (level) =>
      level === "PUBLIC" ? null : BUMPER_BLOCK_MESSAGE,
    toolExecutor: () => {
      executed++;
      return Promise.resolve("unreachable");
    },
  });
  const result = await agent.executeAgentTurn({
    session,
    message: "Use the browser to save my settings.",
    targetClassification: "PUBLIC",
  });

  assert(result.ok, JSON.stringify(result));
  assertEquals(result.value.response, BUMPERS_BLOCK_USER_RESPONSE);
  assertEquals(executed, 0);
  assertEquals(chatCalls, 0);
  const records = await store.loadActive(session.id);
  assertEquals(
    describeRecords(records).at(-1),
    { role: "assistant", content: BUMPERS_BLOCK_USER_RESPONSE },
  );
});

Deno.test("Bumpers-blocked turn: a block on the first call skips the rest of the batch with valid pairing", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, [
    [
      { id: "a1", name: "gmail_read", args: { id: "msg-1" } },
      { id: "a2", name: "echo", args: { text: "never runs" } },
      { id: "a3", name: "echo", args: { text: "never runs either" } },
    ],
    "Okay.",
  ]);
  const result = await runTurn(turn, "Check my mail");
  await runTurn(turn, "What happened?");

  assert(result.ok);
  assertEquals(result.value.response, BUMPERS_BLOCK_USER_RESPONSE);
  assertEquals(turn.executed, []);
  const records = await store.loadActive(session.id);
  assertEquals(describeRecords(records).slice(0, 3), [
    { role: "user", content: "Check my mail" },
    { role: "assistant", calls: ["a1", "a2", "a3"] },
    { role: "assistant", content: BUMPERS_BLOCK_USER_RESPONSE },
  ]);
  const sent = turn.requests[1];
  assertToolCallsPaired(sent);
  assertEquals(toolResult(sent, "a1"), BUMPER_BLOCK_MESSAGE);
  assertEquals(toolResult(sent, "a2"), BUMPERS_SKIPPED_TOOL_RESULT);
  assertEquals(toolResult(sent, "a3"), BUMPERS_SKIPPED_TOOL_RESULT);
});

Deno.test("Bumpers-blocked turn: calls without IDs keep the legacy bundled result format", async () => {
  const store = createMessageStore(createMemoryStorage());
  const turn = createTurn(store, [
    BLOCKED_SCRIPT[1],
    "Okay.",
  ], { omitIds: true });
  const result = await runTurn(turn, "Check my mail");
  await runTurn(turn, "What happened?");

  assert(result.ok);
  assertEquals(result.value.response, BUMPERS_BLOCK_USER_RESPONSE);
  assertEquals(turn.executed, ["echo"]);
  const sent = turn.requests[1].filter((m) => m.role !== "system");
  assertEquals(sent.map((m) => m.role), [
    "user",
    "assistant",
    "user",
    "assistant",
    "user",
  ]);
  assert(!sent.some((m) => (m as { tool_calls?: unknown[] }).tool_calls));
  assertEquals(
    sent[2].content,
    [
      '[TOOL_RESULT name="echo"]\nExecuted echo: {"text":"second"}\n[/TOOL_RESULT]',
      `[TOOL_RESULT name="gmail_read"]\n${BUMPER_BLOCK_MESSAGE}\n[/TOOL_RESULT]`,
      `[TOOL_RESULT name="echo"]\n${BUMPERS_SKIPPED_TOOL_RESULT}\n[/TOOL_RESULT]`,
    ].join("\n\n"),
  );
  assertEquals(sent[3].content, BUMPERS_BLOCK_USER_RESPONSE);
});

Deno.test("Bumpers-blocked turn: one saved-message event and one response lineage record", async () => {
  const store = createMessageStore(createMemoryStorage());
  const lineageStore = createLineageStore(createMemoryStorage());
  const turn = createTurn(store, BLOCKED_SCRIPT, {
    isOwnerSession: () => true,
    lineageStore,
  });
  const result = await runTurn(turn, "Check my mail");

  assert(result.ok);
  const saved = turn.events.filter((e) =>
    e.type === "chat_message_saved" && e.role === "assistant"
  );
  const final = (await store.loadActive(session.id)).findLast((r) =>
    r.role === "assistant"
  );
  assertEquals(final?.content, BUMPERS_BLOCK_USER_RESPONSE);
  assertEquals(saved.length, 1);
  assertEquals(
    saved[0].type === "chat_message_saved" && saved[0].messageId,
    final?.message_id,
  );
  assertEquals(turn.responses, [BUMPERS_BLOCK_USER_RESPONSE]);
  const responses = (await lineageStore.getBySession(session.id)).filter((r) =>
    r.origin.source_type === "agent_response"
  );
  assertEquals(responses.map((r) => r.content), [BUMPERS_BLOCK_USER_RESPONSE]);
});

Deno.test("Nudge-exhausted turn: the persisted forced answer is not replaced by the fallback", async () => {
  const store = createMessageStore(createMemoryStorage());
  const junk = '{"status":"pending"}';
  const forced = '{"status":"done"}';
  const turn = createTurn(store, [
    [{ id: "j1", name: "echo", args: { text: "hi" } }],
    ...Array.from({ length: 6 }, () => junk),
    forced,
  ]);
  const result = await runTurn(turn, "Echo hi");

  assert(result.ok);
  assertEquals(turn.requests.length, 8, "five nudges, then the forced call");
  assertEquals(result.value.response, forced);
  const final = (await store.loadActive(session.id)).findLast((r) =>
    r.role === "assistant"
  );
  assertEquals(final?.content, forced);
});
