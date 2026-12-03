import { assertEquals } from "@std/assert";
import { buildBrowserDomainPolicyFromConfig } from "../../src/gateway/startup/services/browser_init.ts";
import { enforceBrowserNavigationPolicy } from "../../src/tools/browser/tools/tools_navigation.ts";
import { enforceBrowserRequestPolicy } from "../../src/tools/browser/tools/tools_request_guard.ts";

Deno.test("the live skill and deployment both authorize browser destinations before and after DNS", async () => {
  let domains: readonly string[] | null = null;
  const policy = buildBrowserDomainPolicyFromConfig({
    web: {
      domains: {
        denylist: ["blocked.example"],
        classifications: [
          { pattern: "records.example", classification: "INTERNAL" },
        ],
      },
    },
  }, () => domains);
  const resolved: string[] = [];
  const dnsCheck = (hostname: string) => {
    resolved.push(hostname);
    return Promise.resolve({ ok: true as const, value: "192.0.2.1" });
  };
  const request = (hostname: string) =>
    enforceBrowserRequestPolicy("https://" + hostname, {
      domainPolicy: policy,
      dnsCheck,
    });
  assertEquals(policy.getClassification("https://records.example"), "INTERNAL");
  assertEquals((await request("outside.example")).ok, true);
  domains = ["records.example", "blocked.example"];
  assertEquals((await request("sub.records.example")).ok, true);
  assertEquals((await request("blocked.example")).ok, false);
  assertEquals((await request("outside.example")).ok, false);
  domains = [];
  assertEquals(
    (await enforceBrowserNavigationPolicy(
      "https://records.example",
      "records.example",
      dnsCheck,
      policy,
    )).ok,
    false,
  );
  assertEquals(resolved, ["outside.example", "sub.records.example"]);
  const revoke = (hostname: string) => {
    domains = [];
    return dnsCheck(hostname);
  };
  domains = ["records.example"];
  assertEquals(
    (await enforceBrowserRequestPolicy("https://records.example", {
      dnsCheck: revoke,
      domainPolicy: policy,
    })).ok,
    false,
  );
  domains = ["records.example"];
  assertEquals(
    (await enforceBrowserNavigationPolicy(
      "https://records.example",
      "records.example",
      revoke,
      policy,
    )).ok,
    false,
  );
});
