/**
 * Provider connection and configured-model validation through enforceConfig.
 */
import { assertEquals } from "@std/assert";
import { enforceConfig } from "../../src/core/config.ts";

const primary = { provider: "anthropic", model: "claude-sonnet-4-5" };

function enforceProviderModel(model: unknown) {
  return enforceConfig({
    models: { primary, providers: { local: { models: { m1: model } } } },
  });
}

Deno.test("enforceConfig: accepts configured model variants and limits", () => {
  const result = enforceProviderModel({
    contextWindow: 8192,
    maxTokens: 1024,
    variants: {
      fast: {
        contextWindow: 4096,
        maxTokens: 512,
        temperature: 2,
        providerOptions: {},
      },
    },
  });
  assertEquals(result, { ok: true, value: undefined });
});

Deno.test("enforceConfig: rejects invalid configured model variants", () => {
  for (
    const variants of [
      [],
      { "bad name": {} },
      { fast: { unknown: 1 } },
      { fast: { contextWindow: 0 } },
      { fast: { maxTokens: 1.5 } },
      { fast: { temperature: 2.1 } },
      { fast: { temperature: -0.1 } },
      { fast: { providerOptions: [] } },
    ]
  ) {
    assertEquals(enforceProviderModel({ variants }), {
      ok: false,
      error: "models.providers.local.models.m1.variants is invalid",
    });
  }
});

Deno.test("enforceConfig: reports the first invalid configured model limit", () => {
  assertEquals(enforceProviderModel({ contextWindow: -1, maxTokens: 0 }), {
    ok: false,
    error:
      "models.providers.local.models.m1.contextWindow must be a positive integer",
  });
  assertEquals(enforceProviderModel({ maxTokens: "1" }), {
    ok: false,
    error:
      "models.providers.local.models.m1.maxTokens must be a positive integer",
  });
});

Deno.test("enforceConfig: rejects invalid provider connection fields", () => {
  const cases: ReadonlyArray<readonly [Record<string, unknown>, string]> = [
    [{ catalogProvider: "a b" }, "catalogProvider must be a provider ID"],
    [
      { account: "other" },
      "account must select a supported account connection",
    ],
    [
      { modelsURL: "http://example.com" },
      "modelsURL must be an HTTPS or loopback HTTP URL",
    ],
    [{ env: ["1BAD"] }, "env must be a list of environment variable names"],
    [{ settings: [] }, "settings must be an object"],
    [{ models: [] }, "models must be an object"],
  ];
  for (const [entry, message] of cases) {
    assertEquals(
      enforceConfig({ models: { primary, providers: { local: entry } } }),
      { ok: false, error: `models.providers.local.${message}` },
    );
  }
});
