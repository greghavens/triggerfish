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
    const hunyuanRequests: string[] = [];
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
      if (address.hostname === "models.opencode.ai") {
        return Response.json({
          "fixture-catalog": {
            name: "Fixture Catalog",
            models: {
              "fixture-chat": {
                type: "chat",
                modalities: { output: ["text"] },
                api: {
                  "chat-completions": {
                    base_url: "https://fixture.example/v1",
                    sdk: {
                      opencodeai: "@opencode/ai/providers/openai-compatible",
                    },
                  },
                },
              },
            },
          },
        });
      }
      if (address.port === "8092" && address.pathname !== "/v1/models") {
        assertEquals(request.method, "GET");
        assertEquals(request.headers.get("authorization"), null);
        hunyuanRequests.push(address.pathname);
        if (address.pathname === "/health") {
          return Response.json({ status: "healthy" });
        }
        assertEquals(address.pathname, "/openapi.json");
        return Response.json({
          info: { title: "Hunyuan3D API Server", version: "2.1.0" },
          paths: { "/generate": { post: { requestBody: { required: true } } } },
        });
      }
      if (address.port === "8091" || address.port === "8092") {
        assertEquals(address.pathname, "/v1/models");
        const image = address.port === "8091";
        const role = image ? "image_generation" : "mesh_generation";
        assertEquals(
          request.headers.get("authorization"),
          "Bearer " + role + "-fixture-key",
        );
        return Response.json({
          data: [
            { id: "fixture/chat", output_modalities: ["text"] },
            {
              id: image ? "fixture/image" : "fixture/mesh",
              output_modalities: [image ? "image" : "3d"],
            },
          ],
        });
      }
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
        if (address.pathname === "/v1/device/request") {
          return Response.json({
            code: "FIXTURE-CODE",
            verification_url: "https://site.example.test/device",
            expires_in: 300,
          });
        }
        if (address.pathname === "/v1/device/poll") {
          return Response.json({ status: "pending" });
        }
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

      const purpose = '.wizard select[name="purpose"]';
      for (
        const [width, role, modelId, endpoint] of [
          [
            1600,
            "image_generation",
            "fixture/image",
            "http://127.0.0.1:8091/v1/images/generations",
          ],
          [
            580,
            "mesh_generation",
            "fixture/mesh",
            "http://127.0.0.1:8092/mesh",
          ],
        ] as const
      ) {
        await page.setViewport({ width, height: 900 });
        await command("/connect");
        await assertDarkSelect(purpose);
        await page.focus(purpose);
        assert(
          await page.$eval(
            purpose,
            (control) => document.activeElement === control,
          ),
        );
        await page.select(purpose, role);
        const providerId = role === "image_generation"
          ? "vllm-omni"
          : "custom-glb";
        const providerSelect = '.wizard select[name="provider"]';
        await page.waitForSelector(
          `${providerSelect} option[value="${providerId}"]`,
        );
        assertEquals(await page.select(providerSelect, providerId), [
          providerId,
        ]);
        await page.click('.wizard form button[type="submit"]');
        await page.waitForSelector('.wizard input[type="url"]');
        if (role === "image_generation") {
          assertEquals(
            await page.$eval(
              '.wizard input[type="url"]',
              (field) => field.value,
            ),
            "http://127.0.0.1:8000/v1",
          );
        }
        await page.locator('.wizard input[type="url"]').fill(endpoint);
        const fixtureKey = role + "-fixture-key";
        await page.locator('.wizard input[type="password"]').fill(fixtureKey);
        await page.click('.wizard form button[type="submit"]');
        await page.waitForSelector(`.wizard form option[value="${modelId}"]`);
        assertEquals(
          await page.$('.wizard form option[value="fixture/chat"]'),
          null,
        );
        await page.select(".wizard form select", modelId);
        const save = await page.waitForSelector(
          '.wizard form button[type="submit"]:not(:disabled)',
        );
        await save!.focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() =>
          document.querySelector('.wizard [role="status"]')?.textContent
            ?.trim() === "Connection saved."
        );
        const updated = loadConfig(path);
        assert(updated.ok);
        assertEquals(
          updated.value.models.primary,
          localConfig.value.models.primary,
        );
        const connection = updated.value.models[role];
        assertEquals(connection?.model, modelId);
        const referenceKey = connection?.apiKey;
        assert(referenceKey && referenceKey.startsWith("secret:"));
        assertEquals(
          saved.get(referenceKey.slice("secret:".length)),
          fixtureKey,
        );
        assert(!(await Deno.readTextFile(path)).includes(fixtureKey));
        await page.keyboard.press("Escape");
        await page.waitForSelector(".wizard", { hidden: true });
      }
      const hunyuanModel = "tencent/Hunyuan3D-2.1";
      for (const width of [1600, 580]) {
        await page.setViewport({ width, height: 900 });
        await command("/connect");
        await page.waitForSelector(purpose);
        await page.select(purpose, "mesh_generation");
        const providerSelect = '.wizard select[name="provider"]';
        await page.waitForSelector(
          `${providerSelect} option[value="tencent-hunyuan"]`,
        );
        const meshProviders = await page.$$eval(
          `${providerSelect} option[value]`,
          (options) => options.map((option) => option.value),
        );
        for (
          const existing of [
            "custom-glb",
            "hunyuan3d",
            "meshy",
            "tencent-hunyuan",
          ]
        ) {
          assert(
            meshProviders.includes(existing),
            `Missing mesh provider ${existing}`,
          );
        }
        assertEquals(await page.select(providerSelect, "tencent-hunyuan"), [
          "tencent-hunyuan",
        ]);
        await page.focus('.wizard form button[type="submit"]');
        await page.keyboard.press("Enter");
        const region = '.wizard select[name="region"]';
        await assertDarkSelect(region);
        await page.select(region, "eu-frankfurt");
        const secretId = '.wizard input[name="secretId"]';
        const secretKey = '.wizard input[name="secretKey"]';
        const fixtureId = "FixtureTencentSecretId";
        const fixtureKey = "FixtureTencentSecretKey";
        await page.locator(secretId).fill(fixtureId);
        await page.focus(secretId);
        await page.keyboard.press("Tab");
        assert(
          await page.$eval(
            secretKey,
            (field) => field === document.activeElement,
          ),
        );
        await page.keyboard.type(fixtureKey);
        await page.focus('.wizard form button[type="submit"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector('.wizard select option[value="3.1"]');
        await page.select(".wizard form select", "3.1");
        await page.focus('.wizard form button[type="submit"]');
        await page.keyboard.press("Enter");
        await page.waitForFunction(() =>
          document.querySelector('.wizard [role="status"]')?.textContent
            ?.trim() === "Connection saved."
        );
        const cloudConfig = loadConfig(path);
        assert(cloudConfig.ok);
        const cloud = cloudConfig.value.models.mesh_generation;
        assert(cloud?.protocol === "tencent-hunyuan");
        assertEquals(cloud.region, "eu-frankfurt");
        for (
          const [reference, expected] of [[cloud.secretId, fixtureId], [
            cloud.secretKey,
            fixtureKey,
          ]]
        ) {
          assert(reference.startsWith("secret:"));
          assertEquals(saved.get(reference.slice("secret:".length)), expected);
          assert(!(await Deno.readTextFile(path)).includes(expected));
        }
        await page.keyboard.press("Escape");
        await page.waitForSelector(".wizard", { hidden: true });
        await command("/connect");
        await page.waitForSelector(purpose);
        await page.select(purpose, "mesh_generation");
        await page.waitForSelector(
          `${providerSelect} option[value="hunyuan3d"]`,
        );
        assertEquals(await page.select(providerSelect, "hunyuan3d"), [
          "hunyuan3d",
        ]);
        await page.focus('.wizard form button[type="submit"]');
        await page.keyboard.press("Enter");
        const urlField = '.wizard input[type="url"]';
        await page.waitForSelector(urlField);
        assertEquals(
          await page.$eval(urlField, (field) => field.value),
          "http://127.0.0.1:8092",
        );
        await page.focus('.wizard form button[type="submit"]');
        await page.keyboard.press("Enter");
        await page.waitForSelector(
          `.wizard form option[value="${hunyuanModel}"]`,
        );
        await assertDarkSelect(".wizard form select");
        await page.select(".wizard form select", hunyuanModel);
        const save = await page.waitForSelector(
          '.wizard form button[type="submit"]:not(:disabled)',
        );
        await save!.focus();
        await page.keyboard.press("Enter");
        await page.waitForFunction(() =>
          document.querySelector('.wizard [role="status"]')?.textContent
            ?.trim() === "Connection saved."
        );
        const updated = loadConfig(path);
        assert(updated.ok);
        assertEquals(
          updated.value.models.primary,
          localConfig.value.models.primary,
        );
        assertEquals(updated.value.models.mesh_generation, {
          protocol: "hunyuan3d",
          endpoint: "http://127.0.0.1:8092/generate",
          model: hunyuanModel,
          classification: "PUBLIC",
        });
        await page.keyboard.press("Escape");
        await page.waitForSelector(".wizard", { hidden: true });
      }
      assertEquals(
        hunyuanRequests,
        Array.from({ length: 4 }, () => ["/health", "/openapi.json"]).flat(),
      );
      await page.setViewport({ width: 1600, height: 900 });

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
      for (const width of [390, 1600]) {
        await page.setViewport({ width, height: 900 });
        await command("/connect triggerfish");
        const device = await page.waitForSelector(
          ".wizard button::-p-text(Sign in on another device)",
        );
        assert(device);
        await device.focus();
        await page.keyboard.press("Enter");
        await page.waitForSelector(".wizard strong::-p-text(FIXTURE-CODE)");
        assertEquals(
          await page.$eval(
            ".wizard p a",
            (link) => (link as HTMLAnchorElement).href,
          ),
          "https://site.example.test/device",
        );
        assert(
          await page.$eval(
            ".connection-picker",
            (el) => el.scrollWidth <= el.clientWidth,
          ),
        );
        await page.keyboard.press("Escape");
        await page.waitForSelector(".wizard", { hidden: true });
      }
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
