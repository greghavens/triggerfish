import { assert, assertEquals } from "@std/assert";
import { stringify } from "@std/yaml";
import puppeteer from "puppeteer-core";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import { monitorProviderRegistry } from "../../src/agent/providers/monitoring.ts";
import { resolveConfigPath } from "../../src/cli/config/paths.ts";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import { loadConfig } from "../../src/core/config.ts";
import { createPolicyEngine } from "../../src/core/policy/engine.ts";
import { createHookRunner } from "../../src/core/policy/hooks/hooks.ts";
import type { SecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import {
  type ChannelId,
  createSession,
  type UserId,
} from "../../src/core/types/session.ts";
import { createChatSession } from "../../src/gateway/chat.ts";
import { createModelManagement } from "../../src/gateway/startup/services/model_management.ts";
import { createA2UIHost } from "../../src/tools/tidepool/host/host.ts";

const executablePath = Deno.env.get("TRIGGERFISH_TEST_CHROME");

Deno.test({
  name:
    "Tidepool standalone commands and provider setup report the selected connection status",
  ignore: !executablePath,
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const root = await Deno.makeTempDir();
    const unused = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const localPort = unused.addr.port;
    unused.close();
    const config: TriggerFishConfig = {
      models: {
        primary: { provider: "lmstudio", model: "fixture/offline" },
        providers: {
          lmstudio: {
            endpoint: `http://127.0.0.1:${localPort}`,
            model: "fixture/offline",
          },
        },
      },
      channels: {},
      classification: { mode: "personal" },
    };
    const path = resolveConfigPath(root);
    const saved = new Map<string, string>();
    const store: SecretStore = {
      getSecret: (name) =>
        Promise.resolve({ ok: true, value: saved.get(name) ?? "" }),
      setSecret: (name, value) => {
        saved.set(name, value);
        return Promise.resolve({ ok: true, value: true });
      },
      deleteSecret: (name) => {
        saved.delete(name);
        return Promise.resolve({ ok: true, value: true });
      },
      listSecrets: () =>
        Promise.resolve({ ok: true, value: [...saved.keys()] }),
    };
    const { registry, retryPolicy } = monitorProviderRegistry(
      createProviderRegistry(),
      root,
    );
    loadProvidersFromConfig(config.models, registry, retryPolicy);
    const sessionKey = crypto.randomUUID();
    const chat = createChatSession({
      session: createSession({
        userId: "owner" as UserId,
        channelId: "fixture" as ChannelId,
      }),
      providerRegistry: registry,
      hookRunner: createHookRunner(createPolicyEngine()),
      providerConfigPath: path,
      secretStore: store,
    });
    const host = createA2UIHost({ sessionKey, chatSession: chat });
    const manager = createModelManagement(root, config, registry, store);
    host.registerTopicHandler(
      "models",
      (request, socket) => void manager.handle(request, socket),
    );
    host.registerSocketCleanup((socket) => manager.close(socket));
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];
    const gatewayChecks: string[] = [];
    const omlxEndpoint = "http://127.0.0.1:8000/v1";
    const omlxModel = "fixture/local";
    const omlxKey = "fixture-omlx-key";
    function completion(model: string) {
      return Response.json({
        id: "fixture-completion",
        object: "chat.completion",
        created: 1,
        model,
        choices: [{
          index: 0,
          message: { role: "assistant", content: "OK" },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      });
    }
    globalThis.fetch = async (input, init) => {
      const request = new Request(input, init);
      const address = new URL(request.url);
      if (address.origin === new URL(omlxEndpoint).origin) {
        if (request.url === omlxEndpoint + "/models") {
          return request.headers.get("authorization") === `Bearer ${omlxKey}`
            ? Response.json({ data: [{ id: omlxModel }] })
            : new Response(null, { status: 401 });
        }
        assertEquals(request.url, omlxEndpoint + "/chat/completions");
        assertEquals(request.headers.get("authorization"), `Bearer ${omlxKey}`);
        assertEquals((await request.json()).model, omlxModel);
        return completion(omlxModel);
      }
      if (address.hostname === "generativelanguage.googleapis.com") {
        assertEquals(address.pathname, "/v1beta/models");
        assertEquals(request.headers.get("x-goog-api-key"), "fixture-google");
        return Response.json({
          models: [{
            name: "models/gemini-fixture",
            displayName: "Gemini Fixture",
            supportedGenerationMethods: ["generateContent"],
          }, {
            name: "models/embedding-fixture",
            supportedGenerationMethods: ["embedContent"],
          }],
        });
      }
      if (address.hostname === "api.trigger.fish") {
        gatewayChecks.push(address.pathname);
        assertEquals(request.method, "GET");
        assertEquals(address.pathname, "/v1/license/validate");
        assertEquals(
          request.headers.get("authorization"),
          "Bearer fixture-triggerfish-license",
        );
        return Response.json({ valid: true });
      }
      if (address.hostname !== "openrouter.ai") {
        return await originalFetch(input, init);
      }
      assertEquals(
        request.headers.get("authorization"),
        "Bearer fixture-openrouter-key",
      );
      calls.push(address.pathname);
      if (address.pathname === "/api/v1/key") {
        return Response.json({ data: { label: "test" } });
      }
      if (address.pathname === "/api/v1/models/user") {
        return Response.json({
          data: [{
            id: "fixture/ready",
            name: "Ready Fixture",
            architecture: { output_modalities: ["text"] },
          }],
        });
      }
      assertEquals(address.pathname, "/api/v1/chat/completions");
      const body = await request.json();
      assertEquals(body.model, "fixture/ready");
      return completion(body.model);
    };
    let browser;
    try {
      await Deno.writeTextFile(path, stringify(config));
      await host.start(0);
      browser = await puppeteer.launch({
        executablePath,
        args: ["--no-sandbox", "--disable-gpu"],
        headless: true,
      });
      const page = await browser.newPage();
      page.setDefaultTimeout(8000);
      await page.setViewport({ width: 1600, height: 900 });
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      await page.waitForFunction(() =>
        document.querySelector(".provider .model-status")?.textContent
          ?.trim() ===
          "Model endpoint offline"
      );
      assertEquals(
        await page.$$eval(
          ".status-left .status-dot",
          (dots) => dots.map((dot) => getComputedStyle(dot).backgroundColor),
        ),
        ["rgb(61, 255, 192)", "rgb(255, 107, 138)"],
      );
      const command = async (value: string) => {
        await page.type('textarea[placeholder="Send a message..."]', value);
        await page.keyboard.press("Enter");
      };
      const assertDarkSelect = async (selector: string) => {
        await page.waitForSelector(selector);
        const styles = await page.$eval(selector, (select) => {
          const control = getComputedStyle(select);
          const option = getComputedStyle(select.querySelector("option")!);
          return {
            appearance: control.appearance,
            scheme: control.colorScheme,
            arrow: control.backgroundImage.includes("linear-gradient"),
            controlBackground: control.backgroundColor,
            optionBackground: option.backgroundColor,
            optionText: option.color,
          };
        });
        assertEquals(styles.appearance, "none", selector);
        assertEquals(styles.scheme, "dark", selector);
        assert(styles.arrow, selector);
        assert(
          [
            "rgb(10, 14, 20)",
            "rgb(17, 24, 32)",
            "rgb(26, 34, 48)",
          ].includes(styles.controlBackground),
          selector,
        );
        assertEquals(styles.optionBackground, "rgb(17, 24, 32)", selector);
        assertEquals(styles.optionText, "rgb(208, 220, 232)", selector);
      };
      await page.click('nav button[title="Memory"]');
      await assertDarkSelect(".memory-toolbar select");
      await page.click('nav button[title="Logs"]');
      await assertDarkSelect(".source-filter");
      await page.click('nav button[title="Chats"]');
      await command("/connect");
      await page.waitForSelector(
        'section[aria-label="Connect a model provider"] select',
      );
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("option")).some((option) =>
          option.value === "openrouter"
        )
      );
      const providerOptions = await page.$$eval(
        '.wizard form select option:not([value=""])',
        (options) => options.map((option) => option.textContent!.trim()),
      );
      assertEquals(
        providerOptions,
        [...providerOptions].sort((a, b) => a.localeCompare(b)),
      );
      for (
        const label of [
          "AIHubMix",
          "Custom OpenAI-compatible endpoint",
          "DevPass (LLM Gateway)",
          "GitLab Duo",
          "LM Studio",
          "oMLX",
          "QVAC",
          "vLLM",
        ]
      ) assert(providerOptions.includes(label), label);
      await assertDarkSelect(".wizard form select");
      await assertDarkSelect(".wizard > label select");
      assertEquals(
        await page.$eval(
          ".wizard > label",
          (label) => label.textContent?.includes("Configured models"),
        ),
        true,
      );
      assert(
        await page.$eval(
          ".connection-picker",
          (panel) => panel.getBoundingClientRect().width <= 600,
        ),
      );
      await page.select(".wizard form select", "openrouter");
      await page.click('.wizard form button[type="submit"]');
      await page.type(
        '.wizard input[type="password"]',
        "fixture-openrouter-key",
      );
      await page.click('.wizard form button[type="submit"]');
      await page.waitForFunction(() =>
        Array.from(document.querySelectorAll("option")).some((option) =>
          option.value === "fixture/ready"
        )
      );
      await assertDarkSelect(".wizard form select");
      await page.select(".wizard form select", "fixture/ready");
      await page.click('.wizard form button[type="submit"]');
      await page.waitForFunction(() =>
        document.querySelector(
          '.provider[title="Choose a model (openrouter/fixture/ready)"]',
        ) ||
        document.querySelector(".wizard [role=alert]")?.textContent
      );
      assertEquals(
        await page.$eval(
          ".provider",
          (element) =>
            element.querySelector(".provider-name")?.textContent ===
              "OpenRouter" &&
            element.querySelector(".provider-model")?.textContent ===
              "fixture/ready",
        ),
        true,
        JSON.stringify({
          calls,
          alert: await page.$eval(
            ".wizard",
            (element) => element.querySelector("[role=alert]")?.textContent,
          ).catch(() => undefined),
        }),
      );
      assertEquals(calls, [
        "/api/v1/key",
        "/api/v1/models/user",
        "/api/v1/chat/completions",
      ]);
      await page.waitForFunction(() =>
        document.querySelector(".status-bar")?.textContent?.includes(
          "Model ready",
        )
      );
      const loaded = loadConfig(path);
      assert(loaded.ok);
      assertEquals(loaded.value.models.primary, {
        provider: "openrouter",
        model: "fixture/ready",
      });
      assert(
        loaded.value.models.providers.openrouter.apiKey?.startsWith("secret:"),
      );
      assert(
        !(await Deno.readTextFile(path)).includes("fixture-openrouter-key"),
      );
      await command("/connect omlx");
      await page.waitForSelector('.wizard input[type="url"]');
      assertEquals(
        await page.$eval('.wizard input[type="url"]', (input) => input.value),
        omlxEndpoint,
      );
      await page.type('.wizard input[type="password"]', "invalid-key");
      await page.click('.wizard form button[type="submit"]');
      await page.waitForSelector('.wizard [role="alert"]');
      await page.waitForSelector('.wizard input[maxlength="256"]');
      await page.locator(".wizard ::-p-text(Back)").click();
      await page.locator('.wizard input[type="password"]').fill(omlxKey);
      await page.click('.wizard form button[type="submit"]');
      await page.waitForFunction(
        (model) =>
          Array.from(document.querySelectorAll(".wizard form option"))
            .some((option) => option.getAttribute("value") === model),
        {},
        omlxModel,
      );
      await page.select(".wizard form select", omlxModel);
      await page.click('.wizard form button[type="submit"]');
      await page.waitForFunction(
        (reference) =>
          document.querySelector(".provider")?.getAttribute("title") ===
            `Choose a model (${reference})` &&
          document.querySelector(".model-status")?.textContent ===
            "Model ready",
        {},
        `omlx/${omlxModel}`,
      );
      const localConfig = loadConfig(path);
      assert(localConfig.ok);
      assertEquals(localConfig.value.models.primary, {
        provider: "omlx",
        model: omlxModel,
      });
      const keyRef = localConfig.value.models.providers.omlx.apiKey;
      assert(keyRef && keyRef.startsWith("secret:"));
      assertEquals(saved.get(keyRef.slice("secret:".length)), omlxKey);
      assert(!(await Deno.readTextFile(path)).includes(omlxKey));
      await page.click('nav button[title="Tools"]');
      await page.click('#nav-children-tools button[title="Models"]');
      await page.locator(
        `.management-panel article ::-p-text(omlx/${omlxModel})`,
      )
        .click();
      await page.locator(".management-panel ::-p-text(Discover models)")
        .click();
      await page.waitForFunction(
        (model) =>
          Array.from(document.querySelectorAll(".management-panel li"))
            .some((item) => item.textContent?.trim().startsWith(model)),
        {},
        omlxModel,
      );
      await page.click('nav button[title="Chats"]');
      await command("/connect google");
      await page.waitForSelector('.wizard input[type="password"]');
      await page.type('.wizard input[type="password"]', "fixture-google");
      await page.click('.wizard form button[type="submit"]');
      await page.waitForSelector('.wizard option[value="gemini-fixture"]');
      assertEquals(
        await page.$$eval(
          ".wizard form option",
          (options) =>
            options.slice(1).map((option) => option.textContent?.trim()),
        ),
        ["Gemini Fixture · gemini-fixture"],
      );
      await page.keyboard.press("Escape");
      await page.waitForSelector(".wizard", { hidden: true });
      for (
        const [slash, label] of [
          ["/model", "Models"],
          ["/agent-profile", "Agent profiles"],
          ["/recover", "Recover an execution"],
          ["/recover-team", "Recover an execution"],
          ["/recover-subagent", "Recover an execution"],
          ["/conversation", "Named conversation"],
          ["/help", "Chat commands"],
        ]
      ) {
        await command(slash);
        await page.waitForSelector(`.model-picker [aria-label="${label}"]`);
        if (slash === "/model" || slash === "/agent-profile") {
          await assertDarkSelect(
            `.model-picker [aria-label="${label}"] select`,
          );
        }
        await page.evaluate(() => {
          const close = Array.from(
            document.querySelectorAll<HTMLButtonElement>(
              ".model-picker button",
            ),
          )
            .find((button) => button.textContent?.trim() === "Close");
          close?.click();
        });
        await page.waitForSelector(".model-picker", { hidden: true });
      }
      for (
        const [slash, hash] of [
          ["/status", "#health"],
          ["/cron", "#workflows"],
          ["/approvals", "#tools"],
          ["/sentinel-traffic", "#sentinel"],
          ["/sentinel-recheck", "#sentinel"],
          ["/sentinel-retest", "#sentinel"],
        ]
      ) {
        await command(slash);
        await page.waitForFunction(
          (target) => location.hash === target,
          {},
          hash,
        );
        await page.evaluate(() => location.hash = "#chat");
        await page.waitForSelector('textarea[placeholder="Send a message..."]');
      }
      await page.goto(
        `http://127.0.0.1:${host.port}/?key=${sessionKey}#connect/openrouter`,
      );
      await page.reload();
      await page.waitForSelector('.wizard input[type="password"]');
      await page.goto(`http://127.0.0.1:${host.port}/?key=${sessionKey}`);
      await command("/connect triggerfish");
      await page.locator(".wizard ::-p-text(Enter a license key)").click();
      await page.type(
        '.wizard input[type="password"]',
        "fixture-triggerfish-license",
      );
      await page.click('.wizard details form button[type="submit"]');
      await page.waitForFunction(() =>
        document.querySelector(".provider .provider-name")?.textContent ===
          "Triggerfish" &&
        document.querySelector(".provider .provider-model")?.textContent ===
          "auto" &&
        document.querySelector(".provider .model-status")?.textContent ===
          "Connected"
      );
      await page.setViewport({ width: 390, height: 850 });
      assert(
        await page.$eval(
          ".status-bar",
          (bar) => bar.scrollWidth <= bar.clientWidth,
        ),
      );
      await page.click(".provider-control button");
      await page.waitForSelector('.model-picker [aria-label="Models"]');
      await page.locator(".model-picker ::-p-text(Connect a provider)").click();
      await page.waitForSelector(".wizard form select");
      await page.waitForFunction(() =>
        document.querySelector('.wizard form option[value="omlx"]')
      );
      await page.select(".wizard form select", "omlx");
      await page.focus(".wizard form select");
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      await page.waitForFunction(() =>
        document.querySelector(".wizard h3")?.textContent === "oMLX"
      );
      await page.focus('.wizard form button[type="submit"]');
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (model) =>
          Array.from(document.querySelectorAll(".wizard form option"))
            .some((option) => option.getAttribute("value") === model),
        {},
        omlxModel,
      );
      assert(
        await page.$eval(
          ".connection-picker",
          (panel) => panel.scrollWidth <= panel.clientWidth,
        ),
      );
      assertEquals(gatewayChecks, [
        "/v1/license/validate",
        "/v1/license/validate",
      ]);
      await page.reload();
      await page.waitForFunction(() =>
        document.querySelector(".provider .model-status")?.textContent ===
          "Connected"
      );
      await command("/clear");
      await page.waitForFunction(() =>
        document.querySelectorAll(".message-list .message").length === 0
      );
      await page.reload();
      await page.waitForFunction(() =>
        document.querySelector(".provider .provider-name")?.textContent ===
          "Triggerfish"
      );
      assertEquals(gatewayChecks.length, 2);
    } finally {
      await browser?.close();
      globalThis.fetch = originalFetch;
      await host.stop();
      await Deno.remove(root, { recursive: true });
    }
  },
});
