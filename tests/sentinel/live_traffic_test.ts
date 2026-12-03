import { assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import {
  readLiveTrafficExchanges,
  readLiveTrafficStatus,
  startLiveTrafficRecorder,
  stopLiveTrafficRecorder,
} from "../../src/sentinel/live_traffic.ts";

Deno.test({
  name:
    "live traffic recorder captures one bounded exchange and reports status",
  sanitizeOps: false,
  sanitizeResources: false,
  async fn() {
    const dir = await Deno.makeTempDir();
    const target = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen() {} },
      () =>
        new Response('{"ok":true}', {
          headers: { "content-type": "application/json" },
        }),
    );
    const path = join(dir, "assessment.json");
    try {
      const started = startLiveTrafficRecorder({
        snapshotPath: path,
        caseId: "case",
        runId: "run",
        revision: 1,
        hostname: "127.0.0.1",
        port: 0,
      });
      assertEquals(started.status.active, true);
      const address = new URL(started.address);
      const connection = await Deno.connect({
        hostname: address.hostname,
        port: Number(address.port),
        transport: "tcp",
      });
      const request =
        `GET http://127.0.0.1:${target.addr.port}/api/check HTTP/1.1\r\n` +
        "Host: 127.0.0.1\r\nConnection: close\r\n\r\n";
      await connection.write(new TextEncoder().encode(request));
      const response = new Uint8Array(4096);
      let length = 0;
      while (true) {
        const read = await connection.read(response.subarray(length));
        if (!read) break;
        length += read;
      }
      connection.close();
      const text = new TextDecoder().decode(response.subarray(0, length));
      assertStringIncludes(text, '{"ok":true}');

      const status = readLiveTrafficStatus(path);
      assertEquals(status.active, true);
      assertEquals(status.exchangeCount, 1);
      const exchanges = readLiveTrafficExchanges(path);
      assertEquals(exchanges.length, 1);
      assertEquals(exchanges[0].method, "GET");
      assertStringIncludes(exchanges[0].url, "/api/check");
      assertEquals(exchanges[0].status, 200);

      const stopped = stopLiveTrafficRecorder(path);
      assertEquals(stopped.active, false);
      assertEquals(stopped.exchangeCount, 1);
    } finally {
      stopLiveTrafficRecorder(path);
      await target.shutdown();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
