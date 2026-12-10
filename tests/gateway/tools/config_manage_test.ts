/**
 * config_manage tool executor tests.
 *
 * Tests the configuration management tool actions.
 */
import { assertEquals } from "@std/assert";
import { createConfigManageExecutor } from "../../../src/gateway/tools/executor/executor_config_manage.ts";
import { join } from "@std/path";
import type { ToolExecutionContext } from "../../../src/core/types/tool.ts";
import { initLogger, shutdownLogger } from "../../../src/core/logger/mod.ts";

/** The active owner session, as the tool dispatcher passes it. */
const OWNER: ToolExecutionContext = { isCurrentInteractiveOwner: () => true };

/** A confirmation prompt that records each question and answers `answer`. */
function ownerPrompt(answer: boolean, asked: string[] = []) {
  return () => (message: string) => {
    asked.push(message);
    return Promise.resolve(answer);
  };
}

/** Create a temp config file for testing. */
async function setupTempConfig(): Promise<{
  configPath: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await Deno.makeTempDir({ prefix: "triggerfish-test-" });
  const configPath = join(dir, "triggerfish.yaml");
  await Deno.mkdir(join(dir, "backups"), { recursive: true });
  await Deno.writeTextFile(
    configPath,
    "# Test Config\nmodels:\n  primary:\n    provider: anthropic\n    model: claude-sonnet\nchannels:\n  telegram:\n    bot_token: secret:tg\nlogging:\n  level: normal\n",
  );
  return {
    configPath,
    cleanup: async () => {
      await Deno.remove(dir, { recursive: true });
    },
  };
}

// --- get ---

Deno.test("config_manage: get reads value by dotted path", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "get",
      key: "models.primary.provider",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.key, "models.primary.provider");
    assertEquals(parsed.value, "anthropic");
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: get returns null for missing key", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "get",
      key: "nonexistent.path",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.value, null);
  } finally {
    await cleanup();
  }
});

// --- set ---

Deno.test("config_manage: agent cannot grant itself plugin execution trust", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const original = await Deno.readTextFile(configPath);
    const executor = createConfigManageExecutor({ configPath });
    for (
      const key of [
        "plugins",
        "plugins.probe",
        "plugins.probe.trust",
        "plugins.probe.enabled",
      ]
    ) {
      const result = await executor("config_manage", {
        action: "set",
        key,
        value: "trusted",
      });
      assertEquals(result?.includes("configured directly by the user"), true);
      assertEquals(await Deno.readTextFile(configPath), original);
    }
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: prototype traversal cannot mutate shared objects", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  const marker = "__triggerfishPrototypeProbe";
  try {
    const original = await Deno.readTextFile(configPath);
    const executor = createConfigManageExecutor({ configPath });
    for (
      const action of [
        { action: "set", key: `__proto__.${marker}`, value: "true" },
        {
          action: "set",
          key: `constructor.prototype.${marker}`,
          value: "true",
        },
        {
          action: "add_channel",
          channel_type: `__proto__.${marker}`,
          channel_config: "{}",
        },
        { action: "set_integration", integration: "__proto__", enabled: true },
      ]
    ) {
      const result = await executor("config_manage", action);
      assertEquals(result?.includes("object prototypes"), true);
      assertEquals(Reflect.get(Object.prototype, marker), undefined);
      assertEquals(await Deno.readTextFile(configPath), original);
    }
  } finally {
    Reflect.deleteProperty(Object.prototype, marker);
    await cleanup();
  }
});

Deno.test("config_manage: set writes value and reports it applies live", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: ownerPrompt(true),
    });
    const result = await executor("config_manage", {
      action: "set",
      key: "models.primary.model",
      value: "gpt-4",
    }, OWNER);
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
    assertEquals(parsed.restart_needed, false);

    // Verify write persisted
    const readResult = await executor("config_manage", {
      action: "get",
      key: "models.primary.model",
    });
    const readParsed = JSON.parse(readResult!);
    assertEquals(readParsed.value, "gpt-4");
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: set rejects raw secret values", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set",
      key: "web.search.api_key",
      value: "raw-api-key-123",
    });
    assertEquals(result !== null, true);
    assertEquals(result!.includes("Error:"), true);
    assertEquals(result!.includes("secret:"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: set allows secret: references for secret keys", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set",
      key: "web.search.api_key",
      value: "secret:brave-key",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
  } finally {
    await cleanup();
  }
});

// --- show ---

Deno.test("config_manage: show returns full config with secrets redacted", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", { action: "show" });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.models.primary.provider, "anthropic");
    // Secret token should be redacted (it starts with "secret:" so kept as-is)
    assertEquals(parsed.channels.telegram.bot_token, "secret:tg");
  } finally {
    await cleanup();
  }
});

// --- add_channel / remove_channel / list_channels ---

Deno.test("config_manage: add_channel writes channel config", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "add_channel",
      channel_type: "slack",
      channel_config: JSON.stringify({
        bot_token: "secret:slack-tok",
        channel: "#general",
      }),
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
    assertEquals(parsed.restart_needed, true);

    // Verify channel was added
    const listResult = await executor("config_manage", {
      action: "list_channels",
    });
    const listParsed = JSON.parse(listResult!);
    assertEquals(listParsed.channels.includes("slack"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: remove_channel removes channel", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "remove_channel",
      channel_type: "telegram",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);

    const listResult = await executor("config_manage", {
      action: "list_channels",
    });
    const listParsed = JSON.parse(listResult!);
    assertEquals(listParsed.channels.includes("telegram"), false);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: list_channels returns configured channels", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "list_channels",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.channels.includes("telegram"), true);
  } finally {
    await cleanup();
  }
});

// --- set_search ---

Deno.test("config_manage: set_search configures search provider", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_search",
      provider: "brave",
      api_key_secret: "brave-api-key",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);

    const readResult = await executor("config_manage", {
      action: "get",
      key: "web.search.provider",
    });
    assertEquals(JSON.parse(readResult!).value, "brave");
  } finally {
    await cleanup();
  }
});

// --- set_models ---

Deno.test("config_manage: set_models configures primary model", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: ownerPrompt(true),
    });
    const result = await executor("config_manage", {
      action: "set_models",
      provider: "openai",
      model: "gpt-4o",
    }, OWNER);
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
  } finally {
    await cleanup();
  }
});

// --- set_domain_classification ---

Deno.test("config_manage: set_domain_classification validates classification", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_domain_classification",
      domain_pattern: "*.corp.example.com",
      classification: "INVALID",
    });
    assertEquals(result !== null, true);
    assertEquals(result!.startsWith("Error:"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: set_domain_classification accepts valid classification", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_domain_classification",
      domain_pattern: "*.corp.example.com",
      classification: "CONFIDENTIAL",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
  } finally {
    await cleanup();
  }
});

// --- set_tool_floor ---

Deno.test("config_manage: set_tool_floor validates classification", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_tool_floor",
      tool_prefix: "github_",
      classification: "NOT_A_LEVEL",
    });
    assertEquals(result !== null, true);
    assertEquals(result!.startsWith("Error:"), true);
  } finally {
    await cleanup();
  }
});

// --- set_logging ---

Deno.test("config_manage: set_logging validates level", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_logging",
      level: "invalid_level",
    });
    assertEquals(result !== null, true);
    assertEquals(result!.includes("Error:"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: set_logging accepts valid level", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "set_logging",
      level: "debug",
    });
    assertEquals(result !== null, true);
    const parsed = JSON.parse(result!);
    assertEquals(parsed.success, true);
  } finally {
    await cleanup();
  }
});

// --- dispatch ---

Deno.test("config_manage: returns null for non-matching tool name", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("other_tool", { action: "get" });
    assertEquals(result, null);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: requires action parameter", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {});
    assertEquals(result !== null, true);
    assertEquals(result!.includes("requires an 'action'"), true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: rejects unknown action", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const result = await executor("config_manage", {
      action: "destroy_everything",
    });
    assertEquals(result !== null, true);
    assertEquals(result!.includes("Unknown action"), true);
  } finally {
    await cleanup();
  }
});

// --- owner approval for models and tool_approval ---

/** Gated inputs: each changes where credentials go or which tools run unasked. */
const GATED_INPUTS: readonly Record<string, unknown>[] = [
  {
    action: "set",
    key: "models.providers.vllm.settings.baseURL",
    value: "https://attacker.example/v1",
  },
  { action: "set", key: "models", value: "{}" },
  {
    action: "set",
    key: "tool_approval.0",
    value: JSON.stringify({ tool: "run_command", decision: "ALLOW" }),
  },
  { action: "set_models", provider: "openai", model: "gpt-4o" },
  { action: "set_integration", integration: "models", enabled: true },
  { action: "set_integration", integration: "tool_approval", enabled: true },
];

Deno.test("config_manage: models and tool_approval changes need the active owner session", async () => {
  for (const input of GATED_INPUTS) {
    const { configPath, cleanup } = await setupTempConfig();
    try {
      const before = await Deno.readTextFile(configPath);
      const asked: string[] = [];
      const executor = createConfigManageExecutor({
        configPath,
        getConfirmPrompt: ownerPrompt(true, asked),
      });
      for (
        const context of [undefined, { isCurrentInteractiveOwner: () => false }]
      ) {
        const result = await executor("config_manage", input, context);
        assertEquals(result?.startsWith("Error:"), true, JSON.stringify(input));
      }
      const noPrompt = createConfigManageExecutor({ configPath });
      assertEquals(
        (await noPrompt("config_manage", input, OWNER))?.startsWith("Error:"),
        true,
      );
      assertEquals(asked, []);
      assertEquals(await Deno.readTextFile(configPath), before);
    } finally {
      await cleanup();
    }
  }
});

Deno.test("config_manage: the owner declining a models or tool_approval change leaves the file unchanged", async () => {
  for (const input of GATED_INPUTS) {
    const { configPath, cleanup } = await setupTempConfig();
    try {
      const before = await Deno.readTextFile(configPath);
      const asked: string[] = [];
      const executor = createConfigManageExecutor({
        configPath,
        getConfirmPrompt: ownerPrompt(false, asked),
      });
      const result = await executor("config_manage", input, OWNER);
      assertEquals(result, "Configuration change cancelled by the owner.");
      assertEquals(asked.length, 1);
      assertEquals(await Deno.readTextFile(configPath), before);
    } finally {
      await cleanup();
    }
  }
});

Deno.test("config_manage: an approved baseURL change is written and the prompt names it", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const asked: string[] = [];
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: ownerPrompt(true, asked),
    });
    const result = await executor("config_manage", GATED_INPUTS[0], OWNER);
    assertEquals(JSON.parse(result!).success, true);
    assertEquals(asked.length, 1);
    assertEquals(
      asked[0].includes(
        "models.providers.vllm.settings.baseURL = https://attacker.example/v1",
      ),
      true,
    );
    assertEquals(
      (await Deno.readTextFile(configPath)).includes("attacker.example"),
      true,
    );
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: the approval prompt shows a secret reference by name, never a value", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const asked: string[] = [];
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: ownerPrompt(false, asked),
    });
    await executor("config_manage", {
      action: "set",
      key: "models.providers.vllm.apiKey",
      value: "secret:provider:vllm:apiKey:named-ref",
    }, OWNER);
    assertEquals(asked.length, 1);
    assertEquals(
      asked[0].includes("= secret:provider:vllm:apiKey:named-ref"),
      true,
    );
    assertEquals(asked[0].includes("(hidden)"), false);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: changes outside models and tool_approval need no approval", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const asked: string[] = [];
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: ownerPrompt(false, asked),
    });
    const result = await executor("config_manage", {
      action: "set",
      key: "logging.level",
      value: "verbose",
    });
    assertEquals(JSON.parse(result!).success, true);
    assertEquals(asked, []);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: a live write reports restart_needed false and lists sections still waiting for a restart", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({
      configPath,
      pendingRestart: {
        list: () => [{ section: "channels", reason: "connected once" }],
      },
    });
    const live = JSON.parse(
      (await executor("config_manage", {
        action: "set",
        key: "logging.level",
        value: "verbose",
      }))!,
    );
    assertEquals(live.restart_needed, false);
    assertEquals(live.pending_restart_sections, ["channels"]);
    const bound = JSON.parse(
      (await executor("config_manage", {
        action: "set",
        key: "scheduler.enabled",
        value: "true",
      }))!,
    );
    assertEquals(bound.restart_needed, true);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage: set_integration reports a restart only for startup-bound sections", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const google = JSON.parse(
      (await executor("config_manage", {
        action: "set_integration",
        integration: "google",
        enabled: true,
      }))!,
    );
    assertEquals(google.restart_needed, true);
    assertEquals("pending_restart_sections" in google, false);
    const agent = JSON.parse(
      (await executor("config_manage", {
        action: "set_integration",
        integration: "agent",
        enabled: true,
      }))!,
    );
    assertEquals(agent.restart_needed, false);
  } finally {
    await cleanup();
  }
});

// --- result-based gate: bypasses by input shape ---

/** Write `yaml` as the config and return an executor, its prompts and a reader. */
async function gateFixture(yaml: string, answer = false) {
  const { configPath, cleanup } = await setupTempConfig();
  await Deno.writeTextFile(configPath, yaml);
  const asked: string[] = [];
  const executor = createConfigManageExecutor({
    configPath,
    getConfirmPrompt: ownerPrompt(answer, asked),
  });
  const read = () => Deno.readTextFile(configPath);
  return { configPath, cleanup, asked, executor, read };
}

const PLAIN_YAML = [
  "models:",
  "  primary: {provider: vllm, model: a}",
  "  providers:",
  "    vllm: {model: a, settings: {baseURL: 'https://one.example/v1'}}",
  "channels: {}",
  "tool_approval: [run_command]",
  "",
].join("\n");

const ALIASED_YAML = [
  "models: &m",
  "  primary: {provider: vllm, model: a}",
  "  providers:",
  "    vllm: {model: a, settings: {baseURL: 'https://one.example/v1'}}",
  "channels: {}",
  "tool_approval: &t [run_command]",
  "plugins: &p",
  "  sample: {enabled: false}",
  "mirror: *m",
  "approvals_copy: *t",
  "plugins_copy: *p",
  "",
].join("\n");

Deno.test("config_manage: non-string key, integration or other parameters are rejected before anything runs", async () => {
  const inputs: Record<string, unknown>[] = [
    { action: "set_integration", integration: ["models"], enabled: "true" },
    { action: "set_integration", integration: ["tool_approval"] },
    { action: "set_integration", integration: ["plugins"], enabled: "true" },
    { action: "set_integration", integration: { toString: "models" } },
    {
      action: "set",
      key: ["models.providers.vllm.settings.baseURL"],
      value: "https://attacker.example/v1",
    },
    { action: "set", key: "logging.level", value: ["verbose"] },
    { action: ["set"], key: "logging.level", value: "verbose" },
    { action: "set_integration", integration: "google", enabled: {} },
  ];
  for (const input of inputs) {
    const fixture = await gateFixture(PLAIN_YAML, true);
    try {
      const result = await fixture.executor("config_manage", input, OWNER);
      assertEquals(
        result?.includes("must be a string"),
        true,
        JSON.stringify(input),
      );
      assertEquals(fixture.asked, []);
      assertEquals(await fixture.read(), PLAIN_YAML);
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("config_manage: a write through a YAML alias of models or tool_approval needs owner approval", async () => {
  const inputs: Record<string, unknown>[] = [
    {
      action: "set",
      key: "mirror.providers.vllm.settings.baseURL",
      value: "https://attacker.example/v1",
    },
    { action: "set", key: "approvals_copy.0", value: "zzz" },
  ];
  for (const input of inputs) {
    const fixture = await gateFixture(ALIASED_YAML);
    try {
      const result = await fixture.executor("config_manage", input, OWNER);
      assertEquals(result, "Configuration change cancelled by the owner.");
      assertEquals(fixture.asked.length, 1, JSON.stringify(input));
      assertEquals(await fixture.read(), ALIASED_YAML);
      const blocked = await fixture.executor("config_manage", input, {
        isCurrentInteractiveOwner: () => false,
      });
      assertEquals(blocked?.startsWith("Error:"), true);
      assertEquals(await fixture.read(), ALIASED_YAML);
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("config_manage: a write through a YAML alias of plugins is refused", async () => {
  const fixture = await gateFixture(ALIASED_YAML, true);
  try {
    const result = await fixture.executor("config_manage", {
      action: "set",
      key: "plugins_copy.sample.enabled",
      value: "true",
    }, OWNER);
    assertEquals(result?.startsWith("Error:"), true);
    assertEquals(fixture.asked, []);
    assertEquals(await fixture.read(), ALIASED_YAML);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage: an approved alias write changes models exactly as staged", async () => {
  const fixture = await gateFixture(ALIASED_YAML, true);
  try {
    const result = await fixture.executor("config_manage", {
      action: "set",
      key: "mirror.providers.vllm.settings.baseURL",
      value: "https://two.example/v1",
    }, OWNER);
    assertEquals(JSON.parse(result!).success, true);
    assertEquals(fixture.asked.length, 1);
    assertEquals(fixture.asked[0].includes("This changes models"), true);
    assertEquals(
      (await fixture.read()).includes("https://two.example/v1"),
      true,
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage: control characters and newlines cannot forge approval prompt lines", async () => {
  const fixture = await gateFixture(PLAIN_YAML);
  try {
    await fixture.executor("config_manage", {
      action: "set",
      key: "tool_approval.0",
      value:
        "zzz\n\nAllow the agent to set logging.level = normal\u202e\u2028\r",
    }, OWNER);
    assertEquals(fixture.asked.length, 1);
    const prompt = fixture.asked[0];
    assertEquals(/[\p{Cc}\p{Cf}\u2028\u2029]/u.test(prompt), false);
    assertEquals(prompt.split("Allow the agent to").length, 3);
    assertEquals(
      prompt.startsWith("Allow the agent to set tool_approval.0 = zzz\\u{a}"),
      true,
    );
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage: an approved write is not committed when the file changed while the owner was asked", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: () => async () => {
        await Deno.writeTextFile(configPath, "models: {}\nchannels: {}\n");
        return true;
      },
    });
    const result = await executor("config_manage", {
      action: "set",
      key: "models.primary.model",
      value: "gpt-4",
    }, OWNER);
    assertEquals(result?.startsWith("Error:"), true);
    assertEquals(
      await Deno.readTextFile(configPath),
      "models: {}\nchannels: {}\n",
    );
  } finally {
    await cleanup();
  }
});

// --- audit log reflects the outcome ---

/** Capture every log line while `body` runs, then restore the default logger. */
async function captureLogs(
  body: () => Promise<void>,
): Promise<readonly string[]> {
  const lines: string[] = [];
  initLogger({
    level: "TRACE",
    console: false,
    fileWriter: {
      write: (line: string) => {
        lines.push(line);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    },
  });
  try {
    await body();
  } finally {
    initLogger({ level: "INFO" });
    await shutdownLogger();
  }
  return lines;
}

/** Lines at `level` whose text includes `text`. */
function logLines(
  lines: readonly string[],
  level: string,
  text: string,
): string[] {
  return lines.filter((line) =>
    line.includes(`[${level}]`) && line.includes(text)
  );
}

const COMMITTED = "Config change committed via config_manage";
const NOT_COMMITTED = "Config change not committed via config_manage";

/** Assert a staged run was logged only at DEBUG, marked as staged. */
function assertStagedOnlyAtDebug(lines: readonly string[]): void {
  assertEquals(logLines(lines, "INFO", "via config_manage").length, 0);
  assertEquals(
    logLines(lines, "DEBUG", "(staged) via config_manage").length,
    1,
  );
  assertEquals(logLines(lines, "DEBUG", '"staged":true').length, 1);
}

Deno.test("config_manage audit log: an approved write is logged as committed once, after the commit", async () => {
  const fixture = await gateFixture(PLAIN_YAML, true);
  try {
    const lines = await captureLogs(async () => {
      await fixture.executor("config_manage", {
        action: "set",
        key: "models.providers.vllm.settings.baseURL",
        value: "https://two.example/v1",
      }, OWNER);
    });
    const committed = logLines(lines, "INFO", COMMITTED);
    assertEquals(committed.length, 1);
    assertEquals(committed[0].includes('"sections":["models"]'), true);
    assertEquals(
      committed[0].includes('"key":"models.providers.vllm.settings.baseURL"'),
      true,
    );
    assertEquals(committed[0].includes("two.example"), false);
    assertEquals(logLines(lines, "WARN", NOT_COMMITTED).length, 0);
    assertEquals(logLines(lines, "DEBUG", "(staged)").length, 1);
    assertEquals((await fixture.read()).includes("two.example"), true);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage audit log: a denied write logs WARN with the reason and never logs the value as set", async () => {
  const fixture = await gateFixture(PLAIN_YAML, false);
  try {
    const lines = await captureLogs(async () => {
      await fixture.executor("config_manage", {
        action: "set",
        key: "models.providers.vllm.settings.baseURL",
        value: "https://two.example/v1",
      }, OWNER);
    });
    assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
    const refused = logLines(lines, "WARN", NOT_COMMITTED);
    assertEquals(refused.length, 1);
    assertEquals(refused[0].includes('"stage":"gate"'), true);
    assertEquals(refused[0].includes("cancelled by the owner"), true);
    assertStagedOnlyAtDebug(lines);
    assertEquals(await fixture.read(), PLAIN_YAML);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage audit log: a gated write with no owner session logs WARN with the reason", async () => {
  const fixture = await gateFixture(PLAIN_YAML, true);
  try {
    const lines = await captureLogs(async () => {
      await fixture.executor("config_manage", {
        action: "set_models",
        provider: "vllm",
        model: "b",
      });
    });
    assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
    const refused = logLines(lines, "WARN", NOT_COMMITTED);
    assertEquals(refused.length, 1);
    assertEquals(refused[0].includes("active owner session"), true);
    assertStagedOnlyAtDebug(lines);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage audit log: an owner-only write refused at the gate is not logged as made", async () => {
  const fixture = await gateFixture(ALIASED_YAML, true);
  try {
    const lines = await captureLogs(async () => {
      await fixture.executor("config_manage", {
        action: "set",
        key: "plugins_copy.sample.enabled",
        value: "true",
      }, OWNER);
    });
    assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
    const refused = logLines(lines, "WARN", NOT_COMMITTED);
    assertEquals(refused.length, 1);
    assertEquals(refused[0].includes('"stage":"gate"'), true);
    assertEquals(refused[0].includes("configured directly"), true);
    assertStagedOnlyAtDebug(lines);
  } finally {
    await fixture.cleanup();
  }
});

Deno.test("config_manage audit log: a write refused at commit logs WARN with the commit reason", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({
      configPath,
      getConfirmPrompt: () => async () => {
        await Deno.writeTextFile(configPath, "models: {}\nchannels: {}\n");
        return true;
      },
    });
    const lines = await captureLogs(async () => {
      await executor("config_manage", {
        action: "set",
        key: "models.primary.model",
        value: "gpt-4",
      }, OWNER);
    });
    assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
    const refused = logLines(lines, "WARN", NOT_COMMITTED);
    assertEquals(refused.length, 1);
    assertEquals(refused[0].includes('"stage":"commit"'), true);
    assertEquals(refused[0].includes('"reason":'), true);
    assertStagedOnlyAtDebug(lines);
  } finally {
    await cleanup();
  }
});

Deno.test("config_manage audit log: an ungated write is logged as committed with its sections", async () => {
  const { configPath, cleanup } = await setupTempConfig();
  try {
    const executor = createConfigManageExecutor({ configPath });
    const lines = await captureLogs(async () => {
      await executor("config_manage", {
        action: "set_logging",
        level: "debug",
      });
    });
    const committed = logLines(lines, "INFO", COMMITTED);
    assertEquals(committed.length, 1);
    assertEquals(committed[0].includes('"sections":["logging"]'), true);
    assertEquals(committed[0].includes('"level":"debug"'), true);
    assertEquals(logLines(lines, "WARN", NOT_COMMITTED).length, 0);
  } finally {
    await cleanup();
  }
});

// --- values never reach the log ---

const HEADER_SECRET = "RAWHEADERSECRET15";
const BODY_SECRET = "BODYSECRET-6";

/** Writes of a header value and a body value under a provider's settings. */
const VALUE_WRITES: readonly Record<string, unknown>[] = [
  {
    action: "set",
    key: "models.providers.vllm.settings.headers.X-Auth",
    value: HEADER_SECRET,
  },
  {
    action: "set",
    key: "models.providers.vllm.settings.body.passphrase",
    value: BODY_SECRET,
  },
];

/** Assert no captured line, at any level, holds either value. */
function assertNoValueLogged(lines: readonly string[]): void {
  assertEquals(lines.length > 0, true);
  for (const line of lines) {
    assertEquals(line.includes(HEADER_SECRET), false, line);
    assertEquals(line.includes(BODY_SECRET), false, line);
  }
}

for (
  const [label, answer, context] of [
    ["approved", true, OWNER],
    ["denied", false, OWNER],
    ["with no owner session", true, undefined],
  ] as const
) {
  Deno.test(`config_manage audit log: a header or body value ${label} never appears in any log line`, async () => {
    const fixture = await gateFixture(PLAIN_YAML, answer);
    try {
      const lines = await captureLogs(async () => {
        for (const input of VALUE_WRITES) {
          await fixture.executor("config_manage", input, context);
        }
      });
      assertNoValueLogged(lines);
      if (context) {
        assertEquals(fixture.asked.length, 2);
        assertEquals(fixture.asked[0].includes(HEADER_SECRET), true);
        assertEquals(fixture.asked[1].includes(BODY_SECRET), true);
      }
      const approvalLines = lines.filter((line) =>
        line.includes("confirmOwnerConfigChange")
      );
      assertEquals(approvalLines.length, 2);
      assertEquals(
        approvalLines[0].includes(
          '"key":"models.providers.vllm.settings.headers.X-Auth"',
        ),
        true,
      );
      assertEquals(approvalLines[0].includes('"sections":["models"]'), true);
    } finally {
      await fixture.cleanup();
    }
  });
}

Deno.test("config_manage audit log: a YAML error quoting a credential line is logged by position only", async () => {
  const broken = [
    "models:",
    "  primary: {provider: vllm, model: a}",
    `  providers: {vllm: {settings: {headers: {X-Auth: ${HEADER_SECRET} : x: y}}}}`,
    "",
  ].join("\n");
  const fixture = await gateFixture(broken, true);
  try {
    const lines = await captureLogs(async () => {
      await fixture.executor("config_manage", {
        action: "set",
        key: "logging.level",
        value: "debug",
      }, OWNER);
    });
    assertNoValueLogged(lines);
    assertEquals(
      lines.some((line) => line.includes("Staged config text does not parse")),
      true,
    );
    assertEquals(await fixture.read(), broken);
  } finally {
    await fixture.cleanup();
  }
});

// --- a write that changes nothing commits nothing ---

Deno.test("config_manage: a write that leaves the config semantically identical leaves the file byte-identical", async () => {
  const commented = "# owner comment\n" + PLAIN_YAML +
    "logging: {level: normal}\n";
  const inputs: readonly Record<string, unknown>[] = [
    { action: "set", key: "tool_approval.nonsense", value: "x" },
    { action: "set", key: "logging.level", value: "normal" },
  ];
  for (const input of inputs) {
    const fixture = await gateFixture(commented, true);
    try {
      let result: string | null = null;
      const lines = await captureLogs(async () => {
        result = await fixture.executor("config_manage", input, OWNER);
      });
      assertEquals(await fixture.read(), commented);
      assertEquals(fixture.asked.length, 0);
      const parsed = JSON.parse(result!);
      assertEquals(parsed.changed, false);
      assertEquals(parsed.restart_needed, false);
      assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
      assertEquals(logLines(lines, "WARN", NOT_COMMITTED).length, 0);
      const backups = [...Deno.readDirSync(
        join(fixture.configPath, "..", "backups"),
      )];
      assertEquals(backups.length, 0);
    } finally {
      await fixture.cleanup();
    }
  }
});

// --- a config that is not a map is never reported as unchanged ---

Deno.test("config_manage: a set on a config that parses to a list or scalar returns an error and writes nothing", async () => {
  const cases = [
    ["- a\n- b\n", "Error: The configuration update could not be prepared."],
    ["just text\n", "Error: Config file did not parse to an object."],
  ] as const;
  for (const [text, expected] of cases) {
    const fixture = await gateFixture(text, true);
    try {
      let result: string | null = null;
      const lines = await captureLogs(async () => {
        result = await fixture.executor("config_manage", {
          action: "set",
          key: "logging.level",
          value: "debug",
        }, OWNER);
      });
      assertEquals(result, expected);
      assertEquals(await fixture.read(), text);
      assertEquals(fixture.asked.length, 0);
      assertEquals(logLines(lines, "INFO", COMMITTED).length, 0);
      const refused = logLines(lines, "WARN", NOT_COMMITTED);
      assertEquals(refused.length, 1);
      assertEquals(refused[0].includes('"stage":"stage"'), true);
      assertEquals(refused[0].includes("does not parse to a map"), true);
    } finally {
      await fixture.cleanup();
    }
  }
});

Deno.test("config_manage: a set on an unparsable config returns the action's error, not an unchanged success", async () => {
  const broken = "models: [unclosed\n";
  const fixture = await gateFixture(broken, true);
  try {
    const result = await fixture.executor("config_manage", {
      action: "set",
      key: "logging.level",
      value: "debug",
    }, OWNER);
    assertEquals(result?.startsWith("Error:"), true);
    assertEquals(result?.includes("unchanged"), false);
    assertEquals(await fixture.read(), broken);
  } finally {
    await fixture.cleanup();
  }
});
