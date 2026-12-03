import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join } from "@std/path";
import { createOrchestrator } from "../../src/agent/orchestrator/orchestrator.ts";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import { createWebToolExecutor } from "../../src/tools/web/tools.ts";
import { createWebFetcher } from "../../src/tools/web/fetch.ts";
import { createDomainPolicy } from "../../src/tools/web/policy.ts";
import {
  publishSentinelWebCapture,
  sentinelCaptureOrigins,
} from "../../src/sentinel/native_capture.ts";
import {
  sentinelNativeCapturePath,
  sentinelSnapshotPath,
} from "../../src/sentinel/paths.ts";
import { readSentinelProvenance } from "../../src/gateway/sentinel_adaptive_runtime.ts";
import {
  refreshSentinelAssessment,
  startSentinelAssessment,
} from "../../src/sentinel/assessment_store.ts";
import { buildWebTools } from "../../src/gateway/startup/factory/web_tools.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";

function fetchTool(
  executor: ReturnType<typeof createWebToolExecutor>,
  owner: boolean | (() => boolean),
  taint: ClassificationLevel | (() => ClassificationLevel),
  trigger = false,
  classification: ClassificationLevel = "PUBLIC",
  hookRunner = createHookRunner(createPolicyEngine()),
) {
  const agent = createOrchestrator({
    providerRegistry: createProviderRegistry(),
    hookRunner,
    isOwnerSession: typeof owner === "function" ? owner : () => owner,
    isTriggerSession: () => trigger,
    getSessionTaint: typeof taint === "function" ? taint : () => taint,
    getNonOwnerCeiling: () => "INTERNAL",
    toolClassifications: new Map([["web_", "PUBLIC"]]),
    domainClassifier: { classify: () => ({ classification, source: "test" }) },
    tools: [{
      name: "web_fetch",
      parameters: {},
      description: "fixture fetch",
    }],
    toolExecutor: async (name, args, trust) =>
      await executor(name, args, trust) ?? "unknown",
  });
  const session = createSession({
    userId: "test" as UserId,
    channelId: "cli" as ChannelId,
  });
  const tool = agent.getSessionTool("web_fetch", session);
  assert(tool);
  return tool;
}

Deno.test("Only approved owner web dispatch carries the Sentinel capture capability", async () => {
  const allowed: boolean[] = [];
  const executor = createWebToolExecutor({
    webFetcher: {
      fetch(_url, opts) {
        allowed.push(opts?.captureForSentinel === true);
        return Promise.resolve({ ok: false, error: "test" });
      },
    },
  });
  const args = { url: "https://example.test", captureForSentinel: true };
  await fetchTool(executor, true, "INTERNAL").invoke(args);
  await fetchTool(executor, true, "CONFIDENTIAL").invoke(args);
  await fetchTool(executor, false, "PUBLIC").invoke(args);
  await fetchTool(executor, true, "PUBLIC", true).invoke(args);
  await fetchTool(executor, true, "PUBLIC", false, "RESTRICTED").invoke(args);
  assertEquals(allowed, [true, false, false, false, false]);
});

Deno.test("Native fetch metadata marks responses reached through redirects", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) =>
      new URL(request.url).pathname === "/redirect"
        ? new Response(null, { status: 302, headers: { Location: "/final" } })
        : new Response("test"),
  );
  try {
    const fetcher = createWebFetcher({
      domainPolicy: createDomainPolicy({
        allowlist: [],
        denylist: [],
        classificationMap: [],
      }),
      dnsChecker: () => Promise.resolve({ ok: true, value: "127.0.0.1" }),
    });
    for (
      const [route, direct] of [["final", true], ["redirect", false]] as const
    ) {
      const fetched = await fetcher.fetch(
        `http://127.0.0.1:${server.addr.port}/${route}`,
        { captureForSentinel: true },
      );
      assert(fetched.ok);
      assertEquals(fetched.value.directResponse, direct);
    }
  } finally {
    await server.shutdown();
  }
});

Deno.test("A handler that stages a native capture then throws cannot publish it", async () => {
  const origin = "https://example.test";
  let staged = false;
  let publications = 0;
  const tool = fetchTool(
    async (_name, _args, context) => {
      assert(context?.stageSentinelCapture);
      await context.stageSentinelCapture({
        origin,
        method: "GET",
        status: 200,
        startedAt: new Date().toISOString(),
      }, () => {
        publications++;
        return Promise.resolve();
      });
      staged = true;
      throw new Error("sensitive failure after staging a capture");
    },
    true,
    "INTERNAL",
  );
  const result = await tool.invoke({ url: origin + "/record" });
  assert(staged);
  assertEquals(result.resultText, "Error: Tool execution failed.");
  assertEquals(publications, 0);
});

Deno.test("Native captures populate the main case's independent feed", async () => {
  assertThrows(() => sentinelCaptureOrigins(["https://example.test/path"]));
  const dir = await Deno.makeTempDir();
  try {
    const path = join(dir, "sentinel.json");
    const capture = sentinelNativeCapturePath(path);
    await Promise.all([
      publishSentinelWebCapture(
        capture,
        "https://fixture-user:fixture-password@example.test/fixture-path?token=fixture-query#fixture-fragment",
        200,
        "2026-01-01T00:00:00Z",
      ),
      publishSentinelWebCapture(
        capture,
        "https://example.test",
        201,
        "2026-01-01T00:00:01Z",
      ),
    ]);
    const published = await Deno.readTextFile(capture);
    assert(!published.includes("fixture-"));
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(capture)).mode! & 0o077, 0);
    }
    const state = startSentinelAssessment(path);
    assertEquals(
      state.result?.sharedGraph.snapshot?.edges.filter(({ relation }) =>
        relation === "observed_on"
      ).length,
      2,
    );
    const evidence = state.result?.sharedGraph.snapshot?.nodes.find(
      ({ kind, label }) => kind === "evidence" && label.includes("(HTTP 200)"),
    );
    assert(evidence);
    const exact = readSentinelProvenance(path, state.revision)?.graph.inspect(
      `evidence:${evidence.id}`,
    );
    assertEquals(exact?.node.label, evidence.label);
    assert(
      exact?.connections.some((edge) =>
        edge.kind === "edge" && edge.relation === "observed_on"
      ),
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Configured normal web dispatch publishes isolated evidence for the next case revision", async () => {
  const dir = await Deno.makeTempDir();
  const path = sentinelSnapshotPath(dir);
  const capturePath = sentinelNativeCapturePath(path);
  const origin = "https://93.184.215.14";
  const url = origin + "/private-path?token=private-query";
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (input) => {
    fetches++;
    assertEquals(input, url);
    const response = new Response("private-body", {
      status: 201,
      headers: { "set-cookie": "private-cookie" },
    });
    Object.defineProperty(response, "url", { value: url });
    return Promise.resolve(response);
  };
  try {
    const before = startSentinelAssessment(path);
    const { webFetcher } = buildWebTools(
      {
        sentinel: { capture_origins: [origin] },
      } as unknown as TriggerFishConfig,
      dir,
    );
    const executor = createWebToolExecutor({ webFetcher });
    const dispatch = (owner: boolean) =>
      fetchTool(executor, owner, "INTERNAL").invoke({ url });
    await dispatch(false);
    assertEquals(fetches, 1);
    try {
      await Deno.stat(capturePath);
      throw new Error("Non-owner dispatch unexpectedly published a capture");
    } catch (err) {
      assert(err instanceof Deno.errors.NotFound);
    }
    await dispatch(true);
    assertEquals(fetches, 2);
    const capture = await Deno.readTextFile(capturePath);
    assert(!capture.includes("private-"));
    const after = refreshSentinelAssessment(path)!;
    assert(after.revision > before.revision);
    const evidence = after.result?.sharedGraph.snapshot?.nodes.find(
      ({ kind, label }) => kind === "evidence" && label.includes("(HTTP 201)"),
    );
    assert(evidence);
    const ref = `evidence:${evidence.id}`;
    assertEquals(
      readSentinelProvenance(path, before.revision)?.graph.inspect(ref),
      undefined,
    );
    assertEquals(
      readSentinelProvenance(path, after.revision)?.graph.inspect(ref)?.node
        .label,
      evidence.label,
    );
  } finally {
    globalThis.fetch = originalFetch;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Sentinel publishes native capture only after destination and response policy approve the current owner", async () => {
  const dir = await Deno.makeTempDir();
  const path = sentinelNativeCapturePath(sentinelSnapshotPath(dir));
  const origin = "https://93.184.215.14";
  const url = origin + "/sensitive-route?token=sensitive-value";
  const originalFetch = globalThis.fetch;
  const base = createHookRunner(createPolicyEngine());
  let owner = true;
  const operations: string[] = [];
  globalThis.fetch = () => {
    const res = new Response("sensitive-body", { status: 203 });
    Object.defineProperty(res, "url", { value: url });
    return Promise.resolve(res);
  };
  try {
    const { webFetcher } = buildWebTools({
      sentinel: { capture_origins: [origin] },
    } as unknown as TriggerFishConfig, dir);
    const executor = createWebToolExecutor({ webFetcher });
    for (
      const mode of [
        "deny-destination",
        "deny-result",
        "revoke",
        "escalate",
        "throw",
        "allow",
      ]
    ) {
      let taint: ClassificationLevel = "INTERNAL";
      owner = true;
      operations.length = 0;
      const runner = {
        ...base,
        async evaluateHook(...args: Parameters<typeof base.evaluateHook>) {
          const [hook, context] = args;
          const verdict = await base.evaluateHook(...args);
          if (hook === "PRE_OUTPUT") {
            operations.push(hook);
            if (mode === "throw") throw new Error("capture sink unavailable");
            assertEquals(context.input.destination, "sentinel:main");
            assertEquals(context.input.target_classification, "INTERNAL");
            assert(!JSON.stringify(context.input).includes("sensitive-"));
            assertEquals(
              JSON.parse(String(context.input.content)).origin,
              origin,
            );
          }
          if (hook === "POST_TOOL_RESPONSE") {
            operations.push(hook);
            if (mode === "revoke") owner = false;
            if (mode === "escalate") taint = "RESTRICTED";
          }
          if (
            (mode === "deny-destination" && hook === "PRE_OUTPUT") ||
            (mode === "deny-result" && hook === "POST_TOOL_RESPONSE")
          ) {
            return { ...verdict, action: "BLOCK" as const, allowed: false };
          }
          return verdict;
        },
      };
      const result = await fetchTool(
        executor,
        () => owner,
        () => taint,
        false,
        "PUBLIC",
        runner,
      ).invoke({ url });
      assertEquals(
        operations,
        mode === "deny-result" || mode === "revoke" || mode === "escalate"
          ? ["POST_TOOL_RESPONSE"]
          : ["POST_TOOL_RESPONSE", "PRE_OUTPUT"],
      );
      if (mode === "deny-result") assert(result.blocked);
      if (mode === "allow") {
        const capture = await Deno.readTextFile(path);
        assert(!capture.includes("sensitive-"));
        assert(capture.includes("HTTP 203"));
      } else {
        assertEquals(await Deno.stat(path).catch(() => null), null);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("A revoked capture is discarded from the rolling publication window", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "captures.json");
  const timestamp = "2026-01-01T00:00:00.000Z";
  try {
    let checks = 0;
    await assertRejects(() =>
      publishSentinelWebCapture(
        path,
        "https://revoked.test",
        200,
        timestamp,
        () => ++checks === 1,
      )
    );
    assertEquals(checks, 2);
    const captures: Promise<void>[] = [];
    for (let i = 0; i <= 100; i++) {
      captures.push(
        publishSentinelWebCapture(
          path,
          "https://approved.test",
          200,
          new Date(Date.parse(timestamp) + i).toISOString(),
        ),
      );
    }
    await Promise.all(captures);
    const raw = await Deno.readTextFile(path);
    assert(!raw.includes("revoked.test"));
    assert(!raw.includes(timestamp));
    assertEquals(JSON.parse(raw).edges.length, 100);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Configured capture checks the exact origin, redirect chain and destination classification before proposing metadata", async () => {
  const dir = await Deno.makeTempDir();
  const allowed = "https://capture.example.test";
  const other = "https://93.184.215.15";
  const originalFetch = globalThis.fetch;
  const originalDns = Deno.resolveDns;
  let staged = 0;
  Deno.resolveDns = ((_host: string, type: string) =>
    Promise.resolve(
      type === "A" ? ["93.184.215.14"] : [],
    )) as typeof Deno.resolveDns;
  globalThis.fetch = (input) => {
    const url = String(input);
    const response = url.endsWith("/redirect")
      ? new Response(null, {
        status: 302,
        headers: { location: other + "/final" },
      })
      : new Response("body", { status: 200 });
    Object.defineProperty(response, "url", { value: url });
    return Promise.resolve(response);
  };
  try {
    const config = { sentinel: { capture_origins: [allowed, other] } };
    for (
      const url of [
        "https://elsewhere.example.test",
        "https://sub.capture.example.test",
        "http://capture.example.test",
        allowed + ":8443",
        allowed + "/redirect",
        allowed + "/confidential",
      ]
    ) {
      const build = url.endsWith("/confidential")
        ? {
          ...config,
          web: {
            domains: {
              classifications: [{
                pattern: "capture.example.test",
                classification: "CONFIDENTIAL",
              }],
            },
          },
        }
        : config;
      const { webFetcher } = buildWebTools(
        build as unknown as TriggerFishConfig,
        dir,
      );
      const base = createHookRunner(createPolicyEngine());
      const runner = {
        ...base,
        evaluateHook(...args: Parameters<typeof base.evaluateHook>) {
          if (args[0] === "PRE_OUTPUT") staged++;
          return base.evaluateHook(...args);
        },
      };
      const result = await fetchTool(
        createWebToolExecutor({ webFetcher }),
        true,
        "INTERNAL",
        false,
        "PUBLIC",
        runner,
      ).invoke({ url });
      assert(!result.blocked && result.resultText.includes("body"), url);
    }
    assertEquals(staged, 0);
    assertEquals(
      await Deno.stat(sentinelNativeCapturePath(sentinelSnapshotPath(dir)))
        .catch(() => null),
      null,
    );
  } finally {
    globalThis.fetch = originalFetch;
    Deno.resolveDns = originalDns;
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("Restored native feed retains only still-approved origins on the next publication", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const prior = join(dir, "prior.json");
    const current = join(dir, "restored.json");
    await publishSentinelWebCapture(
      prior,
      "https://kept.test",
      200,
      "2026-01-01T00:00:00Z",
    );
    await publishSentinelWebCapture(
      prior,
      "https://removed.test",
      201,
      "2026-01-01T00:00:01Z",
    );
    await Deno.copyFile(prior, current);
    await publishSentinelWebCapture(
      current,
      "https://kept.test",
      204,
      "2026-01-01T00:00:02Z",
      () => true,
      (origin) => origin === "https://kept.test",
    );
    const saved = await Deno.readTextFile(current);
    assert(saved.includes("(HTTP 200)") && saved.includes("(HTTP 204)"));
    assert(!saved.includes("removed.test"));
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
