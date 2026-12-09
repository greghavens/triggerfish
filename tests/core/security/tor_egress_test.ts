/**
 * Tests for the Tor egress transport seam: SOCKSv5 framing, the egress
 * upstream registry, proxy dialing through an installed upstream, and
 * config section parsing.
 *
 * @module
 */

import { assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { createEgressProxy } from "../../../src/core/security/egress_proxy.ts";
import {
  encodeSocksAddress,
  socks5Connect,
} from "../../../src/core/security/socks5_client.ts";
import {
  getEgressUpstream,
  setEgressUpstream,
} from "../../../src/core/security/egress_upstream.ts";
import { readTorSection } from "../../../src/core/network/tor_transport.ts";
import { resolveAndCheck } from "../../../src/core/security/ssrf.ts";
import { safeFetchWithRedirects } from "../../../src/core/security/safe_fetch.ts";

// ─── SOCKSv5 address framing ──────────────────────────────────────

Deno.test("encodeSocksAddress: IPv4 literal becomes ATYPE 1 frame", () => {
  const frame = encodeSocksAddress("203.0.113.7");
  assertEquals(frame, new Uint8Array([1, 203, 0, 113, 7]));
});

Deno.test("encodeSocksAddress: compressed IPv6 expands to ATYPE 4 frame", () => {
  const frame = encodeSocksAddress("2001:db8::1");
  assertEquals(frame?.[0], 4);
  assertEquals(frame?.length, 17);
  // 2001:0db8:0000:...:0001
  assertEquals(frame?.[1], 0x20);
  assertEquals(frame?.[2], 0x01);
  assertEquals(frame?.[3], 0x0d);
  assertEquals(frame?.[4], 0xb8);
  assertEquals(frame?.[15], 0x00);
  assertEquals(frame?.[16], 0x01);
});

Deno.test("encodeSocksAddress: bracketed IPv6 literal is accepted", () => {
  const bare = encodeSocksAddress("2001:db8::1");
  const bracketed = encodeSocksAddress("[2001:db8::1]");
  assertEquals(bracketed, bare);
});

Deno.test("encodeSocksAddress: domain name becomes ATYPE 3 frame", () => {
  const frame = encodeSocksAddress("facebookcorewwwi.onion");
  const body = new TextEncoder().encode("facebookcorewwwi.onion");
  assertEquals(frame, new Uint8Array([3, body.length, ...body]));
});

Deno.test("encodeSocksAddress: malformed addresses return null", () => {
  assertEquals(encodeSocksAddress("not an address"), null);
  assertEquals(encodeSocksAddress("bad_domain!"), null);
  assertEquals(encodeSocksAddress(""), null);
  assertEquals(encodeSocksAddress("999.1.1.1"), null);
  assertEquals(encodeSocksAddress("2001:db8:1:2:3:4:5:6:7"), null);
  assertEquals(encodeSocksAddress("a".repeat(256)), null);
});

// ─── SOCKSv5 CONNECT handshake ────────────────────────────────────

/** Read exactly `count` bytes or return null on EOF. */
async function readExact(
  conn: Deno.TcpConn,
  count: number,
): Promise<Uint8Array | null> {
  const buf = new Uint8Array(count);
  let offset = 0;
  while (offset < count) {
    const read = await conn.read(buf.subarray(offset));
    if (read === null) return null;
    offset += read;
  }
  return buf;
}

/** Minimal SOCKSv5 proxy that accepts one CONNECT and echoes tunnel bytes. */
function startFakeSocksProxy(
  replyCode: number,
): { port: number; target: Promise<string>; close: () => void } {
  let resolveTarget!: (value: string) => void;
  const target = new Promise<string>((resolve) => {
    resolveTarget = resolve;
  });
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  void (async () => {
    for await (const conn of listener) {
      void (async () => {
        const greeting = await readExact(conn, 3);
        if (!greeting) return conn.close();
        await conn.write(new Uint8Array([5, 0]));
        const head = await readExact(conn, 4);
        if (!head) return conn.close();
        let address = "";
        if (head[3] === 1) {
          const body = await readExact(conn, 6);
          if (!body) return conn.close();
          address = `${body[0]}.${body[1]}.${body[2]}.${body[3]}:${
            (body[4] << 8) | body[5]
          }`;
        } else if (head[3] === 3) {
          const length = await readExact(conn, 1);
          if (!length) return conn.close();
          const body = await readExact(conn, length[0] + 2);
          if (!body) return conn.close();
          address = `${new TextDecoder().decode(body.subarray(0, length[0]))}:${
            (body[length[0]] << 8) | body[length[0] + 1]
          }`;
        } else if (head[3] === 4) {
          const body = await readExact(conn, 18);
          if (!body) return conn.close();
          const groups: string[] = [];
          for (let i = 0; i < 8; i++) {
            groups.push(
              ((body[i * 2] << 8) | body[i * 2 + 1]).toString(16),
            );
          }
          address = `[${groups.join(":")}]`;
        } else {
          return conn.close();
        }
        resolveTarget(address);
        const bound = new Uint8Array([
          5,
          replyCode,
          0,
          1,
          127,
          0,
          0,
          1,
          0x1f,
          0x90,
        ]);
        await conn.write(bound);
        if (replyCode !== 0) return conn.close();
        // Echo everything the client sends so framing alignment is observable.
        const echo = new Uint8Array(1024);
        for (;;) {
          const count = await conn.read(echo);
          if (count === null) break;
          await conn.write(echo.subarray(0, count));
        }
        conn.close();
      })();
    }
  })();
  return {
    port: listener.addr.port,
    target,
    close: () => listener.close(),
  };
}

Deno.test("socks5Connect: literal IPv4 CONNECT reaches the target", async () => {
  const proxy = startFakeSocksProxy(0);
  try {
    const conn = await socks5Connect(
      "198.51.100.9",
      443,
      { hostname: "127.0.0.1", port: proxy.port },
    );
    try {
      const target = await proxy.target;
      assertEquals(target, "198.51.100.9:443");
      await conn.write(new Uint8Array([0xde, 0xad]));
      const echoed = new Uint8Array(2);
      assertEquals(await conn.read(echoed), 2);
      assertEquals(echoed, new Uint8Array([0xde, 0xad]));
    } finally {
      conn.close();
    }
  } finally {
    proxy.close();
  }
});

Deno.test("socks5Connect: domain CONNECT sends ATYPE 3 for remote resolution", async () => {
  const proxy = startFakeSocksProxy(0);
  try {
    const conn = await socks5Connect(
      "facebookcorewwwi.onion",
      80,
      { hostname: "127.0.0.1", port: proxy.port },
    );
    try {
      assertEquals(await proxy.target, "facebookcorewwwi.onion:80");
    } finally {
      conn.close();
    }
  } finally {
    proxy.close();
  }
});

Deno.test("socks5Connect: CONNECT refusal code raises", async () => {
  const proxy = startFakeSocksProxy(0x02); // connection not allowed
  try {
    await assertRejects(
      () =>
        socks5Connect("198.51.100.9", 443, {
          hostname: "127.0.0.1",
          port: proxy.port,
        }),
      Error,
      "code 2",
    );
  } finally {
    proxy.close();
  }
});

// ─── Egress upstream registry + proxy integration ─────────────────

const approveLocal = () =>
  Promise.resolve({ ok: true as const, value: "127.0.0.1" });

Deno.test("egress upstream: registry install and clear", () => {
  assertEquals(getEgressUpstream(), null);
  const dialer = () => Promise.reject(new Error("unused"));
  setEgressUpstream(dialer);
  assertEquals(getEgressUpstream(), dialer);
  setEgressUpstream(null);
  assertEquals(getEgressUpstream(), null);
});

Deno.test("egress proxy: installed upstream receives the pinned literal address", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("via-tor"),
  );
  const calls: Array<{ address: string; port: number }> = [];
  setEgressUpstream(async (hostname, port) => {
    calls.push({ address: hostname, port });
    // Stand in for the tor SOCKS tunnel: deliver bytes to the origin.
    return await Deno.connect({ hostname, port });
  });
  const proxy = createEgressProxy(approveLocal);
  try {
    assertEquals(proxy.ok, true);
    if (!proxy.ok) return;
    const client = Deno.createHttpClient({ proxy: { url: proxy.value.url } });
    try {
      const response = await fetch(
        `http://never-resolve.invalid:${server.addr.port}/tor`,
        { client },
      );
      assertEquals(await response.text(), "via-tor");
      assertEquals(calls, [{ address: "127.0.0.1", port: server.addr.port }]);
    } finally {
      client.close();
    }
  } finally {
    setEgressUpstream(null);
    if (proxy.ok) await proxy.value.close();
    await server.shutdown();
  }
});

Deno.test("egress proxy: onion hostname reaches the upstream dialer unresolved", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("onion-via-tor"),
  );
  const calls: string[] = [];
  setEgressUpstream(async (hostname, port) => {
    calls.push(hostname);
    // Stand in for the tor tunnel: deliver bytes to the origin directly.
    return await Deno.connect({ hostname: "127.0.0.1", port });
  });
  const proxy = createEgressProxy();
  try {
    assertEquals(proxy.ok, true);
    if (!proxy.ok) return;
    const client = Deno.createHttpClient({ proxy: { url: proxy.value.url } });
    try {
      const response = await fetch(
        `http://facebookcorewwwi.onion:${server.addr.port}/tor`,
        { client },
      );
      assertEquals(await response.text(), "onion-via-tor");
      // The hostname must arrive untouched: regular DNS cannot resolve it.
      assertEquals(calls, ["facebookcorewwwi.onion"]);
    } finally {
      client.close();
    }
  } finally {
    setEgressUpstream(null);
    if (proxy.ok) await proxy.value.close();
    await server.shutdown();
  }
});

Deno.test("resolveAndCheck: direct egress refuses onion names before host DNS", async () => {
  const result = await resolveAndCheck("facebookcorewwwi.onion");
  assertEquals(result.ok, false);
});

Deno.test("safe fetch: onion URL flows through the upstream dialer unresolved", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("onion-page"),
  );
  const calls: string[] = [];
  setEgressUpstream(async (hostname, port) => {
    calls.push(hostname);
    // Stand in for the tor tunnel: deliver bytes to the origin directly.
    return await Deno.connect({ hostname: "127.0.0.1", port });
  });
  try {
    const response = await safeFetchWithRedirects(
      `http://facebookcorewwwi.onion:${server.addr.port}/`,
    );
    assertEquals(response.ok, true);
    if (response.ok) {
      assertEquals(await response.value.text(), "onion-page");
    }
    assertEquals(calls, ["facebookcorewwwi.onion"]);
  } finally {
    setEgressUpstream(null);
    await server.shutdown();
  }
});

Deno.test("egress proxy: upstream tunnel failure denies the connection", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      throw new Error("origin must not be reached");
    },
  );
  let requests = 0;
  const countingServer = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      requests++;
      return new Response("unreachable");
    },
  );
  setEgressUpstream(() => Promise.reject(new Error("tor transport not ready")));
  const proxy = createEgressProxy(approveLocal);
  try {
    assertEquals(proxy.ok, true);
    if (!proxy.ok) return;
    const client = Deno.createHttpClient({ proxy: { url: proxy.value.url } });
    try {
      await assertRejects(
        () =>
          fetch(`http://never-resolve.invalid:${countingServer.addr.port}/x`, {
            client,
          }),
        TypeError,
      );
      assertEquals(requests, 0);
    } finally {
      client.close();
    }
  } finally {
    setEgressUpstream(null);
    if (proxy.ok) await proxy.value.close();
    await server.shutdown();
    await countingServer.shutdown();
  }
});

// ─── Config section parsing ───────────────────────────────────────

Deno.test("readTorSection: absent config defaults to direct egress", () => {
  assertEquals(readTorSection({}), {
    mode: "direct",
    managed: true,
    binary: undefined,
    socksPort: undefined,
    controlPort: undefined,
    failClosed: true,
    bootstrapTimeoutMs: undefined,
  });
});

Deno.test("readTorSection: tor mode reads managed daemon overrides", () => {
  const section = readTorSection({
    network: {
      egress: {
        mode: "tor",
        tor: {
          managed: false,
          binary: "/opt/tor/bin/tor",
          socks_port: 19050,
          control_port: 19051,
          fail_closed: false,
          bootstrap_timeout_ms: 45000,
        },
      },
    },
  });
  assertEquals(section.mode, "tor");
  assertEquals(section.managed, false);
  assertEquals(section.binary, "/opt/tor/bin/tor");
  assertEquals(section.socksPort, 19050);
  assertEquals(section.controlPort, 19051);
  assertEquals(section.failClosed, false);
  assertEquals(section.bootstrapTimeoutMs, 45000);
});

Deno.test("readTorSection: unknown mode values fall back to direct", () => {
  const section = readTorSection({ network: { egress: { mode: "vpn" } } });
  assertEquals(section.mode, "direct");
  assertEquals(section.failClosed, true);
  assertStringIncludes(JSON.stringify(section), "direct");
});

Deno.test("protected DNS pins the SOCKS resolver answer and rejects private addresses", async () => {
  const { resolveSocksAddress } = await import(
    "../../../src/core/security/socks5_client.ts"
  );
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const names: string[] = [];
  const serve = (async () => {
    for (const addr of [[93, 184, 216, 34], [127, 0, 0, 1]]) {
      using client = await listener.accept();
      assertEquals(await readExact(client, 3), new Uint8Array([5, 1, 0]));
      await client.write(new Uint8Array([5, 0]));
      const header = await readExact(client, 5);
      assertEquals(header?.slice(0, 4), new Uint8Array([5, 240, 0, 3]));
      names.push(
        new TextDecoder().decode(
          (await readExact(client, header![4] + 2))!.slice(0, -2),
        ),
      );
      await client.write(new Uint8Array([5, 0, 0, 1, ...addr, 0, 0]));
    }
  })();
  try {
    setEgressUpstream(
      () => Promise.reject(Error("unused")),
      (name) => resolveSocksAddress(name, listener.addr),
    );
    assertEquals(await resolveAndCheck("records.invalid"), {
      ok: true,
      value: "93.184.216.34",
    });
    assertEquals((await resolveAndCheck("private.invalid")).ok, false);
    await serve;
    assertEquals(names, ["records.invalid", "private.invalid"]);
  } finally {
    setEgressUpstream(null);
    listener.close();
    await serve.catch(() => {});
  }
});

Deno.test("cold start installs fail-closed policy before managed startup and retains it on failure", async () => {
  const { createTorNetworkController } = await import(
    "../../../src/gateway/startup/services/tor_network.ts"
  );
  const { toolIsolationRequired } = await import(
    "../../../src/core/security/tool_egress_proxy.ts"
  );
  const baseDir = await Deno.makeTempDir();
  const controller = createTorNetworkController({
    baseDir,
    configPath: baseDir + "/config",
    broadcast() {},
    config: {
      network: {
        egress: { mode: "tor", tor: { binary: baseDir + "/missing-tor" } },
      },
    },
  });
  try {
    const start = controller.applyConfig();
    assertEquals(toolIsolationRequired(), true);
    assertEquals(typeof getEgressUpstream(), "function");
    await assertRejects(() => start);
    await assertRejects(
      () => getEgressUpstream()!("93.184.216.34", 443),
      Error,
      "unavailable",
    );
    assertEquals((await resolveAndCheck("records.invalid")).ok, false);
  } finally {
    await controller.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test("external Tor mode checks the configured local listener without spawning a child", async () => {
  const { createTorNetworkController } = await import(
    "../../../src/gateway/startup/services/tor_network.ts"
  );
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const handshake = (async () => {
    using conn = await listener.accept();
    assertEquals(await readExact(conn, 3), new Uint8Array([5, 1, 0]));
    await conn.write(new Uint8Array([5, 0]));
  })();
  const baseDir = await Deno.makeTempDir();
  const controller = createTorNetworkController({
    baseDir,
    configPath: baseDir + "/config",
    config: {
      network: {
        egress: {
          mode: "tor",
          tor: {
            managed: false,
            binary: baseDir + "/absent",
            socks_port: listener.addr.port,
          },
        },
      },
    },
    broadcast() {},
  });
  try {
    await controller.applyConfig();
    await handshake;
    assertEquals(controller.statusView().state, "connected");
    await assertRejects(
      () => Deno.stat(baseDir + "/tor-data"),
      Deno.errors.NotFound,
    );
  } finally {
    listener.close();
    await controller.shutdown();
    await Deno.remove(baseDir, { recursive: true });
  }
});

Deno.test({
  name: "bootstrap timeout reaps the managed process before returning",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const { createTorTransport } = await import(
      "../../../src/core/network/tor_transport.ts"
    );
    const dir = await Deno.makeTempDir();
    const command = dir + "/managed-fixture";
    const pidFile = command + ".pid";
    await Deno.writeTextFile(
      command,
      '#!/bin/sh\nprintf "%s" "$$" > "$0.pid"\nexec sleep 60\n',
      { mode: 0o700 },
    );
    const transport = createTorTransport({
      torPath: command,
      dataDir: dir,
      bootstrapTimeoutMs: 100,
    });
    try {
      await assertRejects(() => transport.start(), Error, "bootstrap timeout");
      const pid = (await Deno.readTextFile(pidFile)).trim();
      await assertRejects(
        () => Deno.stat("/proc/" + pid),
        Deno.errors.NotFound,
      );
    } finally {
      await transport.stop();
      await Deno.remove(dir, { recursive: true });
    }
  },
});
