import { assert, assertEquals, assertThrows } from "@std/assert";
import puppeteer from "puppeteer-core";
import {
  applyClassificationSettings,
  classificationEditor,
} from "../../src/core/security/classification_settings.ts";
import { mapToolPrefixClassifications } from "../../src/agent/orchestrator/classification_map.ts";
import { pluginClassification } from "../../src/plugin/registry.ts";
import {
  createUserSessionManager,
  parseUserOverrides,
} from "../../src/channels/user_sessions.ts";
import { readConfigYaml } from "../../src/core/config_io.ts";
import { editableSourceSettings } from "../../src/gateway/startup/services/source_settings.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";
import { createTidepoolConfigHandler } from "../../src/tools/tidepool/host/host_config.ts";
import { createSettingsTopicDispatcher } from "../../src/tools/tidepool/host/host_topic_dispatch.ts";
import type { TriggerFishConfig } from "../../src/core/config_types.ts";
import type { ClassificationRule } from "../../src/core/types/classification_settings.ts";

const config = {
  channels: {
    signal: {
      classification: "PUBLIC",
      user_classifications: { alice: "INTERNAL" },
    },
    telegram: { user_classifications: { alice: "PUBLIC" } },
  },
  web: {
    domains: {
      classifications: [{
        pattern: "fixture.test",
        classification: "CONFIDENTIAL",
      }],
    },
  },
  filesystem: { paths: { "/fixture/exact": "INTERNAL" } },
  plugins: { calendar: { enabled: true, token: "fixture-hidden-value" } },
  mcp_servers: { demo: { url: "https://fixture.invalid" } },
  operator_workflows: [{
    id: "morning",
    classification: "PUBLIC",
    steps: [{ id: "review" }],
  }],
};
const inventory = {
  contacts: { signal: ["bob"], telegram: ["carol"] },
  plugins: { calendar: "INTERNAL" as const },
  installedPlugins: ["calendar", "notes"],
  integrations: ["caldav"],
  tools: ["read_file", "config_manage"],
};

Deno.test("Classification rules round-trip through their existing policy settings", () => {
  const { settings, selectors, kinds } = classificationEditor(
    config,
    inventory,
  );
  assert(kinds.includes("Webhook"));
  assert(!selectors.some((rule) => rule.kind === "Webhook"));
  assert(
    !JSON.stringify({ settings, selectors }).includes("fixture-hidden-value"),
  );
  assertEquals(
    selectors.find((s) => s.kind === "Contact" && s.scope === "signal")
      ?.choices,
    ["alice", "bob"],
  );
  assert(
    selectors.some((rule) => rule.kind === "Plugin" && rule.scope === "notes"),
  );
  const changes: ClassificationRule[] = [
    {
      kind: "Directory",
      scope: "",
      target: "/fixture/docs",
      level: "CONFIDENTIAL",
    },
    { kind: "Plugin", scope: "calendar", target: "", level: "RESTRICTED" },
    { kind: "MCP server", scope: "demo", target: "", level: "INTERNAL" },
    {
      kind: "Tool floor",
      scope: "",
      target: "read_file",
      level: "CONFIDENTIAL",
    },
  ];
  changes.push({
    kind: "Integration",
    scope: "caldav",
    target: "",
    level: "CONFIDENTIAL",
  });
  const rules = settings.rules.map((rule) =>
    rule.kind === "Operator workflow" ||
      rule.kind === "Contact" && rule.scope === "signal"
      ? { ...rule, level: "INTERNAL" as const }
      : rule
  );
  const result = applyClassificationSettings(
    config,
    { ...settings, rules: [...rules, ...changes] },
    settings,
    inventory,
  );
  assert(result.restart);
  const maps = mapToolPrefixClassifications(
    result.config as { caldav: { classification: string } },
  );
  assertEquals(maps.all.get("caldav_"), "CONFIDENTIAL");
  assertEquals(maps.integrations.get("caldav_"), "CONFIDENTIAL");
  assertEquals(result.config.operator_workflows, [{
    ...config.operator_workflows[0],
    classification: "INTERNAL",
  }]);
  assertEquals(result.config.plugins, {
    calendar: { ...config.plugins.calendar, classification: "RESTRICTED" },
  });
  assertEquals(result.config.web, config.web);
  assertEquals(result.config.filesystem, {
    paths: { "/fixture/exact": "INTERNAL", "/fixture/docs/**": "CONFIDENTIAL" },
  });
  assertEquals(result.config.mcp_servers, {
    demo: { ...config.mcp_servers.demo, classification: "INTERNAL" },
  });
  assertEquals(pluginClassification("INTERNAL", "RESTRICTED"), "RESTRICTED");
  assertEquals(pluginClassification("INTERNAL", "PUBLIC"), "INTERNAL");
  const reject = (rule: ClassificationRule) =>
    applyClassificationSettings(
      config,
      { ...settings, rules: [...settings.rules, rule] },
      settings,
      inventory,
    );
  assertThrows(
    () => reject({ ...changes[1], level: "PUBLIC" }),
    Error,
    "supported classification",
  );
  assertThrows(
    () => reject({ ...changes[3], target: "config_manage", level: "PUBLIC" }),
    Error,
    "supported classification",
  );
  assertThrows(
    () =>
      reject({
        kind: "Contact",
        scope: "signal",
        target: "__proto__",
        level: "PUBLIC",
      }),
    Error,
    "User ID",
  );
  assertThrows(
    () => reject({ ...changes[1], scope: "unregistered" }),
    Error,
    "available classification source",
  );
  assertThrows(
    () =>
      applyClassificationSettings(result.config, settings, settings, inventory),
    Error,
    "changed",
  );
  assertThrows(
    () =>
      applyClassificationSettings(
        config,
        {
          ...settings,
          rules: settings.rules.filter((rule) =>
            rule.kind !== "Operator workflow"
          ),
        },
        settings,
        inventory,
      ),
    Error,
    "required",
  );
});

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");
Deno.test({
  name:
    "Tidepool selects contacts by channel and saves classification at wide and narrow widths",
  ignore: !executablePath,
  async fn() {
    const base = await Deno.makeTempDir();
    const file = base + "/triggerfish.yaml";
    await Deno.writeTextFile(file, JSON.stringify(config));
    const sessionKey = crypto.randomUUID();
    const host = createA2UIHost({ sessionKey });
    const snapshot = structuredClone(config);
    const handler = editableSourceSettings(
      createTidepoolConfigHandler(snapshot),
      snapshot as unknown as TriggerFishConfig,
      base,
      new Map(),
      () => Promise.resolve(inventory),
    );
    host.registerTopicHandler(
      "settings",
      createSettingsTopicDispatcher(handler),
    );
    await host.start(0);
    const browser = await puppeteer.launch({
      executablePath,
      args: ["--no-sandbox"],
    });
    try {
      const page = await browser.newPage();
      const open = async () => {
        await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
        await page.waitForSelector(".chat-history");
        await page.click('.nav-item[title="Settings"]');
        await page.click(
          '#nav-children-settings button[title="Classification"]',
        );
        await page.waitForSelector("#clipboard-class");
      };
      await open();
      for (const width of [1400, 600]) {
        await page.setViewport({ width, height: 900 });
        assert(
          await page.$eval(
            "main form",
            (form) => form.scrollWidth <= form.clientWidth,
          ),
        );
      }
      await page.focus("form header button");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() =>
        document.activeElement?.getAttribute("aria-label") === "Source type"
      );
      const added = "form .rule:last-child";
      await page.select(added + ' [aria-label="Source type"]', "Contact");
      await page.select(added + ' [aria-label="Channel"]', "telegram");
      assertEquals(
        await page.$$eval(
          added + " datalist option",
          (els) => els.map((el) => (el as HTMLOptionElement).value),
        ),
        ["alice", "carol"],
      );
      await page.select(added + ' [aria-label="Channel"]', "signal");
      await page.type(added + " input", "bob");
      await page.select(
        added + ' select[aria-label^="Classification for"]',
        "CONFIDENTIAL",
      );
      await page.focus("form button.save");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() =>
        document.querySelector("form [role=status]")?.textContent?.includes(
          "Saved",
        )
      );
      const persisted = readConfigYaml(file);
      assert(persisted.ok);
      const channels = persisted.value.channels as Record<
        string,
        { user_classifications: Record<string, string> }
      >;
      assertEquals(channels.telegram, config.channels.telegram);
      assertEquals(channels.signal.user_classifications, {
        alice: "INTERNAL",
        bob: "CONFIDENTIAL",
      });
      assertEquals(persisted.value.plugins, config.plugins);
      const manager = createUserSessionManager({
        channelDefault: "PUBLIC",
        userOverrides: parseUserOverrides(channels.signal.user_classifications),
      });
      manager.addClassification("bob", "INTERNAL");
      assertEquals(manager.getClassification("bob"), "CONFIDENTIAL");
      await open();
      await page.waitForSelector('select[aria-label="Classification for bob"]');
      assertEquals(
        await page.$eval(
          'select[aria-label="Classification for bob"]',
          (el) => el.value,
        ),
        "CONFIDENTIAL",
      );
    } finally {
      await browser.close();
      await host.stop();
      await Deno.remove(base, { recursive: true });
    }
  },
});

Deno.test("classification editor retains invalid stored values for repair and accepts unrelated edits", () => {
  const config = { filesystem: { paths: {relative: "legacy", "/valid": "PUBLIC"}, clipboard: "obsolete" } };
  const old = classificationEditor(config).settings;
  assertEquals(old.clipboard, "obsolete");
  const changed = applyClassificationSettings(config, {...old, uploads:"RESTRICTED"}, old);
  assertEquals((changed.config.filesystem as typeof config.filesystem).paths.relative, "legacy");
  const repaired = {...old, clipboard:"INTERNAL", rules: old.rules.map(row => row.target === "relative"
    ? {...row, target:"/repaired", level:"INTERNAL"} : row)};
  const result = applyClassificationSettings(config, repaired, old);
  assertEquals((result.config.filesystem as { paths: Record<string,string> }).paths, {"/repaired":"INTERNAL","/valid":"PUBLIC"});
});
