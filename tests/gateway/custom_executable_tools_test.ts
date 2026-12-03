import { assertEquals, assertStringIncludes } from "@std/assert";
import { createCustomToolBindings } from "../../src/gateway/custom_tool_bindings.ts";

const owner = { isCurrentInteractiveOwner: () => true };

Deno.test("executable custom tools are defined, run, and removed by the owner", async () => {
  const dir = await Deno.makeTempDir({ mode: 0o700 });
  try {
    const bindings = createCustomToolBindings(dir);
    const define = await bindings.manage({
      action: "define",
      name: "custom_echo",
      kind: "command",
      command: "/bin/echo",
      args: ["hello"],
      description: "Echo the input.",
    }, owner);
    assertStringIncludes(define, "custom_echo");

    const run = JSON.parse(
      await bindings.manage({
        action: "run",
        name: "custom_echo",
        input: { args: [] },
      }, owner),
    );
    assertEquals(run.exitCode, 0);
    assertStringIncludes(run.stdout, "hello");

    const script = await bindings.manage({
      action: "define",
      name: "custom_python",
      kind: "script",
      language: "python",
      source: "import os;print('script-ok')",
      description: "Python echo.",
    }, owner);
    assertStringIncludes(script, "custom_python");
    const scriptRun = JSON.parse(
      await bindings.manage({
        action: "run",
        name: "custom_python",
        input: {},
      }, owner),
    );
    assertEquals(scriptRun.exitCode, 0);
    assertStringIncludes(scriptRun.stdout, "script-ok");

    assertEquals(
      JSON.parse(
        await bindings.manage({
          action: "remove",
          name: "custom_echo",
        }, owner),
      ).removed,
      true,
    );
    assertStringIncludes(
      await bindings.manage({
        action: "run",
        name: "custom_echo",
        input: {},
      }, owner),
      "not defined",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
