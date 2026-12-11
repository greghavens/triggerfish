/**
 * Live reload of the sections whose services used to be built once at
 * startup: sentinel, scheduler, agent_recovery, delegated_goal_completion,
 * operator_workflows, coding_projects and owner_context_compaction.
 *
 * Each section: a change applies to the next read (turn, job, worker), a
 * value already read is unaffected, an invalid change rejects the whole
 * file (WARN naming the section and reason), and unchanged sections keep the
 * very same objects.
 */

import {
  assert,
  assertEquals,
  assertNotStrictEquals,
  assertRejects,
  assertStrictEquals,
  assertThrows,
} from "@std/assert";
import { join } from "@std/path";
import { stringify } from "@std/yaml";
import type { TriggerFishConfig } from "../../src/core/config_types.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createPluginRegistry } from "../../src/plugin/registry.ts";
import { startGatewayConfigReload } from "../../src/gateway/startup/services/config_reload.ts";
import { createLogger, type Logger } from "../../src/core/logger/mod.ts";
import { createMemorySecretStore } from "../../src/core/secrets/backends/memory_store.ts";
import {
  createLiveCodingProjects,
  createLiveDelegatedGoals,
  createLiveEvidenceSources,
  createLiveOperatorWorkflows,
  createLiveOwnerContextCompaction,
  createLiveOwnerRecovery,
  createLiveSection,
  createLiveSentinelSettings,
  gatePlannerOnModelAccess,
  liveConfigRegistry,
  type LiveSection,
  refuseWorkersWithoutModelAccess,
  sentinelSettingReaders,
} from "../../src/gateway/startup/live_config/mod.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";
import { buildModelRegistry } from "../../src/gateway/startup/services/model_registry_build.ts";
import { createSchedulerService } from "../../src/scheduler/service.ts";
import { createCronManager } from "../../src/scheduler/cron/cron.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createLiveScheduler } from "../../src/gateway/startup/live_config/scheduler/mod.ts";
import type { SchedulerServiceConfig } from "../../src/scheduler/service_types.ts";

interface Captured {
  readonly log: Logger;
  readonly warnings: { message: string; fields: Record<string, unknown> }[];
}

function capturingLog(): Captured {
  const warnings: Captured["warnings"] = [];
  return {
    warnings,
    log: {
      ...createLogger("live-config-test"),
      warn: (message: string, fields?: unknown) =>
        void warnings.push({
          message,
          fields: (fields ?? {}) as Record<string, unknown>,
        }),
    },
  };
}

function baseConfig(extra: Partial<TriggerFishConfig> = {}): TriggerFishConfig {
  return {
    models: {
      primary: { provider: "fixture", model: "m" },
      providers: {
        fixture: {
          model: "m",
          package: "openai-compatible",
          settings: { baseURL: "http://127.0.0.1:9/v1" },
        },
      },
    },
    channels: {},
    classification: { mode: "personal" },
    ...extra,
  } as TriggerFishConfig;
}

function withKey(
  config: TriggerFishConfig,
  key: string,
  value: unknown,
): TriggerFishConfig {
  return { ...config, [key]: value } as TriggerFishConfig;
}

/**
 * Publish `next` to a fresh live config holding `active`, with only
 * `section` subscribed. Returns what happened to the section's value.
 */
async function publishTo<T>(
  captured: Captured,
  section: LiveSection<T>,
  active: TriggerFishConfig,
  next: TriggerFishConfig,
): Promise<"applied" | "unchanged" | "rejected"> {
  const live = { ...active };
  liveConfigRegistry(live).track(section);
  const before = section.current();
  try {
    await publishConfig(live, next, { log: captured.log });
  } catch {
    return "rejected";
  }
  return section.current() === before ? "unchanged" : "applied";
}

function assertRejected(captured: Captured, section: string) {
  const warning = captured.warnings.find(({ fields }) =>
    fields.section === section
  );
  assert(warning, `expected a WARN naming ${section}`);
  assert(typeof warning.fields.reason === "string" && warning.fields.reason);
}

Deno.test("live section: next read gets the change, a held value is unaffected", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ owner_context_compaction: false });
  const section = createLiveOwnerContextCompaction(initial, captured.log);
  const inFlight = section.current();
  const outcome = await publishTo(
    captured,
    section,
    initial,
    withKey(initial, "owner_context_compaction", true),
  );
  assertEquals(outcome, "applied");
  assertEquals(inFlight, false);
  assertEquals(section.current(), true);
});

Deno.test("owner_context_compaction: invalid value rejected with WARN, running value kept", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ owner_context_compaction: true });
  const section = createLiveOwnerContextCompaction(initial, captured.log);
  const outcome = await publishTo(
    captured,
    section,
    initial,
    withKey(initial, "owner_context_compaction", "yes"),
  );
  assertEquals(outcome, "rejected");
  assertEquals(section.current(), true);
  assertRejected(captured, "owner_context_compaction");
});

Deno.test("live section: an unrelated change keeps the identical value", async () => {
  const captured = capturingLog();
  const initial = baseConfig();
  let builds = 0;
  const section = createLiveSection({
    name: "fixture",
    keys: ["sentinel"],
    initial,
    build: () => ({ grant: ++builds }),
    log: captured.log,
  });
  const before = section.current();
  const outcome = await publishTo(
    captured,
    section,
    initial,
    withKey(initial, "coding_projects", {}),
  );
  assertEquals(outcome, "unchanged");
  assertStrictEquals(section.current(), before);
  assertEquals(builds, 1);
});

Deno.test("coding_projects: next action reads the new map; invalid map rejected", async () => {
  const captured = capturingLog();
  const initial = baseConfig();
  const section = createLiveCodingProjects(initial, captured.log);
  const first = section.current();
  assertEquals(first, {});
  const project = { repository: "/srv/app", classification: "INTERNAL" };
  const next = withKey(initial, "coding_projects", { app: project });
  assertEquals(await publishTo(captured, section, initial, next), "applied");
  assertEquals(first, {});
  assertEquals(Object.keys(section.current()), ["app"]);
  const bad = withKey(next, "coding_projects", {
    app: { repository: "relative", classification: "INTERNAL" },
  });
  assertEquals(await publishTo(captured, section, next, bad), "rejected");
  assertEquals(Object.keys(section.current()), ["app"]);
  assertRejected(captured, "coding_projects");
});

function fakeWorkflows(options: { reject: boolean } = { reject: false }) {
  const calls: string[] = [];
  let plans: readonly unknown[] = [];
  return {
    calls,
    plans: () => plans,
    workflows: {
      stagePlans(next: readonly unknown[]) {
        if (options.reject) throw new Error("Workflow plan fixture rejected");
        return {
          commit() {
            calls.push("commit");
            plans = next;
          },
        };
      },
      startGoalEnrollmentMonitor() {
        calls.push("monitor");
        return { stop: () => calls.push("stop") };
      },
      recoverWaiting() {
        calls.push("recover");
      },
    },
  };
}

Deno.test("operator_workflows: change re-admits plans and restarts monitor; invalid keeps plans", async () => {
  const captured = capturingLog();
  const initial = baseConfig();
  const fake = fakeWorkflows();
  const monitor = { stop: () => fake.calls.push("initial-stop") };
  const section = createLiveOperatorWorkflows(initial, captured.log, {
    workflows: fake.workflows as never,
    monitor,
  });
  const plan = { id: "deploy" };
  const next = withKey(initial, "operator_workflows", [plan]);
  assertEquals(await publishTo(captured, section, initial, next), "applied");
  assertEquals(fake.calls, ["commit", "initial-stop", "monitor", "recover"]);
  assertEquals(fake.plans(), [plan]);

  const rejectOptions = { reject: false };
  const rejecting = fakeWorkflows(rejectOptions);
  const guarded = createLiveOperatorWorkflows(initial, captured.log, {
    workflows: rejecting.workflows as never,
  });
  rejectOptions.reject = true;
  assertEquals(await publishTo(captured, guarded, initial, next), "rejected");
  assertEquals(rejecting.calls, []);
  assertRejected(captured, "operator_workflows");
});

Deno.test("sentinel: model access, worker limit and admission follow the reload", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ sentinel: { allow_model_access: false } });
  const registry = buildModelRegistry(Deno.cwd(), initial.models);
  const section = createLiveSentinelSettings(initial, captured.log, registry);
  const readers = sentinelSettingReaders(section);
  assertEquals(readers.workerLimit(), 2);
  assertEquals(readers.admissionLimit(), undefined);
  const createWorker = refuseWorkersWithoutModelAccess(
    () => "worker",
    readers.modelAccess,
  );
  assertThrows(() => createWorker(), Error, "model access is disabled");
  const next = withKey(initial, "sentinel", {
    allow_model_access: true,
    model_worker_limit: 4,
    assessment_concurrency: 3,
  });
  assertEquals(await publishTo(captured, section, initial, next), "applied");
  assertEquals(createWorker(), "worker");
  assertEquals(readers.workerLimit(), 4);
  assertEquals(readers.admissionLimit(), 3);
});

Deno.test("sentinel: readers switch at the next read; in-flight planner is not stopped", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ sentinel: { allow_model_access: true } });
  const registry = buildModelRegistry(Deno.cwd(), initial.models);
  const section = createLiveSentinelSettings(initial, captured.log, registry);
  const readers = sentinelSettingReaders(section);
  const startedWith = readers.current();
  let inFlight = true;
  const events: string[] = [];
  const planner = gatePlannerOnModelAccess(
    {
      advance: () => events.push("advance"),
      hasInFlightWork: () => inFlight,
      stop: () => events.push("stop"),
    },
    readers.modelAccess,
    "/fixture",
  );
  planner.advance({});
  const next = withKey(initial, "sentinel", {
    allow_model_access: false,
    model_worker_limit: 5,
  });
  assertEquals(await publishTo(captured, section, initial, next), "applied");
  assertEquals(startedWith.settings.allow_model_access, true);
  assertEquals(readers.modelAccess(), false);
  assertEquals(readers.workerLimit(), 5);
  planner.advance({});
  assertEquals(events, ["advance"], "in-flight planner work is not stopped");
  inFlight = false;
  planner.advance({});
  assertEquals(events, ["advance", "stop"]);
});

Deno.test("sentinel: invalid section rejected with WARN and the running settings kept", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ sentinel: { allow_model_access: true } });
  const registry = buildModelRegistry(Deno.cwd(), initial.models);
  const section = createLiveSentinelSettings(initial, captured.log, registry);
  const before = section.current();
  const outcome = await publishTo(
    captured,
    section,
    initial,
    withKey(initial, "sentinel", { model_worker_limit: "many" }),
  );
  assertEquals(outcome, "rejected");
  assertStrictEquals(section.current(), before);
  assertRejected(captured, "sentinel");
});

Deno.test("evidence sources: unrelated reload keeps every grant object identical", async () => {
  const captured = capturingLog();
  const initial = baseConfig({ sentinel: {} });
  const keychain = createMemorySecretStore();
  const section = createLiveEvidenceSources(initial, captured.log, {
    baseDir: Deno.cwd(),
    keychain,
    openKeychain: () => keychain,
  });
  const before = section.current();
  assertEquals(
    await publishTo(
      captured,
      section,
      initial,
      withKey(initial, "coding_projects", {}),
    ),
    "unchanged",
  );
  assertStrictEquals(section.current(), before);
  assertEquals(
    await publishTo(
      captured,
      section,
      initial,
      withKey(initial, "sentinel", { output_language: "es" }),
    ),
    "applied",
  );
  assertNotStrictEquals(section.current(), before);
});

function ownerRecovery(captured: Captured, config: TriggerFishConfig) {
  const keychain = createMemorySecretStore();
  return createLiveOwnerRecovery(config, captured.log, {
    baseDir: Deno.cwd(),
    keychain,
    openKeychain: () => keychain,
    ownerTaint: () => "PUBLIC",
  });
}

Deno.test("agent_recovery: next recovery uses the rebuilt executors; invalid rejected", async () => {
  const captured = capturingLog();
  const initial = baseConfig();
  const section = ownerRecovery(captured, initial);
  const before = section.current();
  const next = withKey(initial, "agent_recovery", { owner_checklists: true });
  assertEquals(await publishTo(captured, section, initial, next), "applied");
  assertEquals(before.config.agent_recovery, undefined);
  assertEquals(section.current().config.agent_recovery, {
    owner_checklists: true,
  });
  const applied = section.current();
  const bad = withKey(next, "agent_recovery", { github_repositories: [] });
  assertEquals(await publishTo(captured, section, next, bad), "rejected");
  assertStrictEquals(section.current(), applied);
  assertRejected(captured, "agent_recovery");
});

Deno.test("delegated_goal_completion: valid change applies; duplicate scopes rejected", async () => {
  const captured = capturingLog();
  const initial = baseConfig();
  const keychain = createMemorySecretStore();
  const section = createLiveDelegatedGoals(initial, captured.log, {
    baseDir: Deno.cwd(),
    keychain,
  });
  assertEquals(section.current(), undefined);
  const goal = { scope: "fixture", goal: "Ship", criteria: [] };
  const bad = withKey(initial, "delegated_goal_completion", [goal, goal]);
  assertEquals(await publishTo(captured, section, initial, bad), "rejected");
  assertEquals(section.current(), undefined);
  assertRejected(captured, "delegated_goal_completion");
  const empty = withKey(initial, "delegated_goal_completion", []);
  // An empty list builds no controller, so the value stays undefined.
  assertEquals(await publishTo(captured, section, initial, empty), "unchanged");
  assertEquals(section.snapshot().delegated_goal_completion, []);
});

function schedulerConfig(intervalMinutes: number): SchedulerServiceConfig {
  return {
    orchestratorFactory: {} as never,
    triggerMdPath: "/nonexistent/TRIGGER.md",
    trigger: {
      enabled: false,
      intervalMinutes,
      classificationCeiling: "INTERNAL",
    },
    webhooks: { enabled: false, sources: {} },
  } as SchedulerServiceConfig;
}

Deno.test("scheduler: reconfigure swaps the config for the next job without restart", () => {
  const service = createSchedulerService(schedulerConfig(30));
  assertEquals(service.currentTriggerConfig?.().intervalMinutes, 30);
  const before = service.currentTriggerConfig?.();
  service.reconfigure?.(schedulerConfig(5));
  assertEquals(before?.intervalMinutes, 30, "a read config is not mutated");
  assertEquals(service.currentTriggerConfig?.().intervalMinutes, 5);
  service.stop();
});

Deno.test("config bus: one rejected section rejects the whole file; nothing applies", async () => {
  const captured = capturingLog();
  const active = baseConfig({ sentinel: { allow_model_access: false } });
  const registry = liveConfigRegistry(active);
  const sentinel = registry.track(
    createLiveSentinelSettings(
      active,
      captured.log,
      buildModelRegistry(Deno.cwd(), active.models),
    ),
  );
  const compaction = registry.track(
    createLiveOwnerContextCompaction(active, captured.log),
  );
  const before = sentinel.current();
  const compactionBefore = compaction.current();
  const candidate = {
    ...active,
    sentinel: { model_worker_limit: "many" },
    owner_context_compaction: true,
    logging: { level: "verbose" },
  } as unknown as TriggerFishConfig;
  await assertRejects(() =>
    publishConfig(active, candidate, { log: captured.log })
  );
  assertRejected(captured, "sentinel");
  assertEquals(compaction.current(), compactionBefore);
  assertStrictEquals(sentinel.current(), before);
  assertEquals(active.owner_context_compaction, undefined);
  assertEquals(active.logging, undefined);
  assertEquals(active.sentinel, { allow_model_access: false });
});

Deno.test("scheduler section: next job uses the new trigger settings; invalid rejected", async () => {
  const dir = await Deno.makeTempDir();
  const captured = capturingLog();
  const initial = baseConfig({
    scheduler: { trigger: { enabled: false, interval_minutes: 30 } },
  } as Partial<TriggerFishConfig>);
  const section = createLiveScheduler(initial, captured.log, {
    baseDir: dir,
    storage: createMemoryStorage(),
    cronManager: createCronManager(),
    factory: () => ({}) as never,
    wiring: {},
  });
  const service = createSchedulerService(section.current().service);
  section.bind(service);
  try {
    const inFlight = section.current().service;
    const next = withKey(initial, "scheduler", {
      trigger: { enabled: false, interval_minutes: 5 },
    });
    assertEquals(await publishTo(captured, section, initial, next), "applied");
    assertEquals(inFlight.trigger.intervalMinutes, 30);
    assertEquals(service.currentTriggerConfig?.().intervalMinutes, 5);
    const applied = section.current();
    const bad = withKey(next, "agent_recovery", {
      scheduler: true,
      github_repositories: [],
    });
    assertEquals(await publishTo(captured, section, next, bad), "rejected");
    assertStrictEquals(section.current(), applied);
    assertEquals(service.currentTriggerConfig?.().intervalMinutes, 5);
    assertRejected(captured, "scheduler");
  } finally {
    service.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 8_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for reload");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function writeYaml(path: string, config: TriggerFishConfig) {
  const staged = path + ".staged";
  await Deno.writeTextFile(staged, stringify(config), { mode: 0o600 });
  await Deno.rename(staged, path);
}

function ownerState() {
  return {
    session: createSession({
      userId: "owner" as UserId,
      channelId: "test" as ChannelId,
    }),
    activeSecretPrompt: () => Promise.resolve(null),
    activeCredentialPrompt: () => Promise.resolve(null),
    activeConfirmPrompt: () => Promise.resolve(false),
  };
}

Deno.test("YAML reload: a file with one invalid section is rejected whole and the previous YAML restored", async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, "triggerfish.yaml");
  const initial = baseConfig({ sentinel: { allow_model_access: false } });
  const config = structuredClone(initial);
  const captured = capturingLog();
  const errors: string[] = [];
  const registry = liveConfigRegistry(config);
  const providers = buildModelRegistry(dir, config.models);
  const sentinel = sentinelSettingReaders(
    registry.track(createLiveSentinelSettings(config, captured.log, providers)),
  );
  const compaction = registry.track(
    createLiveOwnerContextCompaction(config, captured.log),
  );
  await Deno.writeTextFile(path, stringify(initial), { mode: 0o600 });
  const stop = startGatewayConfigReload({
    baseDir: dir,
    config,
    configSource: stringify(initial),
    log: { ...captured.log, error: (message) => void errors.push(message) },
  }, {
    registry: providers,
    pluginRegistry: createPluginRegistry(),
    toolClassifications: new Map(),
    integrationClassifications: new Map(),
    serviceAvailability: {} as never,
    keychain: createMemorySecretStore(),
    state: ownerState(),
  });
  try {
    const live = {
      ...initial,
      sentinel: { allow_model_access: true, model_worker_limit: 3 },
      owner_context_compaction: true,
    } as TriggerFishConfig;
    await writeYaml(path, live);
    await until(() => compaction.current() && sentinel.modelAccess());
    assertEquals(sentinel.workerLimit(), 3);
    const settingsBefore = sentinel.current();
    const liveSource = await Deno.readTextFile(path);

    const invalid = {
      ...live,
      sentinel: { allow_model_access: false },
      owner_context_compaction: "yes",
      debug: true,
    } as unknown as TriggerFishConfig;
    await writeYaml(path, invalid);
    await until(() =>
      errors.some((message) => message.includes("previous YAML was restored"))
    );
    assertRejected(captured, "owner_context_compaction");
    assertEquals(await Deno.readTextFile(path), liveSource);
    assertEquals(config.debug, undefined, "no other section applied");
    assertEquals(config.owner_context_compaction, true);
    assertEquals(config.sentinel, live.sentinel);
    assertStrictEquals(sentinel.current(), settingsBefore);
    assertEquals(sentinel.modelAccess(), true);
    assertEquals(compaction.current(), true);
  } finally {
    stop();
    await Deno.remove(dir, { recursive: true });
  }
});
