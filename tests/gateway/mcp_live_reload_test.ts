/**
 * MCP servers follow the live configuration: a reload reconnects only the
 * changed servers, withdraws a changed server's tools before the next call,
 * lets running calls finish, and rejects an invalid server entry.
 */

import {
  assert,
  assertEquals,
  assertFalse,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { fromFileUrl } from "@std/path";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type { ConfiguredMcpServer } from "../../src/core/config_types.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../src/core/policy/hooks/hooks.ts";
import { createMemorySecretStore } from "../../src/core/secrets/mod.ts";
import { createLineageStore } from "../../src/core/session/mod.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { wireMcpServers } from "../../src/gateway/startup/infra/mcp.ts";
import {
  createMcpCallTracker,
  planMcpServerChanges,
  subscribeMcpServers,
} from "../../src/gateway/startup/infra/mcp_server_plan.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";

const connectorFixture = fromFileUrl(
  new URL("./fixtures/mcp_configured_connector.ts", import.meta.url),
);

function server(classification: string, kind = "inventory") {
  return {
    command: Deno.execPath(),
    args: [
      "run",
      "--no-check",
      "--allow-env=MCP_FIXTURE_CREDENTIAL",
      connectorFixture,
      kind,
    ],
    classification,
    tool_call_timeout_ms: 5_000,
  } as ConfiguredMcpServer;
}

function configWith(
  servers: Record<string, ConfiguredMcpServer>,
): TriggerFishConfig {
  return {
    models: { primary: { provider: "p", model: "m" }, providers: {} },
    channels: {},
    classification: { mode: "personal" },
    mcp_servers: servers,
  } as unknown as TriggerFishConfig;
}

function recordingLog() {
  const warnings: { message: string; fields?: Record<string, unknown> }[] = [];
  return {
    warnings,
    log: {
      warn: (message: string, fields?: Record<string, unknown>) =>
        warnings.push({ message, fields }),
      error: () => {},
    },
  };
}

async function until(check: () => boolean, message: string): Promise<void> {
  const deadline = performance.now() + 10_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function withLiveMcp(
  servers: Record<string, ConfiguredMcpServer>,
  body: (live: {
    config: TriggerFishConfig;
    wiring: ReturnType<typeof wireMcpServers>;
    classifications: Map<string, ClassificationLevel>;
    connection: (id: string) => unknown;
  }) => Promise<void>,
): Promise<void> {
  const config = configWith(servers);
  const engine = createPolicyEngine();
  for (const rule of createDefaultRules()) engine.addRule(rule);
  const session = createSession({
    userId: "owner" as UserId,
    channelId: "mcp-live-reload" as ChannelId,
  });
  const classifications = new Map<string, ClassificationLevel>();
  const wiring = wireMcpServers(
    servers,
    createHookRunner(engine),
    () => session,
    classifications,
    new Map(),
    { chatSession: null, gatewayServer: null, tidepoolHost: null },
    createMemorySecretStore(),
    createLineageStore(createMemoryStorage()),
  );
  subscribeMcpServers(config, wiring);
  const connection = (id: string) =>
    wiring.manager.getConnected().find((s) => s.id === id)?.client;
  try {
    await until(
      () =>
        Object.keys(servers).every((id) => classifications.has(`mcp_${id}_`)),
      "MCP servers did not connect.",
    );
    await body({ config, wiring, classifications, connection });
  } finally {
    await wiring.manager.disconnectAll();
  }
}

Deno.test("MCP reload plan: groups server ids into added, removed and changed", () => {
  const a = server("INTERNAL");
  assertEquals(
    planMcpServerChanges(
      { keep: a, edit: a, drop: a },
      { keep: a, edit: server("CONFIDENTIAL"), add: a },
    ),
    { added: ["add"], removed: ["drop"], changed: ["edit"] },
  );
});

Deno.test({
  name:
    "MCP reload: a tightened classification withdraws the server's tools before the next call, then it reconnects at the new level; unchanged servers keep their connection",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withLiveMcp(
      { inv: server("INTERNAL"), other: server("INTERNAL") },
      async ({ config, wiring, classifications, connection }) => {
        assertEquals(classifications.get("mcp_inv_"), "INTERNAL");
        const otherBefore = connection("other");
        const { log } = recordingLog();
        await publishConfig(
          config,
          configWith({
            inv: server("CONFIDENTIAL"),
            other: server("INTERNAL"),
          }),
          { log },
        );
        // Committed: the old INTERNAL grant is gone before any next call.
        assertFalse(classifications.get("mcp_inv_") === "INTERNAL");
        assertFalse(
          wiring.getToolDefinitions().some(({ name }) =>
            name.startsWith("mcp_inv_")
          ),
        );
        await until(
          () => classifications.get("mcp_inv_") === "CONFIDENTIAL",
          "The changed server did not reconnect at its new classification.",
        );
        assertEquals(connection("other"), otherBefore);
        assertEquals(classifications.get("mcp_other_"), "INTERNAL");
      },
    );
  },
});

Deno.test({
  name:
    "MCP reload: a call already running on a changed server completes before its old connection closes, and its result is withheld under the replaced grant",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withLiveMcp({ inv: server("PUBLIC") }, async ({ config, wiring }) => {
      const old = wiring.manager.getConnected()[0];
      const events: string[] = [];
      const disconnect = old.transport.disconnect.bind(old.transport);
      Object.assign(old.transport, {
        disconnect: () => {
          events.push("disconnect");
          return disconnect();
        },
      });
      const running = wiring.executor!("mcp_inv_check", { slow: true })
        .then((result) => {
          events.push("call settled");
          return result;
        });
      await new Promise((resolve) => setTimeout(resolve, 200));
      const { log } = recordingLog();
      await publishConfig(config, configWith({ inv: server("INTERNAL") }), {
        log,
      });
      const result = await running;
      await until(() => events.length === 2, "Old connection did not close.");
      assertEquals(events, ["call settled", "disconnect"]);
      assertStringIncludes(String(result), "unavailable");
    });
  },
});

Deno.test({
  name:
    "MCP reload: an invalid server classification is rejected with a WARN naming the section, and the running servers are untouched",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withLiveMcp(
      { inv: server("INTERNAL") },
      async ({ config, classifications, connection }) => {
        const before = connection("inv");
        const { log, warnings } = recordingLog();
        await assertRejects(() =>
          publishConfig(config, configWith({ inv: server("SECRETISH") }), {
            log,
          })
        );
        assertEquals(warnings[0]?.fields?.section, "mcp");
        assertStringIncludes(
          String(warnings[0]?.fields?.reason),
          "invalid classification",
        );
        assertEquals(config.mcp_servers?.inv?.classification, "INTERNAL");
        assertEquals(connection("inv"), before);
        assertEquals(classifications.get("mcp_inv_"), "INTERNAL");
      },
    );
  },
});

Deno.test({
  name:
    "MCP reload: an added server connects and a removed server's tools leave at once",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    await withLiveMcp({ inv: server("INTERNAL") }, async (live) => {
      const { log } = recordingLog();
      await publishConfig(
        live.config,
        configWith({ added: server("PUBLIC") }),
        {
          log,
        },
      );
      assertFalse(live.classifications.has("mcp_inv_"));
      await until(
        () => live.classifications.get("mcp_added_") === "PUBLIC",
        "The added server did not connect.",
      );
    });
  },
});

Deno.test("MCP call tracker: drain waits for every running call and never rejects", async () => {
  const tracker = createMcpCallTracker();
  let release!: () => void;
  const call = tracker.track(() =>
    new Promise<string>((resolve) => release = () => resolve("done"))
  )();
  const failing = tracker.track(() => Promise.reject(new Error("boom")))();
  failing.catch(() => {});
  let drained = false;
  const draining = tracker.drain().then(() => drained = true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assertFalse(drained);
  release();
  assertEquals(await call, "done");
  await draining;
  assert(drained);
});
