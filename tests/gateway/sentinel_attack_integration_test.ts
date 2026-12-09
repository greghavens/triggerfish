import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { advanceAdaptiveSentinel } from "../../src/gateway/sentinel_adaptive_runtime.ts";
import { openSentinelAdaptiveStore } from "../../src/sentinel/adaptive_store.ts";
import { executeSentinelAttackTool, isSentinelAttackDefinition } from "../../src/gateway/sentinel_attack_tools.ts";
import {
  recordSentinelAttackPolicy,
} from "../../src/sentinel/attack_policy.ts";
import {
  listSentinelAttackEvidence,
  readSentinelAttackEvidenceBody,
} from "../../src/sentinel/attack_evidence.ts";
import {
  adaptiveRevision,
  MODEL_ASSIGNMENT_REASON,
} from "../../src/sentinel/adaptive_planner.ts";
import { startSentinelAssessment } from "../../src/sentinel/assessment_store.ts";
import { resolveSentinelCasePath } from "../../src/sentinel/cases.ts";
import type { SentinelAgentOptions } from "../../src/gateway/sentinel_agent.ts";

type State = ReturnType<typeof startSentinelAssessment>;

function lease(path: string, state: State) {
  const revision = adaptiveRevision(state);
  advanceAdaptiveSentinel(path, state);
  const store = openSentinelAdaptiveStore(
    join(dirname(path), "sentinel-adaptive.db"),
  );
  try {
    store.sync(revision, [{
      kind: "review_evidence",
      nodeId: "app",
      reason: MODEL_ASSIGNMENT_REASON,
    }], store.activeRevision());
    advanceAdaptiveSentinel(path, state);
    const claimed = store.claimModelReview(
      revision,
      MODEL_ASSIGNMENT_REASON,
      (task) => task.kind === "review_evidence" && task.nodeId === "app",
    );
    assert(claimed);
    return {
      assessmentRevision: state.revision,
      assignedTaskId: claimed.task.id,
      assignedTaskLeaseToken: claimed.token,
    };
  } finally {
    store.close();
  }
}

Deno.test("attack tools enforce tiers and record bounded HTTP evidence", async () => {
  const baseDir = await Deno.makeTempDir();
  const path = resolveSentinelCasePath(baseDir, "attack");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0 },
    (request) => {
      const url = new URL(request.url);
      if (url.pathname === "/login") {
        return new Response("ok", {
          status: 200,
          headers: { "set-cookie": "sid=abc; Path=/" },
        });
      }
      return new Response("attack fixture", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    },
  );
  try {
    const port = (server.addr as Deno.NetAddr).port;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{
          kind: "asset",
          id: "app",
          label: "Fixture app",
          properties: { url: [`http://127.0.0.1:${port}/`] },
        }],
        edges: [],
      }),
    );
    const state = startSentinelAssessment(path);
    const assigned = lease(path, state);
    const scope = { snapshotPath: path, ...assigned } as
      & SentinelAgentOptions
      & { snapshotPath: string };

    const denied = await executeSentinelAttackTool(
      scope,
      "sentinel_command",
      {
        program: "openssl",
        args: ["version"],
        requestId: "55555555-5555-4555-8555-555555555555",
      },
    );
    assert(typeof denied === "string" && denied.includes("state-changing"));

    recordSentinelAttackPolicy(path, {
      caseId: "attack",
      runId: state.plan.runId!,
      tiers: ["observe", "active-safe"],
      requestId: "66666666-6666-4666-8666-666666666666",
    });

    const request = await executeSentinelAttackTool(
      scope,
      "sentinel_http_request",
      {
        action: "request",
        url: `http://127.0.0.1:${port}/`,
        requestId: "77777777-7777-4777-8777-777777777777",
      },
    );
    assert(typeof request === "string");
    const parsed = JSON.parse(request);
    assertEquals(parsed.exchange.status, 200);
    assert(parsed.evidence.id.startsWith("sentinel-evidence:"));
    const first = listSentinelAttackEvidence(path, {
      caseId: "attack",
      runId: state.plan.runId!,
    });
    assertEquals(first.length, 1);
    assert(
      readSentinelAttackEvidenceBody(path, first[0])?.includes(
        "attack fixture",
      ),
    );

    const comparison = await executeSentinelAttackTool(
      scope,
      "sentinel_probe_compare",
      {
        baselineId: first[0].id,
        testId: first[0].id,
        requestId: "88888888-8888-4888-8888-888888888888",
      },
    );
    assert(typeof comparison === "string");
    assertEquals(JSON.parse(comparison).comparison.verdict, "identical");
  } finally {
    await server.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("operator attack scope runs without a worker lease", async () => {
  const baseDir = await Deno.makeTempDir();
  const path = resolveSentinelCasePath(baseDir, "operator-attack");
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0 },
    () => new Response("operator fixture", { status: 200 }),
  );
  try {
    const port = (server.addr as Deno.NetAddr).port;
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{
          kind: "asset",
          id: "app",
          label: "Operator fixture",
          properties: { url: [`http://127.0.0.1:${port}/`] },
        }],
        edges: [],
      }),
    );
    const state = startSentinelAssessment(path);
    const result = await executeSentinelAttackTool(
      {
        snapshotPath: path,
        operatorTarget: {
          caseId: "operator-attack",
          runId: state.plan.runId!,
          revision: state.revision,
          targetId: "app",
          host: "127.0.0.1",
        },
      },
      "sentinel_http_request",
      {
        url: `http://127.0.0.1:${port}/`,
        requestId: "99999999-9999-4999-8999-999999999999",
      },
    );
    assert(typeof result === "string");
    assertEquals(JSON.parse(result).exchange.status, 200);
    assertEquals(
      listSentinelAttackEvidence(path, {
        caseId: "operator-attack",
        runId: state.plan.runId!,
      }).length,
      1,
    );
  } finally {
    await server.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});

function demoPlugin(
  options: {
    readonly classification?:
      | "PUBLIC"
      | "INTERNAL"
      | "CONFIDENTIAL"
      | "RESTRICTED";
    readonly endpoints?: readonly string[];
    readonly executor?: (
      name: string,
      input: Record<string, unknown>,
    ) => Promise<string | null>;
  } = {},
) {
  const tool = {
    name: "plugin_demo_ping",
    description: "Ping fixture",
    parameters: {},
  };
  const loaded = {
    exports: {
      manifest: {
        name: "demo",
        version: "1.0.0",
        description: "Fixture plugin",
        classification: options.classification ?? "INTERNAL",
        trust: "sandboxed",
        declaredEndpoints: options.endpoints ?? ["https://127.0.0.1"],
      },
      toolDefinitions: [tool],
      createExecutor: () => options.executor ?? (() => Promise.resolve("ok")),
    },
    sourcePath: "/tmp/demo/mod.ts",
  };
  const plugin = {
    classification: options.classification ?? "INTERNAL",
    loaded,
    executor: options.executor ??
      ((name, input) =>
        Promise.resolve(`ran ${name} ${JSON.stringify(input)}`)),
    namespacedTools: [tool],
  };
  const registry = {
    registerPlugin: () => undefined,
    unregisterPlugin: () => false,
    getPlugin: (name: string) => name === "demo" ? plugin : undefined,
    getAllPlugins: () => [plugin],
    getToolDefinitions: () => [tool],
    getSystemPrompts: () => [],
    getClassifications: () =>
      new Map([["plugin_demo_", plugin.classification]]),
    getPluginNames: () => ["demo"],
  };
  return { registry, plugin };
}

Deno.test("plugin listing discloses only bounded metadata for the assigned asset", async () => {
  const baseDir = await Deno.makeTempDir();
  const caseId = "descriptor-fixture";
  const host = "asset.invalid";
  const path = resolveSentinelCasePath(baseDir, caseId);
  try {
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(
      path,
      JSON.stringify({
        version: 1,
        nodes: [{
          kind: "asset",
          id: "app",
          label: "Descriptor fixture",
          properties: { url: ["https://asset.invalid/"] },
        }],
        edges: [],
      }),
    );
    const state = startSentinelAssessment(path);
    const runId = state.plan.runId!;
    recordSentinelAttackPolicy(path, {
      caseId,
      runId,
      tiers: ["observe"],
      requestId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    const visible = demoPlugin({
      endpoints: [
        "https://asset.invalid/private?token=secret",
        "https://other.invalid",
      ],
    });
    const descriptor = {
      name: "plugin_demo_read_label",
      description: "d".repeat(512),
      parameters: Object.fromEntries([
        ["x".repeat(128), {}],
        ...Array.from({ length: 32 }, (_, i) => ["field" + i, {}]),
      ]),
    };
    const listed = await executeSentinelAttackTool(
      {
        snapshotPath: path,
        operatorTarget: {
          caseId,
          runId,
          revision: state.revision,
          targetId: "app",
          host,
        },
        pluginRegistry: {
          ...visible.registry,
          getAllPlugins: () => [
            demoPlugin({ classification: "RESTRICTED", endpoints: [host] })
              .plugin,
            demoPlugin({ endpoints: ["https://other.invalid"] }).plugin,
            { ...visible.plugin, namespacedTools: [descriptor] },
          ],
        } as never,
      },
      "sentinel_plugin_list",
      {},
    );
    assert(typeof listed === "string");
    const { plugins } = JSON.parse(listed);
    assertEquals(plugins.length, 1);
    assertEquals(plugins[0].classification, "INTERNAL");
    assertEquals(plugins[0].declaredEndpoints, [host]);
    assertEquals(plugins[0].tools, [{
      name: descriptor.name,
      description: "d".repeat(256),
      parameters: Array.from({ length: 16 }, (_, i) => "field" + i),
    }]);
  } finally {
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("plugin execution is denied without invoking the registry or writing audit data", async () => {
  const dir = await Deno.makeTempDir();
  try {
    let calls = 0;
    const { registry } = demoPlugin({ executor: () => {
      calls++;
      return Promise.resolve("fixture");
    } });
    let lookups = 0;
    const scope = {
      snapshotPath: join(dir, "snapshot.json"),
      pluginRegistry: {
        ...registry,
        getPluginNames() {
          lookups++;
          return registry.getPluginNames();
        },
      } as never,
    };
    assert(!isSentinelAttackDefinition("sentinel_plugin_call"));
    for (const signal of [undefined, AbortSignal.abort()]) {
      const result = await executeSentinelAttackTool(scope, "sentinel_plugin_call", {
        tool: "plugin_demo_ping",
        args: { note: "private fixture text" },
        requestId: "retry",
      }, signal);
      assert(typeof result === "string" && result.includes("Plugin execution is disabled"));
      assert(!result.includes("private fixture text"));
    }
    assertEquals(lookups, 0);
    assertEquals(calls, 0);
    assertEquals([...Deno.readDirSync(dir)], []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
