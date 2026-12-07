import { assert, assertEquals } from "@std/assert";
import {
  compareHttpObservations,
  cookiesFromSetCookie,
  crawlSite,
  createSentinelCookieJar,
  performHttpExchange,
} from "../../src/sentinel/attack_http.ts";

Deno.test("cookie parsing respects domain, path, and expiry", () => {
  const url = new URL("https://app.example/login/step");
  const cookie = cookiesFromSetCookie(
    url,
    "sid=abc; Path=/; HttpOnly; Secure; Max-Age=60",
    1_000,
  );
  assert(cookie);
  assertEquals(cookie?.domain, "app.example");
  assertEquals(cookie?.path, "/");
  assertEquals(cookie?.secure, true);
  assertEquals(cookie?.httpOnly, true);
  assertEquals(cookie?.expiresAt, 61_000);
  assertEquals(
    cookiesFromSetCookie(
      url,
      "bad=1; Domain=other.example",
      1_000,
    ),
    undefined,
  );
});

Deno.test("cookie jar sends only matching cookies", () => {
  const jar = createSentinelCookieJar([
    {
      name: "root",
      value: "1",
      domain: "app.example",
      path: "/",
      secure: false,
      httpOnly: true,
    },
    {
      name: "admin",
      value: "2",
      domain: "app.example",
      path: "/admin",
      secure: false,
      httpOnly: true,
    },
    {
      name: "secure",
      value: "3",
      domain: "app.example",
      path: "/",
      secure: true,
      httpOnly: true,
    },
  ]);
  assertEquals(
    jar.header(new URL("http://app.example/admin/users")),
    "admin=2; root=1",
  );
  assertEquals(
    jar.header(new URL("https://app.example/")),
    "root=1; secure=3",
  );
  assertEquals(
    jar.header(new URL("http://other.example/")),
    "",
  );
});

Deno.test("HTTP comparison distinguishes an exact replay from a differential", () => {
  const base = {
    status: 200,
    body: "hello world from the application",
    headers: { "content-type": ["text/plain"] },
    durationMs: 12,
  };
  assertEquals(compareHttpObservations(base, { ...base }).verdict, "identical");
  const different = compareHttpObservations(base, {
    ...base,
    status: 500,
    body: "internal error",
    durationMs: 300,
  });
  assertEquals(different.verdict, "different");
  assertEquals(different.statusChanged, true);
  assertEquals(different.timingDeltaMs, 288);
  assertEquals(
    compareHttpObservations(base, { ...base, body: "" }).verdict,
    "inconclusive",
  );
});

async function withServer(
  handler: (request: Request) => Response | Promise<Response>,
  run: (base: string) => Promise<void>,
) {
  const server = Deno.serve({ hostname: "127.0.0.1", port: 0 }, handler);
  try {
    await run(`http://127.0.0.1:${(server.addr as Deno.NetAddr).port}`);
  } finally {
    await server.shutdown();
  }
}

Deno.test("stateful HTTP exchange follows redirects and keeps cookies", async () => {
  await withServer((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/login") {
      return new Response("redirect", {
        status: 302,
        headers: {
          location: "/home",
          "set-cookie": "sid=abc; Path=/; HttpOnly",
        },
      });
    }
    if (url.pathname === "/home") {
      return new Response(`cookie=${request.headers.get("cookie") ?? ""}`, {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    }
    return new Response("missing", { status: 404 });
  }, async (base) => {
    const jar = createSentinelCookieJar([]);
    const exchange = await performHttpExchange({
      url: new URL(`${base}/login`),
      method: "GET",
      headers: {},
      jar,
      followRedirects: true,
      maxRedirects: 3,
      timeoutMs: 5_000,
      allowUrl: (url) => url.hostname === "127.0.0.1",
    });
    assert(exchange);
    assertEquals(exchange?.status, 200);
    assert(exchange?.body.includes("sid=abc"));
    assertEquals(exchange?.redirects.length, 1);
    assertEquals(jar.cookies().length, 1);
  });
});

Deno.test("bounded crawl records same-origin links and forms", async () => {
  await withServer((request) => {
    const url = new URL(request.url);
    if (url.pathname === "/robots.txt") {
      return new Response("User-agent: *\nDisallow: /private\n", {
        status: 200,
      });
    }
    if (url.pathname === "/") {
      return new Response(
        `<html><title>Home</title>
        <a href="/a">A</a><form action="/submit" method="post"><input name="q"></form>
        <a href="https://elsewhere.example/x">X</a><a href="/private">P</a></html>`,
        { status: 200, headers: { "content-type": "text/html" } },
      );
    }
    if (url.pathname === "/a") {
      return new Response("<html><title>A</title></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    if (url.pathname === "/submit") {
      return new Response("ok", { status: 200 });
    }
    return new Response("private", { status: 200 });
  }, async (base) => {
    const start = new URL(`${base}/`);
    const crawl = await crawlSite({
      start,
      maxDepth: 1,
      maxPages: 10,
      timeoutMs: 5_000,
      respectRobots: true,
      allowUrl: (url) => url.host === start.host,
      hit: () => false,
    });
    assert(crawl);
    assertEquals(crawl?.pages.map(({ url }) => url).sort(), [
      `${base}/`,
      `${base}/a`,
    ]);
    assert(
      crawl?.endpoints.some(({ url, method }) =>
        url === `${base}/submit` && method === "POST"
      ),
    );
    assert(crawl?.skipped.includes(`${base}/private`));
  });
});
