/**
 * The `web` section follows the live configuration: domain lists and
 * classifications (web tools and the browser) and the search provider apply
 * to the next request; an invalid section is rejected with a WARN.
 */

import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import type { TriggerFishConfig } from "../../src/core/config.ts";
import type { SearchProvider } from "../../src/tools/web/mod.ts";
import { createDomainPolicy } from "../../src/tools/web/mod.ts";
import {
  createLiveSearchProvider,
  subscribeWebValidation,
} from "../../src/gateway/startup/factory/web_config_reload.ts";
import { buildDomainSecurityConfig } from "../../src/gateway/startup/factory/web_tools.ts";
import { buildBrowserDomainPolicyFromConfig } from "../../src/gateway/startup/services/browser_init.ts";
import { publishConfig } from "../../src/gateway/startup/services/config_bus.ts";

function configWith(web: unknown, extra: Record<string, unknown> = {}) {
  return {
    models: { primary: { provider: "p", model: "m" }, providers: {} },
    channels: {},
    classification: { mode: "personal" },
    web,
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

const URL_A = "https://docs.example.com/page";

Deno.test("web reload: a tightened domain classification and a new denylist apply to the next web and browser check", async () => {
  const config = configWith({
    domains: {
      classifications: [{ pattern: "*.example.com", classification: "PUBLIC" }],
    },
  });
  subscribeWebValidation(config);
  const web = createDomainPolicy(buildDomainSecurityConfig(config));
  const browser = buildBrowserDomainPolicyFromConfig(config);
  assertEquals(web.getClassification(URL_A), "PUBLIC");
  assert(web.isAllowed(URL_A));
  const { log } = recordingLog();
  await publishConfig(
    config,
    configWith({
      domains: {
        denylist: ["docs.example.com"],
        classifications: [{
          pattern: "*.example.com",
          classification: "CONFIDENTIAL",
        }],
      },
    }),
    { log },
  );
  assertEquals(web.getClassification(URL_A), "CONFIDENTIAL");
  assertEquals(browser.getClassification(URL_A), "CONFIDENTIAL");
  assertFalse(web.isAllowed(URL_A));
  assertFalse(browser.isAllowed(URL_A));
});

Deno.test("web reload: an invalid domain classification is rejected with a WARN and the running section stays", async () => {
  const web = {
    domains: {
      classifications: [{
        pattern: "*.example.com",
        classification: "INTERNAL",
      }],
    },
  };
  const config = configWith(web);
  subscribeWebValidation(config);
  const policy = createDomainPolicy(buildDomainSecurityConfig(config));
  const { log, warnings } = recordingLog();
  await assertRejects(() =>
    publishConfig(
      config,
      configWith({
        domains: {
          classifications: [{
            pattern: "*.example.com",
            classification: "SECRET",
          }],
        },
      }),
      { log },
    )
  );
  assertEquals(warnings[0].fields?.section, "web");
  assertEquals(config.web, web);
  assertEquals(policy.getClassification(URL_A), "INTERNAL");
});

Deno.test("web reload: a non-list denylist is rejected", async () => {
  const config = configWith({ domains: { denylist: ["bad.example"] } });
  subscribeWebValidation(config);
  const { log } = recordingLog();
  await assertRejects(() =>
    publishConfig(config, configWith({ domains: { denylist: "all" } }), { log })
  );
  assertEquals(config.web?.domains?.denylist, ["bad.example"]);
});

Deno.test("web reload: the search provider is rebuilt only when web.search changes; a running search keeps its provider", async () => {
  const config = configWith({ search: { provider: "brave" } });
  const built: string[] = [];
  const provider = (id: string) => ({ id }) as unknown as SearchProvider;
  const live = createLiveSearchProvider(config, () => {
    const id = String(config.web?.search?.provider);
    built.push(id);
    return provider(id);
  });
  const running = live();
  const { log } = recordingLog();
  await publishConfig(
    config,
    configWith({ search: { provider: "brave" } }, {
      logging: { level: "verbose" },
    }),
    { log },
  );
  assertEquals(live(), running);
  await publishConfig(config, configWith({ search: { provider: "searxng" } }), {
    log,
  });
  assertEquals(running?.id, "brave");
  assertEquals(live()?.id, "searxng");
  assertEquals(built, ["brave", "searxng"]);
});
