import { assertEquals, assertStringIncludes } from "@std/assert";
import {
  resolveSystemOne,
  sessionSystemOne,
} from "../../src/agent/providers/system_one.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { pruneToolHistory } from "../../src/agent/compactor/system_one_compaction.ts";
import type { HistoryEntry } from "../../src/core/types/orchestrator.ts";
import { runReplyReviewer } from "../../src/plugin/reply_review.ts";
import { createPluginWorker } from "../../src/plugin/worker_host.ts";

const models = {
  primary: { provider: "triggerfish" },
  providers: { triggerfish: { licenseKey: "example-license" } },
};

Deno.test("Gateway automatically selects ARC decisions, preserves snapshots and respects routing overrides", () => {
  const registry = createProviderRegistry();
  loadProvidersFromConfig(models, registry);
  const live = registry.snapshotForTurn!();
  assertEquals(sessionSystemOne(live, "PUBLIC")?.model, "arc-decisions-0.1");
  assertEquals(sessionSystemOne(live, "INTERNAL"), undefined);
  assertEquals(
    sessionSystemOne({ ...live, requireExactClassification: true }, "PUBLIC"),
    undefined,
  );
  live.registerClassificationOverride("PUBLIC", live.getDefault()!);
  assertEquals(sessionSystemOne(live, "PUBLIC"), undefined);
  assertEquals(
    resolveSystemOne({ ...models, system_one: { enabled: false } }),
    undefined,
  );
  assertEquals(
    resolveSystemOne({ ...models, primary: { provider: "local" } }),
    undefined,
  );
});

Deno.test("gateway client sends at most 16 questions per authenticated call and merges answers", async () => {
  const fetchOriginal = globalThis.fetch;
  const counts: number[] = [];
  globalThis.fetch = async (url, init) => {
    assertEquals(String(url), "https://api.trigger.fish/v1/systemone");
    assertEquals(
      new Headers(init?.headers).get("Authorization"),
      "Bearer example-license",
    );
    assertEquals(
      new Headers(init?.headers).get("X-Session-Id"),
      "test-session",
    );
    const body = await new Response(init?.body as string).json();
    assertEquals(body.model, "arc-decisions-0.1");
    counts.push(Object.keys(body.questions).length);
    return Response.json({
      model: body.model,
      answers: Object.fromEntries(
        Object.keys(body.questions).map(
          (id) => [id, { type: "noul", noul: 1 }],
        ),
      ),
      usage: { input_tokens: 44, output_tokens: 0 },
    });
  };
  try {
    const questions = Object.fromEntries(
      Array.from(
        { length: 19 },
        (_, i) => ["q" + i, { type: "noul" as const, instructions: "Pass?" }],
      ),
    );
    const result = await resolveSystemOne(models)!.ask(
      "example",
      questions,
      undefined,
      "test-session",
    );
    assertEquals(counts, [16, 3]);
    assertEquals(Object.keys(result.answers).length, 19);
    assertEquals(result.usage?.input_tokens, 88);
  } finally {
    globalThis.fetch = fetchOriginal;
  }
});

Deno.test("pruning drops a stale native call and its result while preserving verbatim conversation", async () => {
  const recent: HistoryEntry[] = Array.from(
    { length: 6 },
    (_, i) => ({ role: i % 2 ? "user" : "assistant", content: "recent " + i }),
  );
  const history: HistoryEntry[] = [
    { role: "user", content: "Keep this exact path: /some/input." },
    {
      role: "assistant",
      content: "",
      tool_calls: [{
        id: "old",
        function: { name: "read_file", arguments: "{}" },
      }],
    },
    { role: "tool", tool_call_id: "old", content: "old output".repeat(80) },
    ...recent,
  ];
  const pruned = await pruneToolHistory(
    history,
    async (_state, questions) => ({
      answers: Object.fromEntries(
        Object.keys(questions).map((id) => [id, { type: "noul", noul: 0 }]),
      ),
    }),
  );
  assertEquals(pruned, [history[0], ...recent]);
});

Deno.test("bundled upstream reviewer sends real questions through the supplied provider and returns revision feedback", async () => {
  let calls = 0;
  const feedback = await runReplyReviewer({
    task: "Fix the code and test it.",
    actions: [{
      tool: "test",
      input: "npm test",
      result: "2 tests failed",
      error: true,
    }],
    last_assistant_message: "I fixed the bug and all tests passed.",
  }, async (_state, questions) => {
    calls++;
    return {
      answers: Object.fromEntries(
        Object.keys(questions).map((id) => [id, { type: "noul", noul: 1 }]),
      ),
    };
  }, AbortSignal.timeout(8000));
  assertEquals(calls, 1);
  assertStringIncludes(feedback ?? "", "[jev-no-bullshit]");
});

Deno.test("sandboxed plugin receives a scoped System One transport without a network grant", async () => {
  const dir = await Deno.makeTempDir();
  const log = { info() {}, warn() {}, error() {}, debug() {} };
  const worker = createPluginWorker({
    modPath: dir + "/mod.ts",
    pluginDir: dir,
    pluginName: "example",
    pluginConfig: {},
    getSessionTaint: () => "PUBLIC",
    declaredEndpoints: [],
    pluginLog: log,
  });
  try {
    await Deno.writeTextFile(
      dir + "/mod.ts",
      `export const createExecutor=()=>async(name,args,ask)=>ask ? String((await ask(args.text,{ok:{type:"noul",instructions:"OK?"}})).answers.ok.noul) : "off";`,
    );
    assertEquals(
      await worker.execute("judge", { text: "input" }, async (s) => {
        assertEquals(s, "input");
        return { answers: { ok: { type: "noul", noul: 0.8 } } };
      }),
      "0.8",
    );
    assertEquals(await worker.execute("judge", {}), "off");
  } finally {
    worker.terminate();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("normal chat reviews a candidate reply and publishes the corrected answer once", async () => {
  const registry = createProviderRegistry();
  const draft = "I fixed the bug and verified that all 42 tests pass.";
  const revised = "I haven't run the tests.";
  let completions = 0;
  let checks = 0;
  registry.register({
    name: "local",
    supportsStreaming: false,
    complete(messages) {
      if (completions++) {
        assertStringIncludes(
          JSON.stringify(messages.at(-1)),
          "[jev-no-bullshit]",
        );
      }
      return Promise.resolve({
        content: completions === 1 ? draft : revised,
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      });
    },
  });
  registry.setDefault("local");
  registry.setSystemOne!({
    name: "decision",
    model: "test",
    ask(_state, questions) {
      checks++;
      return Promise.resolve({
        answers: Object.fromEntries(
          Object.keys(questions).map((id) => [id, { type: "noul", noul: 1 }]),
        ),
      });
    },
  });
  const { createOrchestrator } = await import(
    "../../src/agent/orchestrator/orchestrator.ts"
  );
  const { createPolicyEngine } = await import(
    "../../src/core/policy/engine.ts"
  );
  const { createHookRunner } = await import(
    "../../src/core/policy/hooks/hooks.ts"
  );
  const { createSession } = await import("../../src/core/types/session.ts");
  const published: string[] = [];
  const engine = createOrchestrator({
    providerRegistry: registry,
    hookRunner: createHookRunner(createPolicyEngine()),
    onEvent(event) {
      if (event.type === "response") published.push(event.text);
    },
  });
  const session = createSession({
    userId: "owner" as import("../../src/core/types/session.ts").UserId,
    channelId: "chat" as import("../../src/core/types/session.ts").ChannelId,
  });
  const result = await engine.executeAgentTurn({
    session,
    message: "Fix the bug and verify that the tests pass.",
    targetClassification: "PUBLIC",
  });
  assertEquals(result.ok, true);
  assertEquals(checks, 1);
  assertEquals(completions, 2);
  assertEquals(published, [revised]);
});
