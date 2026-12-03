import { assert, assertEquals } from "@std/assert";
import { buildBrowserToolDefinitions } from "../../src/tools/browser/executor/tools_defs.ts";

function definitions() {
  return new Map(
    buildBrowserToolDefinitions().map((tool) => [
      tool.name,
      tool,
    ]),
  );
}

Deno.test("browser tools expose caller scripts, response replacement, auth state, and external attach", () => {
  const tools = definitions();
  const evalTool = tools.get("browser_eval");
  const runCode = tools.get("browser_run_code");
  const route = tools.get("browser_route");
  const save = tools.get("browser_state_save");
  const load = tools.get("browser_state_load");
  const attach = tools.get("browser_attach");
  assert(evalTool && runCode && route && save && load && attach);
  for (
    const [tool, key] of [
      [evalTool, "script"],
      [runCode, "script"],
      [runCode, "file"],
      [route, "body"],
      [route, "content_type"],
      [save, "mode"],
      [attach, "cdp"],
    ] as const
  ) {
    assert(
      Object.hasOwn(tool.parameters, key),
      `${tool.name} is missing ${key}`,
    );
  }
  assertEquals(evalTool.parameters.expression.required, undefined);
  assertEquals(runCode.parameters.code.required, undefined);
  assertEquals(route.parameters.pattern.required, true);
});
