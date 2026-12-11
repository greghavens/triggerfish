/**
 * Filesystem path classification and tool floor overrides follow the live
 * configuration: a reload applies to the next check, an invalid level is
 * rejected with a WARN and the running values stay.
 */

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { createLiveSecurityConfig } from "../../src/gateway/startup/infra/live_security_config.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";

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
  const infos: string[] = [];
  return {
    warnings,
    infos,
    log: {
      warn: (message: string, fields?: Record<string, unknown>) =>
        warnings.push({ message, fields }),
      info: (message: string) => infos.push(message),
      error: () => {},
    },
  };
}

Deno.test("live filesystem classification: a tightened path and default apply to the next check", async () => {
  const config = configWith({
    filesystem: { default: "INTERNAL", paths: { "/data/**": "INTERNAL" } },
  });
  const { log } = recordingLog();
  const live = createLiveSecurityConfig(config, log);
  // A check already decided keeps the value it read.
  const decided = live.fsPathMap.get("/data/**");
  await publishConfig(
    config,
    configWith({
      filesystem: {
        default: "RESTRICTED",
        paths: { "/data/**": "CONFIDENTIAL" },
      },
    }),
    { log },
  );
  assertEquals(decided, "INTERNAL");
  assertEquals(live.fsPathMap.get("/data/**"), "CONFIDENTIAL");
  assertEquals(live.fsDefault(), "RESTRICTED");
});

Deno.test("live filesystem classification: an invalid level is rejected with a WARN and the running map stays", async () => {
  const config = configWith({ filesystem: { paths: { "/a/**": "INTERNAL" } } });
  const { log, warnings } = recordingLog();
  const live = createLiveSecurityConfig(config, log);
  await assertRejects(() =>
    publishConfig(
      config,
      configWith({ filesystem: { paths: { "/a/**": "TOPSECRET" } } }),
      { log },
    )
  );
  assertEquals(warnings[0].fields?.section, "filesystem");
  assertEquals(live.fsPathMap.get("/a/**"), "INTERNAL");
  assertEquals(live.fsDefault(), "CONFIDENTIAL");
});

Deno.test("live filesystem classification: an invalid default is rejected", async () => {
  const config = configWith({ filesystem: { default: "INTERNAL" } });
  const { log } = recordingLog();
  const live = createLiveSecurityConfig(config, log);
  await assertRejects(() =>
    publishConfig(config, configWith({ filesystem: { default: "OPEN" } }), {
      log,
    })
  );
  assertEquals(live.fsDefault(), "INTERNAL");
});

Deno.test("live tool floors: a raised floor blocks the next call; unchanged sections leave the floors alone", async () => {
  const config = configWith({ tools: { floors: { custom_tool: "INTERNAL" } } });
  const { log, infos } = recordingLog();
  const live = createLiveSecurityConfig(config, log);
  assert(live.toolFloorRegistry.canInvoke("custom_tool", "INTERNAL"));
  await publishConfig(
    config,
    configWith({
      tools: { floors: { custom_tool: "INTERNAL" } },
      logging: { level: "verbose" },
    }),
    { log },
  );
  assertFalse(infos.some((m) => m.includes("Tool floor overrides reloaded")));
  await publishConfig(
    config,
    configWith({ tools: { floors: { custom_tool: "CONFIDENTIAL" } } }),
    { log },
  );
  assertFalse(live.toolFloorRegistry.canInvoke("custom_tool", "INTERNAL"));
  assertEquals(live.toolFloorRegistry.getFloor("custom_tool"), "CONFIDENTIAL");
});

Deno.test("live tool floors: an invalid floor is rejected with a WARN and the running floors stay", async () => {
  const config = configWith({ tools: { floors: { custom_tool: "INTERNAL" } } });
  const { log, warnings } = recordingLog();
  const live = createLiveSecurityConfig(config, log);
  await assertRejects(() =>
    publishConfig(
      config,
      configWith({ tools: { floors: { custom_tool: "LOW" } } }),
      { log },
    )
  );
  assertEquals(warnings[0].fields?.section, "tools");
  assertEquals(live.toolFloorRegistry.getFloor("custom_tool"), "INTERNAL");
});
