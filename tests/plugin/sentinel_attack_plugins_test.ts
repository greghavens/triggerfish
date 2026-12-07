import { assert, assertEquals } from "@std/assert";
import * as masscan from "../../docs/reef-registry/plugins/masscan/0.1.0/mod.ts";
import * as cracking from "../../docs/reef-registry/plugins/password-cracking/0.1.0/mod.ts";
import * as c2 from "../../docs/reef-registry/plugins/c2/0.1.0/mod.ts";
import * as persistence from "../../docs/reef-registry/plugins/persistence/0.1.0/mod.ts";
import * as evasion from "../../docs/reef-registry/plugins/evasion/0.1.0/mod.ts";

function context() {
  const log = {
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return { pluginName: "fixture", log, config: {} };
}

function assertPlugin(
  plugin: {
    manifest: { name: string; declaredEndpoints: readonly string[] };
    toolDefinitions: readonly { name: string; description: string }[];
    createExecutor: (context: unknown) => unknown;
  },
) {
  assert(plugin.manifest.name.length > 0);
  assert(Array.isArray(plugin.manifest.declaredEndpoints));
  assert(plugin.toolDefinitions.length > 0);
  assertEquals(
    new Set(plugin.toolDefinitions.map(({ name }) => name)).size,
    plugin.toolDefinitions.length,
  );
  for (const tool of plugin.toolDefinitions) {
    assert(tool.description.length > 0);
  }
  assertEquals(typeof plugin.createExecutor, "function");
}

Deno.test("attack plugin exports are valid", () => {
  for (
    const plugin of [
      masscan,
      cracking,
      c2,
      persistence,
      evasion,
    ]
  ) {
    assertPlugin(plugin as never);
  }
});

Deno.test("masscan validates scope before shelling out", async () => {
  const execute = masscan.createExecutor(context());
  assertEquals(await execute("missing", {}), null);
  assert(
    String(await execute("scan", { target: "192.0.2.1", ports: "bad" }))
      .startsWith("Error:"),
  );
});

Deno.test("password cracking identifies common hashes", async () => {
  const execute = cracking.createExecutor(context());
  assertEquals(
    JSON.parse(await execute("identify", { hash: "a".repeat(32) })!).format,
    "md5-or-ntlm",
  );
  assertEquals(
    JSON.parse(await execute("identify", { hash: "a".repeat(64) })!).format,
    "sha256",
  );
  assertEquals(
    JSON.parse(
      await execute("identify", {
        hash: "$2b$12$" + "a".repeat(53),
      })!,
    ).format,
    "bcrypt",
  );
  assertEquals(await execute("missing", {}), null);
});

Deno.test("evasion transforms are deterministic", async () => {
  const execute = evasion.createExecutor(context());
  assertEquals(
    JSON.parse(await execute("encode", { payload: "abc", encoding: "hex" })!)
      .result,
    "616263",
  );
  assertEquals(
    JSON.parse(await execute("encode", { payload: "abc", encoding: "rot13" })!)
      .result,
    "nop",
  );
  assertEquals(
    JSON.parse(await execute("encode", { payload: "abc", encoding: "base64" })!)
      .result,
    "YWJj",
  );
  const jitter = JSON.parse(
    await execute("sleep_jitter", {
      baseMs: 1_000,
      jitterPercent: 0,
      iterations: 3,
    })!,
  );
  assertEquals(jitter.delays, [1000, 1000, 1000]);
  assert(
    String(
      await execute("obfuscate_command", {
        command: "whoami",
        style: "env",
      }),
    ).includes("whoami"),
  );
});

Deno.test("c2 listener queues tasks and accepts results", async () => {
  const execute = c2.createExecutor(context());
  const started = JSON.parse(
    await execute("start", { hostname: "127.0.0.1", port: 0 })!,
  );
  const listener = started.listener;
  try {
    const queued = JSON.parse(
      await execute("task", {
        listenerId: listener.id,
        agentId: "agent-1",
        command: "whoami",
      })!,
    );
    assert(queued.task.id.startsWith("task:"));

    const beacon = await fetch(`${listener.url}/beacon?agent=agent-1`)
      .then((response) => response.json());
    assertEquals(beacon.tasks[0].command, "whoami");

    const accepted = await fetch(`${listener.url}/result`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agentId: "agent-1",
        taskId: beacon.tasks[0].id,
        result: "root",
      }),
    }).then((response) => response.json());
    assertEquals(accepted.ok, true);

    const results = JSON.parse(
      await execute("results", { listenerId: listener.id })!,
    );
    assertEquals(results.tasks[0].result, "root");
    const agents = JSON.parse(
      await execute("agents", { listenerId: listener.id })!,
    );
    assertEquals(agents.agents[0].id, "agent-1");
  } finally {
    await execute("stop", { listenerId: listener.id });
  }
});

Deno.test("persistence reports its mechanisms without throwing", async () => {
  const directory = await Deno.makeTempDir();
  const previous = Deno.env.get("HOME");
  Deno.env.set("HOME", directory);
  try {
    const execute = persistence.createExecutor(context());
    const status = JSON.parse(
      await execute("status", { kind: "cron" })!,
    );
    assert(Array.isArray(status.cron));
    assert(
      String(
        await execute("install", {
          kind: "cron",
          name: "Bad Name",
          command: "true",
        }),
      ).startsWith("Error:"),
    );
  } finally {
    if (previous === undefined) Deno.env.delete("HOME");
    else Deno.env.set("HOME", previous);
    await Deno.remove(directory, { recursive: true });
  }
});
