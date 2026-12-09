import { assertEquals, assertStringIncludes } from "@std/assert";
import { resolveSystemOne } from "../../src/agent/providers/system_one.ts";
import { authorizedSystemOne } from "../../src/agent/dispatch/system_one.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { enableLiveProviderRoutes } from "../../src/agent/providers/live_routes.ts";
import { join } from "@std/path";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { pruneToolHistory } from "../../src/agent/compactor/system_one_compaction.ts";
import type { HistoryEntry } from "../../src/core/types/orchestrator.ts";
import {
  configuredReplyReviewer,
  runReplyReviewer,
} from "../../src/plugin/reply_review.ts";
import { createPluginWorker } from "../../src/plugin/worker_host.ts";

const models = {
  primary: { provider: "triggerfish" },
  providers: { triggerfish: { licenseKey: "example-license" } },
};

Deno.test("Gateway automatically selects ARC decisions, preserves snapshots and respects routing overrides", () => {
  const registry = createProviderRegistry();
  loadProvidersFromConfig(models, registry);
  const live = registry.snapshotForTurn!();
  assertEquals(live.getSystemOne?.()?.model, "arc-decisions-0.1");
  const chat = { ...live.getDefault()!, name: "local", model: "local-chat" };
  const hookRunner = createHookRunner(createPolicyEngine());
  for (const taint of ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"] as const) {
    const session = createSession({ userId: "owner" as UserId, channelId: "cli" as ChannelId });
    const classifiedSession = { ...session, taint };
    const ask = (registry: typeof live) => authorizedSystemOne(
      { providerRegistry: registry, hookRunner }, classifiedSession,
      new AbortController().signal, () => true,
    );
    assertEquals(typeof ask(live), "function");
    live.registerClassificationOverride(taint, chat);
    assertEquals(live.getForClassification(taint), chat);
    assertEquals(typeof ask({ ...live, requireExactClassification: true }), "function");
  }
  assertEquals(
    resolveSystemOne({
      ...models,
      live_route_allowlists: { PUBLIC: ["local"] },
    })?.name,
    "triggerfish",
  );
  assertEquals(
    resolveSystemOne({ ...models, system_one: { enabled: false } }),
    undefined,
  );
  assertEquals(
    resolveSystemOne({ ...models, primary: { provider: "local" } }),
    undefined,
  );
});

Deno.test("live chat model assignments preserve the configured System One decision route", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const data = join(dir, "data");
    await Deno.mkdir(data, { mode: 0o700 });
    await Deno.writeTextFile(join(data, "model-routes.json"), JSON.stringify({
      RESTRICTED: { provider: "local", model: "local-chat" },
    }), { mode: 0o600 });
    const registry = createProviderRegistry();
    loadProvidersFromConfig(models, registry);
    registry.register({ ...registry.getDefault()!, name: "local", model: "local-chat" });
    let decisions = 0;
    registry.setSystemOne!({
      name: "decisions",
      model: "decision-model",
      ask() {
        decisions++;
        return Promise.resolve({ answers: { match: { type: "noul", noul: 1 } } });
      },
    });
    const live = enableLiveProviderRoutes(registry, dir, { RESTRICTED: ["local"] })
      .snapshotForTurn!();
    assertEquals(live.getForClassification("RESTRICTED")?.model, "local-chat");
    const session = createSession({ userId: "owner" as UserId, channelId: "cli" as ChannelId });
    const ask = authorizedSystemOne({
      providerRegistry: live,
      hookRunner: createHookRunner(createPolicyEngine()),
    }, { ...session, taint: "RESTRICTED" }, new AbortController().signal, () => true);
    if (!ask) throw new Error("Expected the configured decision model");
    await ask("fixture", { match: { type: "noul", instructions: "Match?" } });
    assertEquals(decisions, 1);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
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

Deno.test("honesty review configuration requires explicit opt-in", () => {
  assertEquals(configuredReplyReviewer(), false);
  assertEquals(configuredReplyReviewer({ trust: "trusted" }), false);
  assertEquals(configuredReplyReviewer({ enabled: false }), false);
  assertEquals(configuredReplyReviewer({ enabled: true }), "bundled");
  assertEquals(
    configuredReplyReviewer({ enabled: true, trust: "trusted" }),
    "installed",
  );
});

Deno.test("normal chat reviews replies only when explicitly enabled", async () => {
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
  const config: Parameters<typeof createOrchestrator>[0] = {
    providerRegistry: registry,
    hookRunner: createHookRunner(createPolicyEngine()),
    onEvent(event) {
      if (event.type === "response") published.push(event.text);
    },
  };
  const sessionOptions = {
    userId: "owner" as import("../../src/core/types/session.ts").UserId,
    channelId: "chat" as import("../../src/core/types/session.ts").ChannelId,
  };
  const request = {
    message: "Fix the bug and verify that the tests pass.",
    targetClassification: "PUBLIC" as const,
  };
  const unreviewed = await createOrchestrator(config).executeAgentTurn({
    ...request,
    session: createSession(sessionOptions),
  });
  assertEquals(unreviewed.ok, true);
  assertEquals(checks, 0);
  assertEquals(completions, 1);
  assertEquals(published, [draft]);

  completions = 0;
  published.length = 0;
  const engine = createOrchestrator({
    ...config,
    replyReviewer: "bundled",
  });
  const reviewedSession = createSession(sessionOptions);
  const result = await engine.executeAgentTurn({
    ...request,
    session: reviewedSession,
  });
  assertEquals(result.ok, true);
  assertEquals(checks, 1);
  assertEquals(completions, 2);
  assertEquals(published, [revised]);
  assertEquals(engine.getHistory(reviewedSession.id).some(entry => JSON.stringify(entry).includes("[jev-no-bullshit]") || entry.content === draft), false);
});

Deno.test("browser decisions replace both chat planning and chat wrap-up at INTERNAL", async () => {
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
  const { buildBrowserToolDefinitions } = await import(
    "../../src/tools/browser/executor/tools_defs.ts"
  );
  const registry = createProviderRegistry();
  let chatCalls = 0, decisions = 0, clicks = 0;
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
    ask(_state, qs) {
      decisions++;
      const q = qs.next;
      if (q.type !== "choice") throw new Error("Expected browser choice");
      const choice = clicks && !q.criteria.save
        ? "done"
        : Object.keys(q.criteria).find((k) => q.criteria[k] === "Click Save")!;
      return Promise.resolve({
        answers: {
          next: {
            type: "choice",
            choice,
            confidence: 1,
            probabilities: { [choice]: 1 },
          },
        },
      });
    },
  });
  const policy = createHookRunner(createPolicyEngine());
  const levels: unknown[] = [];
  const agent = createOrchestrator({
    providerRegistry: registry,
    hookRunner: {
      ...policy,
      evaluateHook(hook, context) {
        if (hook === "PRE_OUTPUT" && context.input.operation === "system_one") {
          levels.push([
            context.session.taint,
            context.input.target_classification,
          ]);
        }
        return policy.evaluateHook(hook, context);
      },
    },
    isOwnerSession: () => true,
    getSessionTaint: () => "INTERNAL",
    captureBrowserSession: () => ({ current: () => true, scope: {} }),
    tools: buildBrowserToolDefinitions(),
    async toolExecutor(name, args, context) {
      if (name === "browser_snapshot") {
        return JSON.stringify({
          url: "https://example.com",
          text: "Settings",
          controls: [{ kind: "click", id: "ref1", label: "Save" }],
        });
      }
      assertEquals(name, "browser_click");
      if (args.target) {
        const picked = await context!.askSystemOne!({ target: args.target }, {
          next: {
            type: "choice",
            instructions: "Select the control",
            criteria: { save: "Click Save", none: "No match" },
          },
        });
        assertEquals(
          "choice" in picked.answers.next && picked.answers.next.choice,
          "save",
        );
        return "Clicked: Save";
      }
      if (args.selector === "#save") return "Clicked: #save";
      assertEquals(args.control, "ref1");
      clicks++;
      return "Clicked: selected control";
    },
  });
  const session = createSession({
    userId: "owner" as import("../../src/core/types/session.ts").UserId,
    channelId: "chat" as import("../../src/core/types/session.ts").ChannelId,
  });
  const result = await agent.executeAgentTurn({
    session,
    message: "Use the browser to save my settings.",
    targetClassification: "INTERNAL",
  });
  assertEquals(result.ok && result.value.response, "Clicked a page control.");
  assertEquals(clicks, 1);
  assertEquals(chatCalls, 0);
  assertEquals(decisions, 2);
  assertEquals(levels, [["INTERNAL", "INTERNAL"], ["INTERNAL", "INTERNAL"]]);
  for (
    const [message, expected, count] of [[
      "Click the Save button",
      "Completed the requested browser action.",
      3,
    ], ["Click #save", "Completed the requested browser action.", 3]] as const
  ) {
    const reply = await agent.executeAgentTurn({
      session,
      message,
      targetClassification: "INTERNAL",
    });
    assertEquals(reply.ok && reply.value.response, expected);
    assertEquals(decisions, count);
    assertEquals(chatCalls, 0);
  }
});

Deno.test("form values do not enter decision evidence even when repeated in another message or receipt", async () => {
  const {formEvidenceRedactor} = await import("../../src/agent/compactor/form_evidence.ts");
  const history: HistoryEntry[] = [{ role:"assistant",content:"",tool_calls:[{id:"one",function:{name:"browser_type",arguments:JSON.stringify({text:"sample-typed-value"})}}]},
    {role:"tool",tool_call_id:"one",content:"entered sample-typed-value"},
    ...Array.from({length:8},()=>({role:"user",content:"repeated sample-typed-value"}))];
  assertEquals(formEvidenceRedactor(history)("repeated sample-typed-value"), "repeated [redacted]");
  await pruneToolHistory(history, async (state, questions) => {
    assertEquals(JSON.stringify({state,questions}).includes("sample-typed-value"), false);
    return {answers:Object.fromEntries(Object.keys(questions).map(id => [id, {type:"noul",noul:0}]))};
  });
});

Deno.test("manual compaction retains the original attachment and following exchanges", async () => {
  const {compactSessionHistory} = await import("../../src/agent/compactor/history_compaction.ts");
  const {createCompactor} = await import("../../src/agent/compactor/compactor.ts");
  const id = "test" as import("../../src/core/types/session.ts").SessionId;
  const recent: HistoryEntry[] = [{role:"user",content:[{type:"image",source:{type:"base64",media_type:"image/png",data:"AA=="}}]}, {role:"assistant",content:"reply"}];
  const history = [...Array.from({length:4},()=>({role:"user",content:"some long text"})), ...recent];
  await compactSessionHistory(id, new Map([[id,history]]), createProviderRegistry(), createCompactor(), "PUBLIC");
  assertEquals(history.slice(-2), recent);
});

Deno.test({name:"described controls reject duplicate labels and a field disabled while awaiting selection",
  ignore:!Deno.env.get("TRIGGERFISH_TEST_CHROME"),async fn() {
    const {actOnDescribedControl} = await import("../../src/tools/browser/tools/system_one_control.ts");
    const {default:puppeteer} = await import("puppeteer-core");
    const {assertRejects} = await import("@std/assert");
    const browser = await puppeteer.launch({executablePath:Deno.env.get("TRIGGERFISH_TEST_CHROME"),args:["--no-sandbox"]});
    try {
      const page = await browser.newPage();
      await page.setContent('<input aria-label="Field"><input aria-label="Field">');
      for (const disable of [false,true]) {
        if (disable) await page.setContent('<input aria-label="Field">');
        await assertRejects(() => actOnDescribedControl(page,{kind:"type",value:"fixture"},"Field",async (_state,questions) => {
          if (disable) await page.evaluate(() => document.querySelector("input")!.setAttribute("aria-disabled","true"));
          if (questions.target.type !== "choice") throw Error("Expected choice");
          const choice = Object.keys(questions.target.criteria).find(id=>id !== "none")!;
          return {answers:{target:{type:"choice",choice,confidence:1,probabilities:{[choice]:1}}}};
        },()=>true), Error, "unambiguous");
        assertEquals(await page.evaluate(() => document.querySelector("input")!.value), "");
      }
    } finally { await browser.close(); }
  }
});
