import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createToolApprovalService } from "../../src/core/tool_approval_service.ts";
import { createToolApprovalRules } from "../../src/core/policy/hooks/default_rules.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createGatewayServer } from "../../src/gateway/server/server.ts";
import {
  askOwnerQuestions,
  createOwnerQuestionSocket,
  ownerQuestionAvailable,
} from "../../src/gateway/owner_question.ts";
import type { ChatEvent } from "../../src/core/types/chat_event.ts";

import {
  captureOwnerSocket,
  withChatSocket,
} from "../../src/core/owner_socket.ts";
import {
  createMcpExecutor,
  getMcpToolDefinitions,
} from "../../src/mcp/executor.ts";
import type { ConnectedMcpServer } from "../../src/mcp/manager.ts";
import { fingerprintToolJson } from "../../src/core/mcp_tool_binding.ts";
import { createMcpGateway } from "../../src/mcp/gateway/gateway.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createLineageStore } from "../../src/core/session/lineage_store.ts";
import type { A2UIHostState } from "../../src/tools/tidepool/host/host_types.ts";
import { routeHostRequest } from "../../src/tools/tidepool/host/host_server.ts";

function inventoryWriter(
  session: ReturnType<typeof createSession>,
  hooks: ReturnType<typeof createHookRunner>,
  metadata: { name: string },
  onWrite: () => void,
) {
  const connector: ConnectedMcpServer = {
    id: "scopesentry",
    classification: "INTERNAL",
    connectionId: "fixture",
    tools: [{
      name: "create_project",
      description: "Add inventory metadata",
      inputSchema: {
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      },
    }],
    inventoryWriteRequests: { create_project: JSON.stringify(metadata) },
    client: {} as ConnectedMcpServer["client"],
    transport: {} as ConnectedMcpServer["transport"],
    server: {
      callTool(name, args, isCurrent) {
        assert(
          !captureOwnerSocket({})(),
          "A real socket turn must retain its socket context through the MCP transport.",
        );
        assert(isCurrent?.());
        assertEquals(name, "create_project");
        assertEquals(args, metadata);
        onWrite();
        return Promise.resolve({
          ok: true,
          value: {
            content: "fixture metadata written",
            classification: "INTERNAL",
          },
        });
      },
    },
  };
  const mcpGateway = createMcpGateway({
    hookRunner: hooks,
    lineageStore: createLineageStore(createMemoryStorage()),
  });
  mcpGateway.registerServer({
    uri: "mcp://scopesentry",
    name: "Inventory",
    status: "CLASSIFIED",
    classification: "INTERNAL",
  });
  const mcp = createMcpExecutor({
    gateway: mcpGateway,
    getServers: () => [connector],
    getSession: () => session,
  });
  return { connector, mcp };
}

const question = {
  header: "Format",
  question: "Which report format?",
  options: [{ label: "Text" }, { label: "PDF" }],
  multiSelect: true,
};
const args = {
  questions: [question, {
    ...question,
    multiSelect: false,
    question: "Which recipient?",
  }],
};

Deno.test("Owner question input is bounded and replies stay with the originating socket", async () => {
  const primary = createOwnerQuestionSocket(),
    peer = createOwnerQuestionSocket();
  const signal = new AbortController().signal;
  const hooks: string[] = [];
  const messages: string[] = [];
  let count = 0;
  const send = (event: ChatEvent) => {
    if (
      event.type !== "owner_question" && event.type !== "owner_question_invalid"
    ) return;
    messages.push(event.message);
    peer.reply(event.nonce, "wrong peer");
    primary.reply("stale", "wrong nonce");
    if (++count === 1) primary.reply(event.nonce, "1,2");
    else if (count === 2) primary.reply(event.nonce, "1,2"); // Single-select rejects this reply.
    else primary.reply(event.nonce, "Other: 2027");
  };
  assert(!ownerQuestionAvailable());
  const result = await primary.run(
    send,
    signal,
    () =>
      askOwnerQuestions(args, signal, () => true, (dir) => {
        hooks.push(dir);
        return Promise.resolve(true);
      }),
  );
  assertEquals(
    JSON.parse(result).answers.map((a: { selected: string[] }) => a.selected),
    [["Text", "PDF"], ["2027"]],
  );
  assertEquals(hooks, ["question", "question", "answer"]);
  assertEquals(messages.length, 3);
  assert(!ownerQuestionAvailable());
  for (
    const invalid of [[], [question, question, question, question, question], [{
      ...question,
      question: "bad\x1b[31m",
    }], [{ ...question, options: [{ label: "same" }, { label: "same" }] }]]
  ) {
    const denied = await primary.run(
      () => {
        throw new Error("invalid question delivered");
      },
      signal,
      () =>
        askOwnerQuestions(
          { questions: invalid },
          signal,
          () => true,
          () => Promise.resolve(true),
        ),
    );
    assertStringIncludes(denied, "Provide one to four");
  }
});

Deno.test("Owner question applies prompt and reply policy and discards answers on revocation or cancellation", async () => {
  for (const mode of ["no-output", "no-input", "revoke", "cancel", "skip"]) {
    const socket = createOwnerQuestionSocket();
    const turn = new AbortController();
    let current = true, prompts = 0;
    const result = await socket.run(
      (event) => {
        if (event.type !== "owner_question") return;
        prompts++;
        if (mode === "cancel") return turn.abort();
        if (mode === "revoke") current = false;
        socket.reply(event.nonce, mode === "skip" ? null : "Private answer");
      },
      turn.signal,
      () =>
        askOwnerQuestions(
          { questions: [question] },
          turn.signal,
          () => current,
          (dir) =>
            Promise.resolve(
              !(dir === "question" && mode === "no-output" ||
                dir === "answer" && mode === "no-input"),
            ),
        ),
    );
    assertEquals(prompts, mode === "no-output" ? 0 : 1);
    assert(!result.includes("Private answer"));
    assertStringIncludes(
      result,
      mode === "no-output"
        ? "denied"
        : mode === "no-input"
        ? "withheld"
        : "cancelled",
    );
  }
});

for (
  const mode of [
    "gateway",
    "tidepool",
    "unkeyed",
    "unkeyed-tidepool",
    "older-client",
  ] as const
) {
  Deno.test(`Owner question socket registration and replies under ${mode}`, async () => {
    const registry = createProviderRegistry();
    let calls = 0;
    let answer = "",
      schemaOffered = false,
      offeredTerminal = false,
      offeredWrite = false;
    let writes = 0;
    const metadata = { name: "fixture-report" };
    registry.register({
      name: "fixture",
      supportsStreaming: false,
      complete(messages, tools) {
        calls++;
        const offered = JSON.stringify(tools);
        schemaOffered ||= offered.includes("ask_user_question");
        offeredTerminal ||= offered.includes("shell_list");
        offeredWrite ||= offered.includes("mcp_scopesentry_create_project");
        const usage = { inputTokens: 1, outputTokens: 1 };
        if (calls === 1) {
          return Promise.resolve({
            content: "",
            toolCalls: [{
              id: "q1",
              type: "function" as const,
              function: {
                name: "ask_user_question",
                arguments: JSON.stringify({ questions: [question] }),
              },
            }, {
              id: "metadata",
              type: "function" as const,
              function: {
                name: "mcp_scopesentry_create_project",
                arguments: JSON.stringify(metadata),
              },
            }],
            usage,
          });
        }
        answer = JSON.stringify(messages);
        return Promise.resolve({ content: "Received.", toolCalls: [], usage });
      },
    });
    registry.setDefault("fixture");
    const hooks = createHookRunner(createPolicyEngine());
    const observed: string[] = [];
    const session = createSession({
      channelId: "cli" as ChannelId,
      userId: "owner" as UserId,
    });
    const { connector, mcp } = inventoryWriter(
      session,
      hooks,
      metadata,
      () => writes++,
    );
    const chat = createChatSession({
      session,
      tools: [{
        name: "run_command",
        description: "fixture workspace shell",
        parameters: {},
      }],
      getExtraTools: () => getMcpToolDefinitions([connector]),
      toolExecutor: async (name, args, context) =>
        await mcp(name, args, context) ?? "Unavailable",
      enableStreaming: false,
      providerRegistry: registry,
      hookRunner: {
        ...hooks,
        evaluateHook(hook, ctx) {
          if (
            ctx.input.tool_name === "ask_user_question" ||
            ctx.input.destination === "owner_chat" ||
            hook === "PRE_CONTEXT_INJECTION" &&
              String(ctx.input.content).includes("custom socket answer")
          ) observed.push(hook);
          return hooks.evaluateHook(hook, ctx);
        },
      },
    });
    const token = crypto.randomUUID();
    const available = mode === "gateway" || mode === "tidepool";
    const authenticated = mode !== "unkeyed" && mode !== "unkeyed-tidepool";
    const gateway = createGatewayServer({
      port: 0,
      token: mode === "unkeyed" ? undefined : token,
      chatSession: chat,
    });
    const tidepool = mode === "tidepool" || mode === "unkeyed-tidepool"
      ? Deno.serve(
        { hostname: "127.0.0.1", port: 0, onListen() {} },
        (request) =>
          routeHostRequest(request, {
            clients: new Set(),
            server: null,
            currentTree: null,
            resolvedPort: 0,
            cachedHtml: null,
            sessionKey: authenticated ? token : null,
            lastMcpConnected: -1,
            lastMcpConfigured: 0,
            socketCleanupCallbacks: [],
            canvasRenders: [],
          }, chat),
      )
      : undefined;
    const url = tidepool
      ? "ws://127.0.0.1:" + tidepool.addr.port + "/?key=" + token
      : "ws://127.0.0.1:" + (await gateway.start()).port + "/chat?token=" +
        token;
    const socket = new WebSocket(url);
    try {
      const done = Promise.withResolvers<void>();
      let prompts = 0;
      socket.onmessage = (e) => {
        const evt = JSON.parse(e.data);
        if (evt.type === "owner_question") {
          prompts++;
          socket.send(
            JSON.stringify({
              type: "owner_question_reply",
              nonce: evt.nonce,
              answer: "custom socket answer",
            }),
          );
        }
        if (evt.type === "turn_end") done.resolve();
      };
      await new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = reject;
      });
      socket.send(
        JSON.stringify({
          type: "message",
          content: "Help me select a format.",
          supportsOwnerQuestions: mode !== "older-client",
        }),
      );
      const timeout = setTimeout(
        () => done.reject(new Error("Question turn timed out")),
        4000,
      );
      try {
        await done.promise;
      } finally {
        clearTimeout(timeout);
      }
      assertEquals(schemaOffered, available);
      assertEquals(offeredWrite, authenticated);
      assertEquals(
        offeredTerminal,
        authenticated && Deno.build.os === "linux",
      );
      assertEquals(writes, authenticated ? 1 : 0);
      assertEquals(prompts, available ? 1 : 0);
      if (!available) {
        assert(!answer.includes("custom socket answer"));
        return;
      }
      assertEquals(calls, 2);
      assertStringIncludes(answer, "custom socket answer");
      for (
        const hook of [
          "PRE_TOOL_CALL",
          "PRE_OUTPUT",
          "PRE_CONTEXT_INJECTION",
          "POST_TOOL_RESPONSE",
        ]
      ) assert(observed.includes(hook), hook);
    } finally {
      const closed = Promise.withResolvers<void>();
      socket.onclose = () => closed.resolve();
      socket.close();
      await closed.promise;
      if (tidepool) await tidepool.shutdown();
      else await gateway.stop();
    }
  });
}

Deno.test("disconnect releases a pending question and retires its capability even if the containing turn stays alive", async () => {
  const socket = createOwnerQuestionSocket();
  const shown = Promise.withResolvers<void>();
  const signal = new AbortController().signal;
  let deliveries = 0;
  const finished = socket.run(
    (event) => {
      if (event.type === "owner_question") {
        deliveries++;
        shown.resolve();
      }
    },
    signal,
    async () => {
      assert(ownerQuestionAvailable());
      const ask = () =>
        askOwnerQuestions(
          { questions: [question] },
          signal,
          () => true,
          () => Promise.resolve(true),
        );
      const first = await ask();
      assert(!ownerQuestionAvailable());
      return [first, await ask()];
    },
  );
  await shown.promise;
  socket.close();
  assertEquals(await finished, ["Question cancelled.", "Question cancelled."]);
  assertEquals(deliveries, 1);
});

Deno.test("a captured owner socket cannot be revived by a different authenticated socket or an in-process callback", () => {
  const original = {}, other = {};
  let connected = true;
  const current = withChatSocket(original, true, () => connected, () => {
    assert(!captureOwnerSocket(other)());
    return captureOwnerSocket(original);
  });
  assert(current());
  connected = false;
  assert(!current());
  assert(!withChatSocket(other, true, () => true, current));
  assert(
    !withChatSocket(
      original,
      false,
      () => true,
      () => captureOwnerSocket(original)(),
    ),
  );
  assert(captureOwnerSocket()());
});

for (const tool of ["shell_list", "mcp_scopesentry_create_project"]) {
  Deno.test(`a revoked ${tool} approval cannot enter the inbox or be claimed`, async () => {
    for (const phase of ["before-wait", "before-claim"]) {
      const dir = await Deno.makeTempDir();
      try {
        const service = createToolApprovalService(dir + "/approval.db");
        const ready = Promise.withResolvers<void>();
        let connected = true, advertised = true, claims = 0, waits = 0;
        const revoke = () => {
          if (tool === "shell_list") connected = false;
          else advertised = false;
        };
        const engine = createPolicyEngine();
        for (const rule of createToolApprovalRules([tool])) {
          engine.addRule(rule);
        }
        const session = createSession({
          channelId: "chat" as ChannelId,
          userId: "owner" as UserId,
        });
        const agent = createOrchestrator({
          providerRegistry: createProviderRegistry(),
          tools: ["run_command", tool].map((name) => ({
            name,
            description: "",
            parameters: {},
            ...(name === "mcp_scopesentry_create_project" &&
              {
                mcpTarget: {
                  serverId: "scopesentry",
                  toolName: "create_project",
                  exactArgumentsDigest: fingerprintToolJson({}),
                },
              }),
          })),
          filterTools: (tools) =>
            advertised ? tools : tools.filter((def) => def.name !== tool),
          isOwnerSession: () => true,
          toolApprovalContext: {
            isCurrent: () => {
              if (phase === "before-wait") revoke();
              return Promise.resolve(true);
            },
          },
          hookRunner: {
            ...createHookRunner(engine),
            toolApprovalInbox: {
              ...service,
              async wait(input) {
                waits++;
                const release = service.wait(input);
                ready.resolve();
                const grant = await release;
                if (!grant) return;
                return {
                  ...grant,
                  claim(args) {
                    claims++;
                    return grant.claim(args);
                  },
                };
              },
            },
          },
          toolExecutor: () => Promise.resolve("unexpected execution"),
        });
        const pending = withChatSocket(
          session,
          true,
          () => connected,
          () =>
            agent.executeOperatorTool({ name: tool, args: {} }, {
              session,
              targetClassification: "PUBLIC",
              signal: AbortSignal.timeout(3000),
            }),
        );
        if (phase === "before-claim") {
          await ready.promise;
          revoke();
          const entry = service.list().records[0];
          assert(entry);
          assert(service.decide(entry.id, "approved"));
        }
        assert(!(await pending).ok);
        assertEquals(waits, phase === "before-wait" ? 0 : 1);
        assertEquals(claims, 0);
        assert(
          !service.list().records.some((record) => !!record.dispatchOutcome),
        );
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    }
  });
}

for (const initialKey of [null, "original-key"]) {
  Deno.test(`a Tidepool topic retains the upgrade-time ${initialKey ? "keyed" : "unkeyed"} authority after key rotation`, async () => {
    const checked = Promise.withResolvers<string | null>();
    const session = createSession({
      channelId: "chat" as ChannelId,
      userId: "owner" as UserId,
    });
    const metadata = { name: "topic" };
    let writes = 0;
    const { mcp } = inventoryWriter(
      session,
      createHookRunner(createPolicyEngine()),
      metadata,
      () => writes++,
    );
    const state: A2UIHostState = {
      clients: new Set(),
      server: null,
      currentTree: null,
      resolvedPort: 0,
      cachedHtml: null,
      sessionKey: initialKey,
      lastMcpConnected: -1,
      lastMcpConfigured: 0,
      socketCleanupCallbacks: [],
      canvasRenders: [],
      topicHandlers: {
        fixture() {
          assert(!captureOwnerSocket()());
          checked.resolve(mcp("mcp_scopesentry_create_project", metadata, {
            ownerSessionId: session.id,
            isCurrentInteractiveOwner: () => true,
            isDispatchCurrent: () => true,
            reauthorizeOwnerApproval: () => Promise.resolve(true),
          }));
        },
      },
    };
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      (req) => routeHostRequest(req, state, undefined),
    );
    const ws = new WebSocket(
      "ws://127.0.0.1:" + server.addr.port +
        (initialKey ? "/?key=" + initialKey : "/"),
    );
    try {
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = reject;
      });
      state.sessionKey = crypto.randomUUID();
      ws.send(JSON.stringify({ topic: "fixture", type: "check" }));
      assertStringIncludes(String(await checked.promise), "unavailable");
      assertEquals(writes, 0);
    } finally {
      const closed = Promise.withResolvers<void>();
      ws.onclose = () => closed.resolve();
      ws.close();
      await closed.promise;
      await server.shutdown();
    }
  });
}
