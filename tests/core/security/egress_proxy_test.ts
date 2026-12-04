import { assert, assertEquals, assertRejects } from "@std/assert";
import { createEgressProxy } from "../../../src/core/security/egress_proxy.ts";
import { safeFetch } from "../../../src/core/security/safe_fetch.ts";

// Local origins stand in for the policy-approved public address. Production
// always uses resolveAndCheck, which rejects these loopback addresses.
const approveLocal = () =>
  Promise.resolve({ ok: true as const, value: "127.0.0.1" });

Deno.test("pinned fetch: unresolvable hostname reaches only the approved TCP address", async () => {
  const requests: string[] = [];
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    (request) => {
      requests.push(request.url);
      return Response.json({ pinned: true });
    },
  );
  const url = `http://never-resolve.invalid:${server.addr.port}/data`;
  try {
    const response = await safeFetch(url, undefined, approveLocal);
    assert(response.ok);
    assertEquals(response.value.url, url);
    const clone = response.value.clone();
    assertEquals(clone.url, url);
    assertEquals(await response.value.json(), { pinned: true });
    assertEquals(await clone.json(), { pinned: true });
    assertEquals(requests, [url]);
  } finally {
    await server.shutdown();
  }
});

Deno.test("egress proxy: default policy rejects private IP before reaching the origin", async () => {
  let requests = 0;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => {
      requests++;
      return new Response("private data");
    },
  );
  const proxy = createEgressProxy();
  assert(proxy.ok);
  const client = Deno.createHttpClient({ proxy: { url: proxy.value.url } });
  try {
    await assertRejects(
      () => fetch(`http://127.0.0.1:${server.addr.port}/secret`, { client }),
      TypeError,
    );
    await assertRejects(
      () => fetch(`http://[::1]:${server.addr.port}/secret`, { client }),
      TypeError,
    );
    assertEquals(requests, 0);
  } finally {
    client.close();
    await proxy.value.close();
    await server.shutdown();
  }
});

Deno.test("egress proxy: resolver cannot trigger another hostname lookup", async () => {
  const proxy = createEgressProxy(() =>
    Promise.resolve({ ok: true, value: "unvalidated.example" })
  );
  assert(proxy.ok);
  const client = Deno.createHttpClient({ proxy: { url: proxy.value.url } });
  try {
    await assertRejects(
      () => fetch("http://never-resolve.invalid/", { client }),
      TypeError,
    );
  } finally {
    client.close();
    await proxy.value.close();
  }
});

Deno.test("egress proxy: HTTPS preserves hostname verification through the checked tunnel", async () => {
  // Public test certificates only; the CA is trusted by this client, never globally.
  const ca = await Deno.readTextFile(
    new URL("./fixtures/egress-ca.pem", import.meta.url),
  );
  const cert = await Deno.readTextFile(
    new URL("./fixtures/egress-server.pem", import.meta.url),
  );
  const key = await Deno.readTextFile(
    new URL("./fixtures/egress-server-key.pem", import.meta.url),
  );
  let requests = 0;
  const shutdown = new AbortController();
  const server = Deno.serve({
    signal: shutdown.signal,
    hostname: "127.0.0.1",
    port: 0,
    cert,
    key,
    onListen() {},
  }, () => {
    requests++;
    return new Response("verified TLS");
  });
  const proxy = createEgressProxy(approveLocal);
  assert(proxy.ok);
  const client = Deno.createHttpClient({
    caCerts: [ca],
    proxy: { url: proxy.value.url },
    poolMaxIdlePerHost: 0,
  });
  try {
    const response = await fetch(
      `https://public.example.test:${server.addr.port}/`,
      { client },
    );
    assertEquals(await response.text(), "verified TLS");
    const failure = await assertRejects(
      () =>
        fetch(`https://wrong.example.test:${server.addr.port}/`, { client }),
      TypeError,
    );
    const causes: string[] = [];
    for (
      let cause: unknown = failure;
      cause instanceof Error;
      cause = cause.cause
    ) {
      causes.push(cause.message);
    }
    assert(
      /certificate|NotValidForName|ALTNAME/i.test(causes.join(" ")),
      causes.join(" "),
    );
    assertEquals(requests, 1);
  } finally {
    client.close();
    await proxy.value.close();
    shutdown.abort();
    await server.finished;
  }
});

Deno.test("pinned fetch: cancellation closes a streaming tunnel", async () => {
  const cancelled = Promise.withResolvers<void>();
  const shutdown = new AbortController();
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, signal: shutdown.signal, onListen() {} },
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("ready\n"));
            // A pending write lets the server observe the consumer disconnect.
            heartbeat = setInterval(
              () => controller.enqueue(new Uint8Array([10])),
              50,
            );
          },
          cancel() {
            clearInterval(heartbeat);
            cancelled.resolve();
          },
        }),
      ),
  );
  try {
    const response = await safeFetch(
      `http://never-resolve.invalid:${server.addr.port}/events`,
      undefined,
      approveLocal,
    );
    assert(response.ok);
    const reader = response.value.body!.getReader();
    assertEquals(
      new TextDecoder().decode((await reader.read()).value),
      "ready\n",
    );
    await reader.cancel();
    timeout = setTimeout(
      () => cancelled.reject(new Error("The upstream stayed connected")),
      2000,
    );
    await cancelled.promise;
  } finally {
    clearInterval(heartbeat);
    clearTimeout(timeout);
    shutdown.abort();
    await server.finished;
  }
});

Deno.test("pinned fetch: response consumption closes transport without truncation", async () => {
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    () => new Response("complete response"),
  );
  try {
    const response = await safeFetch(
      `http://never-resolve.invalid:${server.addr.port}/`,
      undefined,
      approveLocal,
    );
    assert(response.ok);
    assertEquals(await response.value.text(), "complete response");
  } finally {
    await server.shutdown();
  }
});

async function readProxyFrame(socket: Deno.Conn, length: number) {
  const frame = new Uint8Array(length);
  let offset = 0;
  while (offset < length) {
    const received = await socket.read(frame.subarray(offset));
    if (received === null) break;
    offset += received;
  }
  return [...frame.subarray(0, offset)];
}

for (const direction of ["outbound", "inbound"] as const) {
  Deno.test(`browser egress: revocation stops ${direction} bytes on an established tunnel`, async () => {
    const origin = Deno.listen({ hostname: "127.0.0.1", port: 0 });
    const port = origin.addr.port;
    let authorized = true;
    const proxy = createEgressProxy(
      approveLocal,
      (host, requestPort) =>
        authorized && host === "127.0.0.1" && requestPort === port,
    );
    assert(proxy.ok);
    const socket = await Deno.connect({
      hostname: "127.0.0.1",
      port: Number(new URL(proxy.value.url).port),
    });
    let peer: Deno.Conn | undefined;
    try {
      await socket.write(new Uint8Array([5, 1, 0]));
      assertEquals(await readProxyFrame(socket, 2), [5, 0]);
      await socket.write(
        new Uint8Array([5, 1, 0, 1, 127, 0, 0, 1, port >> 8, port & 255]),
      );
      assertEquals((await readProxyFrame(socket, 10))[1], 0);
      peer = await origin.accept();
      const [sender, receiver] = direction === "outbound"
        ? [socket, peer]
        : [peer, socket];
      await sender.write(new Uint8Array([1]));
      assertEquals(await readProxyFrame(receiver, 1), [1]);
      authorized = false;
      await sender.write(new Uint8Array([2]));
      assertEquals(await readProxyFrame(receiver, 1), []);
    } finally {
      peer?.close();
      socket.close();
      origin.close();
      await proxy.value.close();
    }
  });
}
