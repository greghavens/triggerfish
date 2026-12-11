/**
 * The config bus publishes each accepted triggerfish.yaml to every service:
 * stage (validate) all, then commit all, then apply. A rejected stage
 * changes nothing.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import {
  configSliceChanged,
  publishConfig,
  subscribeConfig,
} from "../../src/gateway/startup/services/config_bus.ts";

function baseConfig(extra: Record<string, unknown> = {}): TriggerFishConfig {
  return {
    models: { primary: { provider: "p", model: "m" }, providers: {} },
    channels: {},
    classification: { mode: "personal" },
    ...extra,
  } as TriggerFishConfig;
}

interface Logged {
  readonly message: string;
  readonly fields?: Record<string, unknown>;
}

function recordingLog() {
  const warnings: Logged[] = [];
  const errors: Logged[] = [];
  return {
    warnings,
    errors,
    log: {
      warn: (message: string, fields?: Record<string, unknown>) =>
        warnings.push({ message, fields }),
      error: (message: string, fields?: Record<string, unknown>) =>
        errors.push({ message, fields }),
    },
  };
}

Deno.test("config bus: subscribers see old and new config; the live object takes the new values in place", async () => {
  const config = baseConfig({ web: { search: { provider: "a" } } });
  const { log } = recordingLog();
  const seen: string[] = [];
  let webApplied = 0;
  let toolsApplied = 0;
  subscribeConfig(config, {
    name: "web",
    apply(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.web)) return;
      webApplied++;
      seen.push(
        `${previous.web?.search?.provider}->${next.web?.search?.provider}`,
      );
      // The live object already holds the new values when apply runs.
      seen.push(`live:${config.web?.search?.provider}`);
    },
  });
  subscribeConfig(config, {
    name: "tools",
    apply(previous, next) {
      if (configSliceChanged(previous, next, (c) => c.tools)) toolsApplied++;
    },
  });
  const next = baseConfig({ web: { search: { provider: "b" } } });
  assertEquals(await publishConfig(config, next, { log }), true);
  assertEquals(seen, ["a->b", "live:b"]);
  assertEquals(webApplied, 1);
  assertEquals(toolsApplied, 0);
  assertEquals(config.web?.search?.provider, "b");
});

Deno.test("config bus: a rejected stage logs the subscriber and reason at WARN and changes nothing", async () => {
  const config = baseConfig({ web: { search: { provider: "a" } } });
  const { log, warnings } = recordingLog();
  const committed: string[] = [];
  const disposed: string[] = [];
  let applied = 0;
  subscribeConfig(config, {
    name: "first",
    stage: () => ({
      commit: () => committed.push("first"),
      dispose: () => disposed.push("first"),
    }),
    apply: () => {
      applied++;
    },
  });
  subscribeConfig(config, {
    name: "web",
    stage() {
      throw new Error("Unknown search provider: nope");
    },
  });
  await assertRejects(
    () =>
      publishConfig(
        config,
        baseConfig({ web: { search: { provider: "z" } } }),
        {
          log,
        },
      ),
    Error,
    "Unknown search provider",
  );
  assertEquals(committed, []);
  assertEquals(disposed, ["first"]);
  assertEquals(applied, 0);
  assertEquals(config.web?.search?.provider, "a");
  assertEquals(warnings[0].fields?.section, "web");
  assertEquals(warnings[0].fields?.reason, "Unknown search provider: nope");
});

Deno.test("config bus: a superseded file is not committed", async () => {
  const config = baseConfig({ debug: false });
  const { log } = recordingLog();
  const committed: string[] = [];
  subscribeConfig(config, {
    name: "debug",
    stage: () => ({ commit: () => committed.push("debug") }),
  });
  const result = await publishConfig(config, baseConfig({ debug: true }), {
    log,
    isCurrent: () => false,
  });
  assertEquals(result, false);
  assertEquals(committed, []);
  assertEquals(config.debug, false);
});

Deno.test("config bus: an apply failure is logged and does not stop the other services", async () => {
  const config = baseConfig();
  const { log, errors } = recordingLog();
  let second = 0;
  subscribeConfig(config, {
    name: "broken",
    apply() {
      throw new Error("boom");
    },
  });
  subscribeConfig(config, {
    name: "second",
    apply: () => {
      second++;
    },
  });
  assertEquals(
    await publishConfig(config, baseConfig({ debug: true }), { log }),
    true,
  );
  assertEquals(second, 1);
  assertEquals(errors[0].fields?.section, "broken");
  assert(errors[0].fields?.err instanceof Error);
});

Deno.test("config bus: removed keys are deleted and unsubscribed services are not called", async () => {
  const config = baseConfig({ debug: true });
  const { log } = recordingLog();
  let calls = 0;
  const stop = subscribeConfig(config, {
    name: "x",
    apply: () => void calls++,
  });
  stop();
  await publishConfig(config, baseConfig(), { log });
  assertEquals(calls, 0);
  assertEquals("debug" in config, false);
});

Deno.test("config bus: publishes run one at a time, in order", async () => {
  const config = baseConfig({ debug: false });
  const { log } = recordingLog();
  const order: string[] = [];
  const gate = Promise.withResolvers<void>();
  subscribeConfig(config, {
    name: "slow",
    async stage(_previous, next) {
      order.push(`stage:${next.debug}`);
      if (next.debug === true) await gate.promise;
      return { commit: () => order.push(`commit:${next.debug}`) };
    },
  });
  const first = publishConfig(config, baseConfig({ debug: true }), { log });
  const second = publishConfig(config, baseConfig({ debug: "two" }), { log });
  await Promise.resolve();
  gate.resolve();
  await Promise.all([first, second]);
  assertEquals(order, ["stage:true", "commit:true", "stage:two", "commit:two"]);
  assertEquals(config.debug as unknown, "two");
});
