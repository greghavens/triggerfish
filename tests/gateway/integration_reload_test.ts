/**
 * Integrations (Google, GitHub, CalDAV, Notion, X, Obsidian) follow the live
 * configuration: classifications apply to the next tool call, executors that
 * hold config are rebuilt only when their slice changes, a running call
 * finishes on the executor it started with, and an invalid classification is
 * rejected with a WARN.
 */

import { assert, assertEquals, assertRejects } from "@std/assert";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type { ClassificationLevel } from "../../src/core/types/classification.ts";
import { mapToolPrefixClassifications } from "../../src/agent/orchestrator/orchestrator_types.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";
import {
  createLiveRepoClassifier,
  createReloadableExecutor,
  subscribeIntegrationAvailability,
  subscribeIntegrationClassifications,
  subscribeIntegrationExecutors,
  subscribeRepoClassificationOverrides,
} from "../../src/gateway/startup/services/integration_reload.ts";
import { NO_SERVICES_AVAILABLE } from "../../src/gateway/tools/defs/service_availability.ts";

function configWith(extra: Record<string, unknown>): TriggerFishConfig {
  return {
    models: { primary: { provider: "p", model: "m" }, providers: {} },
    channels: {},
    classification: { mode: "personal" },
    ...extra,
  } as TriggerFishConfig;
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

/** Classification maps wired as at startup, with an unrelated MCP entry. */
function liveMaps(config: TriggerFishConfig) {
  const maps = mapToolPrefixClassifications(config);
  const all = new Map(maps.all);
  const integrations = new Map(maps.integrations);
  all.set("mcp_other_", "INTERNAL");
  subscribeIntegrationClassifications(config, { all, integrations });
  return { all, integrations };
}

function prefixOf(
  map: ReadonlyMap<string, ClassificationLevel>,
  prefix: string,
): ClassificationLevel | undefined {
  return map.get(prefix);
}

Deno.test("integration reload: a tightened classification applies to the next tool call; other prefixes are untouched", async () => {
  const config = configWith({ caldav: { classification: "INTERNAL" } });
  const { all, integrations } = liveMaps(config);
  const before = [...all.entries()].find(([, level]) => level === "INTERNAL");
  assert(before, "caldav prefix is classified at startup");
  const [prefix] = before.filter((p) => p !== "mcp_other_") as [string];
  const { log } = recordingLog();
  await publishConfig(
    config,
    configWith({ caldav: { classification: "RESTRICTED" } }),
    { log },
  );
  assertEquals(prefixOf(all, prefix), "RESTRICTED");
  assertEquals(prefixOf(integrations, prefix), "RESTRICTED");
  assertEquals(all.get("mcp_other_"), "INTERNAL");
});

Deno.test("integration reload: an invalid integration classification is rejected with a WARN and the running maps stay", async () => {
  const config = configWith({ github: { classification: "INTERNAL" } });
  const { all } = liveMaps(config);
  const snapshot = new Map(all);
  const { log, warnings } = recordingLog();
  await assertRejects(() =>
    publishConfig(config, configWith({ github: { classification: "LOOSE" } }), {
      log,
    })
  );
  assertEquals(warnings[0].fields?.section, "integrations.classification");
  assertEquals(all, snapshot);
  assertEquals(config.github?.classification, "INTERNAL");
});

Deno.test("integration reload: a running call finishes on its executor; the next call uses the rebuilt one; unchanged integrations are not rebuilt", async () => {
  const config = configWith({ notion: { label: "v1" }, x: { label: "x1" } });
  const builds: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => release = resolve);
  const builder =
    (name: "notion" | "x") => (c: Readonly<TriggerFishConfig>) => {
      const label = String((c[name] as { label?: string })?.label);
      builds.push(`${name}:${label}`);
      return Promise.resolve(async () => {
        if (label === "v1") await gate;
        return label;
      });
    };
  const notion = await createReloadableExecutor(
    "notion",
    config,
    builder("notion"),
  );
  const x = await createReloadableExecutor("x", config, builder("x"));
  subscribeIntegrationExecutors(config, [
    { name: "notion", select: (c) => c.notion, executor: notion },
    { name: "x", select: (c) => c.x, executor: x },
  ]);
  const running = notion.executor("notion_search", {});
  const { log } = recordingLog();
  await publishConfig(
    config,
    configWith({ notion: { label: "v2" }, x: { label: "x1" } }),
    { log },
  );
  assertEquals(await notion.executor("notion_search", {}), "v2");
  release();
  assertEquals(await running, "v1");
  assertEquals(builds, ["notion:v1", "x:x1", "notion:v2"]);
});

Deno.test("integration reload: a failed rebuild leaves the integration unavailable instead of running the old config", async () => {
  const config = configWith({ caldav: { label: "a" } });
  let fail = false;
  const caldav = await createReloadableExecutor("caldav", config, () => {
    if (fail) return Promise.reject(new Error("caldav rebuild failed"));
    return Promise.resolve(() => Promise.resolve("old"));
  });
  subscribeIntegrationExecutors(config, [
    { name: "caldav", select: (c) => c.caldav, executor: caldav },
  ]);
  fail = true;
  const { log } = recordingLog();
  await publishConfig(config, configWith({ caldav: { label: "b" } }), { log });
  assertEquals(await caldav.executor("caldav_list", {}), null);
});

Deno.test("integration reload: a GitHub repo override applies to the next command", async () => {
  const config = configWith({
    github: { classification_overrides: { "o/r": "INTERNAL" } },
  });
  subscribeRepoClassificationOverrides(config);
  const classify = createLiveRepoClassifier(config);
  assertEquals(classify("o/r"), "INTERNAL");
  const { log, warnings } = recordingLog();
  await publishConfig(
    config,
    configWith({
      github: { classification_overrides: { "o/r": "RESTRICTED" } },
    }),
    { log },
  );
  assertEquals(classify("o/r"), "RESTRICTED");
  assertEquals(warnings.length, 0);
});

Deno.test("integration reload: an invalid GitHub repo override is rejected", async () => {
  const config = configWith({
    github: { classification_overrides: { "o/r": "INTERNAL" } },
  });
  liveMaps(config);
  const classify = createLiveRepoClassifier(config);
  const { log } = recordingLog();
  await assertRejects(() =>
    publishConfig(
      config,
      configWith({ github: { classification_overrides: { "o/r": "NONE" } } }),
      { log },
    )
  );
  assertEquals(classify("o/r"), "INTERNAL");
});

Deno.test("integration reload: availability follows the live integration config", async () => {
  const config = configWith({});
  const availability = { ...NO_SERVICES_AVAILABLE };
  subscribeIntegrationAvailability(
    config,
    availability,
    (next) =>
      Promise.resolve({
        ...NO_SERVICES_AVAILABLE,
        caldav: next.caldav?.enabled === true,
        signal: true,
      }),
  );
  const { log } = recordingLog();
  await publishConfig(config, configWith({ caldav: { enabled: true } }), {
    log,
  });
  assertEquals(availability.caldav, true);
  // Channel availability is owned elsewhere and is not rewritten here.
  assertEquals(availability.signal, false);
});
