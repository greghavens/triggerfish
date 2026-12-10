/**
 * Tests that secrets inside Error objects (message, stack, cause chain,
 * AggregateError members, custom properties) never reach the log line,
 * including the extra secret shapes masked only in Error-derived text.
 * All credential values here are fabricated.
 */
import { assert, assertEquals } from "@std/assert";
import { redactErrorText } from "../../../src/core/logger/redactor.ts";
import {
  createLogger,
  initLogger,
  shutdownLogger,
} from "../../../src/core/logger/logger.ts";
import type { FileWriter } from "../../../src/core/logger/writer.ts";

/** Fake credential matching the general `sk-` pattern. */
const FAKE_SK = "sk-" + "FAKEFAKEFAKEFAKE1234";
/** Fake credential matching the general `ghp_` pattern. */
const FAKE_GHP = "ghp_" + "FAKEFAKEFAKEFAKEFAKE12";

/** In-memory FileWriter for testing. */
function createTestWriter(): FileWriter & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    write(line: string): Promise<void> {
      lines.push(line);
      return Promise.resolve();
    },
    close(): Promise<void> {
      return Promise.resolve();
    },
  };
}

/** Log `{ operation, err }` at ERROR and return the emitted line. */
function logErrLine(err: unknown): string {
  const writer = createTestWriter();
  initLogger({ level: "INFO", fileWriter: writer, console: false });
  createLogger("errtest").error("operation failed", { operation: "op", err });
  shutdownLogger();
  assertEquals(writer.lines.length, 1);
  return writer.lines[0];
}

/** Parse the `err` record out of a `{ operation, err }` log line. */
function parseErr(line: string): Record<string, unknown> {
  const start = line.indexOf("operation failed ") + "operation failed ".length;
  const payload = JSON.parse(line.slice(start)) as Record<string, unknown>;
  return payload.err as Record<string, unknown>;
}

Deno.test("Logger error: secret in cause message and stack is redacted", () => {
  const root = new Error(`header was Bearer ${FAKE_GHP}`);
  const line = logErrLine(new Error("outer", { cause: root }));
  assert(!line.includes(FAKE_GHP), "cause secret must not reach the log line");
  const cause = parseErr(line).cause as Record<string, unknown>;
  assertEquals(cause.message, "«header was [REDACTED]»");
  assert(!String(cause.stack).includes(FAKE_GHP));
});

Deno.test("Logger error: secret custom properties are redacted", () => {
  const err = Object.assign(new Error("request failed"), {
    apiKey: "plain-looking-value",
    detail: `retry with ${FAKE_SK}`,
    response: { authorization: "Basic dXNlcjpwYXNzd29yZA==" },
  });
  const line = logErrLine(err);
  assert(!line.includes("plain-looking-value"), "secret-shaped key masked");
  assert(!line.includes(FAKE_SK), "credential text masked");
  assert(!line.includes("dXNlcjpwYXNzd29yZA"), "nested secret key masked");
  const out = parseErr(line);
  assertEquals(out.message, "«request failed»");
  assertEquals(out.apiKey, "[REDACTED]");
  assertEquals(out.detail, "«retry with [REDACTED]»");
  assertEquals(
    (out.response as Record<string, unknown>).authorization,
    "[REDACTED]",
  );
});

/**
 * Secret shapes the general redactor does not recognise. Each entry is
 * [label, text embedding the secret, fragment that must not survive].
 */
const ERROR_TEXT_SECRET_SHAPES: ReadonlyArray<
  readonly [string, string, string]
> = [
  [
    "URL query api_key",
    "https://api.example.test/v1/models?api_key=FAKEQUERYKEY0123456789",
    "FAKEQUERYKEY",
  ],
  [
    "URL query key=AIza (Google API key)",
    "https://generativelanguage.example.test/v1beta/models?key=AIza" +
    "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123",
    "AIzaFAKE",
  ],
  [
    "URL query access_token",
    "https://graph.example.test/me?fields=id&access_token=FAKEACCESSTOKEN0123",
    "FAKEACCESSTOKEN",
  ],
  [
    "URL query token",
    "https://hooks.example.test/notify?token=FAKEPLAINTOKEN0123&x=1",
    "FAKEPLAINTOKEN",
  ],
  [
    "URL query authorization",
    "https://x.example.test/cb?authorization=Bearer%20FAKEtokenFAKE",
    "FAKEtokenFAKE",
  ],
  [
    "URL userinfo password",
    "postgres://admin:FAKEpassw0rdFAKE@db.example.test:5432/app",
    "FAKEpassw0rd",
  ],
  [
    "Telegram /bot<id>:<token>/ path",
    "https://api.telegram.org/bot1234567890:FAKEFAKEFAKEFAKEFAKEFAKEFAK/sendMessage",
    "1234567890:FAKE",
  ],
  [
    "Slack webhook URL",
    // Assembled at runtime so secret scanners don't flag this fake fixture.
    [
      "https://hooks.slack.com",
      "services/T00FAKE00/B00FAKE00/FAKEFAKEFAKEFAKEFAKEFAKE",
    ]
      .join("/"),
    "B00FAKE00/FAKE",
  ],
  [
    "Discord webhook URL",
    "https://discord.com/api/webhooks/123456789012/FAKE-webhook_token",
    "FAKE-webhook_token",
  ],
  ["Slack xapp- token", "xapp-" + "1-A0FAKE-1234567890-fakefakefake", "A0FAKE"],
  ["x-api-key header", "x-api-key: FAKEHEADERKEY0123456789", "FAKEHEADERKEY"],
  [
    "Authorization: token header",
    "Authorization: token FAKEplainTOKEN0123456789",
    "FAKEplainTOKEN",
  ],
  [
    "aws_secret_access_key=",
    "aws_secret_access_key=FAKEwJalrXUtnFEMIK7MDENGbPxRfiCYFAKEKEY",
    "FAKEwJalr",
  ],
  ["password=", "login failed with password=FAKEhunter2pw", "FAKEhunter2pw"],
  ["short Bearer token", "sent Bearer FAKE123 upstream", "FAKE123"],
  [
    "JSON response body credentials",
    '{"error":"invalid","api_key":"FAKEJSONKEY0123","password":"FAKEpw99"}',
    "FAKEJSONKEY",
  ],
  [
    "Cookie header",
    "Cookie: session=FAKEsessionCOOKIE0123; theme=dark",
    "FAKEsession",
  ],
  [
    "Set-Cookie header",
    "set-cookie: sid=FAKEsidCOOKIE0123; Path=/",
    "FAKEsidCOOKIE",
  ],
  [
    "PEM private-key block",
    "-----BEGIN RSA PRIV" +
    "ATE KEY-----\nMIIEFAKEFAKEFAKEFAKE\nFAKEline2\n-----END RSA PRIV" +
    "ATE KEY-----",
    "MIIEFAKE",
  ],
  [
    "PEM block cut before its END line",
    "-----BEGIN PRIV" + "ATE KEY-----\nMIIEFAKEcut",
    "MIIEFAKEcut",
  ],
  [
    "Discord Bot token",
    "Bot MTFAKEFAKEFAKEFAKEFAKE.GFAKEx.FAKEFAKEFAKEFAKEFAKEFAKEFAKE",
    "MTFAKEFAKE",
  ],
  [
    "session_id query parameter",
    "https://x.example.test/a?session_id=FAKEsessID0123",
    "FAKEsessID",
  ],
  ["numeric-looking secret with letters", "password=1234abcd", "1234abcd"],
  ["numeric password", "login failed: password=736251", "736251"],
  ["zero-padded numeric pwd", "pwd=00000417", "00000417"],
  ["numeric api_key", "api_key=8473625190837465", "8473625190837465"],
  ["numeric client_secret", "client_secret=5647382910", "5647382910"],
  [
    "32-digit access_token",
    "access_token=91827364559182736455918273645591",
    "9182736455",
  ],
  [
    "numeric OAuth/OTP ?code=",
    "https://x.test/cb?code=482913&state=1",
    "482913",
  ],
  ["numeric ?token=", "https://x.test/verify?token=615243", "615243"],
  [
    "numeric ?session_id=",
    "https://x.test/a?session_id=9876543210",
    "9876543210",
  ],
  ["numeric ?sig=", "https://x.test/a?sig=5544332211", "5544332211"],
  ["numeric Authorization header", "Authorization: 81726354", "81726354"],
  ["numeric Bearer token", "sent Bearer 172839 upstream", "172839"],
  [
    "count-like name with over 9 digits",
    "max_tokens: 1234567890123",
    "1234567890123",
  ],
  [
    "numeric token after a non-secret pair",
    "status: failed token=665544",
    "665544",
  ],
  [
    "token value after a status-like prefix",
    "token: expiredFAKE0123",
    "expiredFAKE0123",
  ],
];

for (const [label, text, fragment] of ERROR_TEXT_SECRET_SHAPES) {
  Deno.test(`Logger error: masks ${label} in message, stack, and cause`, () => {
    const root = new TypeError(`error sending request for url (${text})`);
    const err = new Error(`request failed: ${text}`, { cause: root });
    const line = logErrLine(err);
    assert(!line.includes(fragment), `${label} leaked: ${line}`);
    assert(line.includes("[REDACTED"), "mask marker present");
  });
}

Deno.test("redactErrorText: leaves ordinary error text and stacks intact", () => {
  const ordinary = [
    "Session not found: abc",
    "connect ECONNREFUSED 127.0.0.1:5432",
    "error sending request for url (https://api.example.test/v1?page=2)",
    "Basic auth failed",
    "    at getToken (file:///repo/src/core/secrets/token_store.ts:12:3)",
    "    at auth (file:///repo/src/integrations/google/auth.ts:44:9)",
    "max_tokens: 100000 > 64000, which is the maximum allowed",
    "Request too large: input_tokens=250000 limit=200000",
    "Invalid token: expired at 2026-12-01T00:00:00Z",
    "Vault token: permission denied",
    "credential: not found in keychain",
    "password: incorrect",
    "apiKey: undefined",
    "Authorization: denied for session abc123",
    "Bearer token is missing from the request",
    "https://x.test/cb?error_code=access_denied&status_code=403&author=bob&keyword=fish",
    "rate limited (x-ratelimit-remaining-tokens: 0)",
    "tokenCount: 512",
    "token_limit=4096 exceeded",
    "token: expired",
    "secret: invalid",
    "password=unknown",
  ];
  for (const text of ordinary) assertEquals(redactErrorText(text), text);
});

Deno.test("redactErrorText: Cookie mask keeps the space after the colon", () => {
  assertEquals(redactErrorText("Cookie: sid=FAKE0123"), "Cookie: [REDACTED]");
  assertEquals(redactErrorText("Cookie: 123456"), "Cookie: [REDACTED]");
});
