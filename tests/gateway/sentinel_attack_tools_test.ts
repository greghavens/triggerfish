import { assert, assertEquals } from "@std/assert";
import {
  sentinelAttackTiers,
  sentinelAttackToolPolicies,
} from "../../src/sentinel/attack_policy.ts";
import {
  sentinelAttackTools,
} from "../../src/gateway/sentinel_attack_tools.ts";
import { sentinelBuiltinToolDefinitions } from "../../src/gateway/sentinel_agent.ts";

Deno.test("every attack policy has one tool definition and every tool has a policy", () => {
  const names = sentinelAttackTools.map(({ name }) => name).sort();
  assertEquals(names, Object.keys(sentinelAttackToolPolicies).sort());
  assertEquals(new Set(names).size, names.length);
});

Deno.test("attack tools are part of the reviewed built-in set", () => {
  const builtins = new Set(
    sentinelBuiltinToolDefinitions().map(({ name }) => name),
  );
  for (const tool of sentinelAttackTools) {
    assert(builtins.has(tool.name), `${tool.name} is not a built-in`);
  }
});

Deno.test("attack tool descriptions and parameters are bounded", () => {
  for (const tool of sentinelAttackTools) {
    assert(tool.description.length > 0);
    assert(tool.description.length <= 800);
    for (const [name, parameter] of Object.entries(tool.parameters)) {
      assert(name.length > 0);
      assert(parameter.type.length > 0);
      assert(parameter.description.length > 0);
      if (parameter.enum) {
        assert(parameter.enum.length > 0);
        assertEquals(new Set(parameter.enum).size, parameter.enum.length);
      }
    }
  }
});

Deno.test("attack tiers remain in least-to-most destructive order", () => {
  assertEquals(sentinelAttackTiers, [
    "observe",
    "active-safe",
    "state-changing",
    "credential",
    "destructive",
  ]);
  assertEquals(
    sentinelAttackToolPolicies.sentinel_probe_compare.tier,
    "observe",
  );
  assertEquals(
    sentinelAttackToolPolicies.sentinel_port_scan.tier,
    "active-safe",
  );
  assertEquals(
    sentinelAttackToolPolicies.sentinel_command.tier,
    "state-changing",
  );
  assertEquals(
    sentinelAttackToolPolicies.sentinel_auth_test.tier,
    "credential",
  );
});
