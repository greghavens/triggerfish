import { assert, assertEquals } from "@std/assert";
import { dirname, join } from "@std/path";
import { resolveGatewayTokenPath } from "../../src/cli/config/paths.ts";

Deno.test("headless CLI streams project results and honors invalid and timed-out requests", async () => {
  const local = await Deno.makeTempDir();
  const token = "fixture-gateway-token";
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      assertEquals(new URL(request.url).searchParams.get("token"), token);
      const { socket, response } = Deno.upgradeWebSocket(request);
      socket.onopen = () =>
        socket.send(JSON.stringify({ type: "connected", provider: "fixture" }));
      socket.onmessage = (message) => {
        const envelope = JSON.parse(String(message.data));
        if (envelope.type === "cancel") return;
        assertEquals(envelope.type, "coding");
        if (envelope.request.prompt === "wait") return;
        assertEquals(envelope.request.model, "fixture/test#deep");
        assertEquals(envelope.request.project, "sample");
        socket.send(
          JSON.stringify({
            type: "coding_result",
            project: "sample",
            text: "finished",
          }),
        );
        socket.send(JSON.stringify({ type: "turn_end" }));
      };
      return response;
    },
  );
  try {
    const tokenPath = resolveGatewayTokenPath(local);
    await Deno.mkdir(dirname(tokenPath), { recursive: true });
    await Deno.writeTextFile(tokenPath, token);
    await Deno.writeTextFile(join(local, "triggerfish.yaml"), "{}");
    const invoke = (extra: string[]) =>
      new Deno.Command(Deno.execPath(), {
        args: [
          "run",
          "-A",
          "src/cli/main.ts",
          "prompt",
          "--project=sample",
          "--model=fixture/test#deep",
          `--port=${server.addr.port}`,
          ...extra,
        ],
        env: { TRIGGERFISH_DATA_DIR: local },
        stdout: "piped",
        stderr: "piped",
      }).output();
    const ok = await invoke(["--json", "--", "test"]);
    assertEquals(ok.code, 0, new TextDecoder().decode(ok.stderr));
    assertEquals(
      JSON.parse(new TextDecoder().decode(ok.stdout)).text,
      "finished",
    );
    const invalid = await invoke([]);
    assertEquals(invalid.code, 2);
    const timeout = await invoke(["--timeout=1", "--", "wait"]);
    assertEquals(timeout.code, 124, new TextDecoder().decode(timeout.stderr));
    assert(new TextDecoder().decode(timeout.stderr).includes("timed out"));
  } finally {
    await server.shutdown();
    await Deno.remove(local, { recursive: true });
  }
});
