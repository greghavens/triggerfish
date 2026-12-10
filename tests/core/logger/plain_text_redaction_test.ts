/**
 * Tests that plain-string log content — the message template, string
 * arguments, and string values nested in context objects and arrays —
 * gets the same secret masking as Error text (without «» tagging), and
 * that the extended key=value shapes are masked in both. All credential
 * values here are fabricated.
 */
import { assert, assertEquals } from "@std/assert";
import {
  redactErrorText,
  redactLogText,
  redactSecretValue,
} from "../../../src/core/logger/redactor.ts";
import {
  createLogger,
  initLogger,
  shutdownLogger,
} from "../../../src/core/logger/logger.ts";
import type { FileWriter } from "../../../src/core/logger/writer.ts";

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

/** Log one INFO line built by `emit` and return it. */
function captureLine(emit: (log: ReturnType<typeof createLogger>) => void) {
  const writer = createTestWriter();
  initLogger({ level: "INFO", fileWriter: writer, console: false });
  emit(createLogger("plain"));
  shutdownLogger();
  assertEquals(writer.lines.length, 1);
  return writer.lines[0];
}

/**
 * Secret shapes with the fragment that must not survive. Covers the
 * shared rules added for plain strings: quoting styles, delimiters inside
 * values, spaced and dotted names, plus a sample of the Error-text rules.
 */
const SECRET_SHAPES: ReadonlyArray<readonly [string, string, string]> = [
  ["single-quoted JSON pair", "{'password': 'S3CRsq1'}", "S3CRsq1"],
  ["single-quoted value", "password='S3CRsq2'", "S3CRsq2"],
  ["backslash-escaped JSON", '{\\"password\\":\\"S3CResc\\"}', "S3CResc"],
  ["quoted value with spaces", '"password":"correct horse S3CRsp"', "S3CRsp"],
  ["quoted value with escaped quote", '"password":"ab\\"S3CReq"', "S3CReq"],
  ["value containing #", "password=ab#S3CRh", "S3CRh"],
  ["value starting with #", "password=#S3CRh2", "S3CRh2"],
  ["value starting with <", "password=<S3CRlt>", "S3CRlt"],
  ["value containing ,", "password=ab,S3CRc", "S3CRc"],
  ["value containing &", "password=ab&S3CRa", "S3CRa"],
  ["value containing ;", "password=ab;S3CRs", "S3CRs"],
  ["value containing )", "password=ab)S3CRp", "S3CRp"],
  ["value containing '", "password=ab'S3CRq", "S3CRq"],
  ["wide spacing", "password:        S3CRws", "S3CRws"],
  ["spaced name API key", "API key: S3CRapi", "S3CRapi"],
  ["spaced name secret key", "secret key: S3CRsk", "S3CRsk"],
  ["spaced name access key", "access key = S3CRak", "S3CRak"],
  ["spaced name api key=", "api key=S3CRak2", "S3CRak2"],
  ["dotted name", "token.value=S3CRdot", "S3CRdot"],
  ["multi-dotted name", "my.token.value=S3CRdot2", "S3CRdot2"],
  ["indexed name", "token[0]=S3CRidx", "S3CRidx"],
  ["empty-index name", "tokens[]=S3CRidx2", "S3CRidx2"],
  ["dotted config path", "db.password=S3CRdb", "S3CRdb"],
  ["numeric password", "password=736251", "736251"],
  ["URL query key", "https://x.test/v1?api_key=S3CRquery", "S3CRquery"],
  ["Authorization header", "Authorization: token S3CRauth", "S3CRauth"],
  ["Cookie header", "Cookie: sid=S3CRcookie", "S3CRcookie"],
  ["URL userinfo", "postgres://admin:S3CRpw@db.test/app", "S3CRpw"],
];

/** Text that must pass through unchanged, Error text or plain. */
const KEPT_TEXT: readonly string[] = [
  "    at resolveToken (file:///app/src/core/secrets/token_store.ts:41:17)",
  "Failed to read secrets.json: ENOENT",
  '{"thinking":{"type":"enabled","budget_tokens":4096},"streaming":false}',
  '{"operation":"wire","hasAccessToken":false,"hasVerifyToken":false}',
  "Secret reference unresolved: secret:openai_key",
  "use `{{secret:github_pat}}` in tool arguments",
  '{"key":"integrations.github","value":{"token":"secret:github_pat"}}',
  "https://x.test/v1?max_tokens=100&token_limit=5",
  "max_tokens: 100000 > 64000",
  "Invalid token: expired",
  "API key: missing",
];

for (const [label, text, fragment] of SECRET_SHAPES) {
  Deno.test(`redactLogText: masks ${label}`, () => {
    const out = redactLogText(`request failed: ${text} (retrying)`);
    assert(!out.includes(fragment), `${label} leaked: ${out}`);
    assert(out.includes("[REDACTED"), "mask marker present");
    // A Cookie header value runs to the end of the line by design.
    const keepsTail = !text.startsWith("Cookie");
    if (keepsTail) assert(out.endsWith(" (retrying)"), `prose kept: ${out}`);
  });
  Deno.test(`redactErrorText: masks ${label}`, () => {
    assert(!redactErrorText(text).includes(fragment));
  });
}

Deno.test("redactLogText: leaves ordinary and diagnostic text unchanged", () => {
  for (const text of KEPT_TEXT) assertEquals(redactLogText(text), text);
});

Deno.test("redactLogText: masks only the value, keeping punctuation", () => {
  assertEquals(redactLogText("password=736251."), "password=[REDACTED].");
  assertEquals(
    redactLogText('{"password":"a b","n":1}'),
    '{"password":"[REDACTED]","n":1}',
  );
  assertEquals(
    redactLogText("user=bob password=S3CRx token=S3CRy"),
    "user=bob password=[REDACTED] token=[REDACTED]",
  );
  assertEquals(
    redactLogText("password=S3CRa;secret=S3CRb"),
    "password=[REDACTED]",
  );
});

Deno.test("Logger: secret shapes in the message template are masked", () => {
  const line = captureLine((log) =>
    log.info("connecting to postgres://admin:S3CRmsg@db.test/app")
  );
  assert(!line.includes("S3CRmsg"), line);
  assert(line.includes("postgres://admin:[REDACTED]@db.test/app"), line);
});

Deno.test("Logger: secret shapes in string arguments are masked", () => {
  const line = captureLine((log) =>
    log.info("upstream said", "api_key=S3CRarg")
  );
  assert(line.endsWith("upstream said api_key=[REDACTED]\n"), line);
});

Deno.test("Logger: { error: err.message } strings are masked", () => {
  const message = new Error("GET https://x.test/v1?key=S3CRerr failed").message;
  const line = captureLine((log) =>
    log.error("fetch failed", { operation: "fetchModels", error: message })
  );
  assert(!line.includes("S3CRerr"), line);
  assert(
    line.includes('"error":"GET https://x.test/v1?key=[REDACTED] failed"'),
  );
});

Deno.test("Logger: nested string values and array items are masked", () => {
  const line = captureLine((log) =>
    log.info("batch", {
      operation: "op",
      detail: { attempts: ["password=S3CRarr", { note: "Cookie: a=S3CRobj" }] },
    })
  );
  assert(!line.includes("S3CRarr") && !line.includes("S3CRobj"), line);
});

Deno.test("Logger: plain-string masking adds no «» tagging", () => {
  const line = captureLine((log) =>
    log.info("x password=S3CRtag", { note: "token=S3CRtag2" })
  );
  assert(!line.includes("«") && !line.includes("»"), line);
});

Deno.test("Logger: object keys are structure and are never rewritten", () => {
  const line = captureLine((log) =>
    log.info("cfg", { "password=S3CRkey": 1, ok: "fine" })
  );
  assert(line.includes('"password=S3CRkey":1'), line);
});

Deno.test("Logger: text without secret shapes is byte-identical", () => {
  const line = captureLine((log) =>
    log.info("Request body built", {
      operation: "buildChatRequestBody",
      note: "retrying after connection reset by peer (attempt 2/3)",
      url: "https://api.example.test/v1/messages?page=2",
    })
  );
  assert(
    line.endsWith(
      'Request body built {"operation":"buildChatRequestBody","note":"retrying after connection reset by peer (attempt 2/3)","url":"https://api.example.test/v1/messages?page=2"}\n',
    ),
    line,
  );
});

Deno.test("Logger: log.ext tagged fields keep their «» delimiters", () => {
  const line = captureLine((log) =>
    log.ext("INFO", "WS upgrade", { cookie: "Cookie: sid=S3CRext", ua: "curl" })
  );
  assert(!line.includes("S3CRext"), line);
  assert(line.includes("» ua=«curl»"), line);
});

Deno.test("redactSecretValue: plain strings keep detector semantics", () => {
  // Callers outside the logger use redactSecretValue as a secret detector;
  // only redactLogArgument (the logger path) applies the full rule set.
  assertEquals(redactSecretValue({ v: "password=736251" }), {
    v: "password=736251",
  });
});

Deno.test("Logger: an unclosed quoted secret is masked within its log.ext field", () => {
  // The quote never closes: the value is masked to the end of its own
  // field, and the following field is left as it was.
  const line = captureLine((log) =>
    log.ext("INFO", "WS upgrade", { body: '{"password":"S3CRopen', ua: "curl" })
  );
  assert(!line.includes("S3CRopen"), line);
  assert(
    line.endsWith('body=«{"password":"[REDACTED]» ua=«curl»\n'),
    line,
  );
});

Deno.test("Logger: an unclosed quoted secret in a plain message fails closed", () => {
  // Outside log.ext a » may come from the attacker, so it does not end
  // the value: the rest of the line is masked, delimiters kept.
  const line = captureLine((log) =>
    log.info('WS upgrade body=«{"password":"S3CRopen» ua=«S3CRua»')
  );
  assert(!line.includes("S3CR"), line);
  assert(
    line.endsWith('body=«{"password":"[REDACTED]»[REDACTED]«[REDACTED]»\n'),
    line,
  );
});

Deno.test("redactLogText: exemptions are judged on the whole value", () => {
  // Short references and status words stay; a long value is masked whole
  // even when its first characters look like an exempt value.
  assertEquals(
    redactLogText("token=secret:github_pat"),
    "token=secret:github_pat",
  );
  assertEquals(redactLogText("token: expired."), "token: expired.");
  const longValue = "secret:" + "a".repeat(200) + "#S3CRlong";
  assertEquals(
    redactLogText(`token=${longValue} next`),
    "token=[REDACTED] next",
  );
  const longQuoted = '"password":"expired' + " x".repeat(100) + ' S3CRq"';
  assertEquals(redactLogText(longQuoted), '"password":"[REDACTED]"');
});
