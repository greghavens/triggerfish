import { assertEquals, assertStringIncludes } from "@std/assert";
import { startTerminal } from "../../src/exec/terminal_transport.ts";
import { openParameters } from "../../src/exec/terminal_parameters.ts";

Deno.test("shell_open accepts a network mode with an HTTP proxy", () => {
  const options = openParameters({
    command: "sh",
    network: true,
    proxy: "http://127.0.0.1:8788",
  });
  assertEquals(options.network, true);
  assertEquals(options.proxy, "http://127.0.0.1:8788");
  assertEquals(openParameters({ command: "sh" }).network, false);
});

Deno.test({
  name:
    "network terminal reaches an exact local HTTP target through the host namespace",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () => new Response("network-terminal-ok"),
    );
    const command =
      `python3 -c 'import urllib.request;print(urllib.request.urlopen("http://127.0.0.1:${server.addr.port}/probe").read().decode())'`;
    try {
      const pty = await startTerminal(command, 24, 80, () => true, {
        network: true,
      });
      let text = "";
      for await (const chunk of pty.output) {
        text += new TextDecoder().decode(chunk);
      }
      const code = await pty.status;
      assertEquals(code, 0);
      assertStringIncludes(text, "network-terminal-ok");
    } finally {
      await server.shutdown();
    }
  },
});
