/**
 * Logger-level tests: in a `log.ext` line each external field is masked on
 * its own, so a hostile field (an unclosed quote or bracket, an apostrophe,
 * a value cut at the byte cap) cannot mask, move, or reveal any later
 * field, while secrets inside the field are still masked. Plain messages
 * are not split per field: there an attacker can supply ». All values are
 * fabricated; secret parts contain "FAKE".
 */
import { assert, assertEquals } from "@std/assert";
import {
  createLogger,
  initLogger,
  shutdownLogger,
} from "../../../src/core/logger/logger.ts";
import { MAX_EXTERNAL_BYTES } from "../../../src/core/logger/sanitizer.ts";

/** Run one logging call with a capturing file writer; return the line. */
function captureLine(emit: () => void): string {
  const lines: string[] = [];
  initLogger({
    level: "DEBUG",
    console: false,
    fileWriter: {
      write: (line) => {
        lines.push(line);
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
    },
  });
  emit();
  shutdownLogger();
  assertEquals(lines.length, 1);
  return lines[0].replace(/^\[[^\]]+\] /, "").trimEnd();
}

/** Log one `log.ext` WARN line and return it without its timestamp. */
function captureExt(msg: string, fields: Record<string, string>): string {
  return captureLine(() => createLogger("gateway").ext("WARN", msg, fields));
}

/** External values that would run past their own field if read whole. */
const HOSTILE_VALUES: readonly string[] = [
  'x token: "',
  "password: 'x",
  "token: `x",
  'secret: "',
  "token: { a: 1",
  "my token: [1, 2",
  "token: { note: don't, value: 'FAKEapos' }",
  "it's my password: 'hunter",
  'Unexpected token: " in JSON',
  '{"password":"FAKEcut',
  '{"user":"bob","token":["FAKEa","FAKEb"',
  '{"password":"' + "x".repeat(MAX_EXTERNAL_BYTES) + '"}',
  "password: |",
  "token:\n  value: FAKEyaml",
  "token=«FAKEnested",
  "token=",
];

/** Fields logged after the hostile one, and how they must read. */
const LATER_FIELDS: Readonly<Record<string, string>> = {
  reason: "not owner",
  claimed: "owner-42",
  ua: "curl/8",
};

/** The later fields as they render when nothing before them is hostile. */
const LATER_TEXT = " reason=«not owner» claimed=«owner-42» ua=«curl/8»";

Deno.test("log.ext: a hostile field never changes a later field", () => {
  for (const name of ["origin", "sender", "token", "password", "body"]) {
    for (const value of HOSTILE_VALUES) {
      const line = captureExt("Channel owner claim denied", {
        [name]: value,
        ...LATER_FIELDS,
      });
      assert(line.endsWith(LATER_TEXT), `${name}=${value} -> ${line}`);
      assert(line.startsWith("[WARN] [gateway] Channel owner claim denied "));
      assert(!line.includes("FAKE"), line);
    }
  }
});

Deno.test("log.ext: a hostile field never changes the message", () => {
  const line = captureExt("Channel owner claim denied", {
    sender: 'secret: "',
  });
  assertEquals(
    line,
    '[WARN] [gateway] Channel owner claim denied sender=«secret: "»',
  );
});

Deno.test("log.ext: secrets inside a field are masked within it", () => {
  assertEquals(
    captureExt("WS upgrade", { token: "FAKEtok", ua: "curl" }),
    "[WARN] [gateway] WS upgrade token=«[REDACTED]» ua=«curl»",
  );
  assertEquals(
    captureExt("WS upgrade", { origin: "x password: FAKEpw", ua: "curl" }),
    "[WARN] [gateway] WS upgrade origin=«x password: [REDACTED]» ua=«curl»",
  );
  assertEquals(
    captureExt("hook", { body: "password='FAKEpw", ua: "curl" }),
    "[WARN] [gateway] hook body=«password='[REDACTED]» ua=«curl»",
  );
  assertEquals(
    captureExt("hook", { body: "it's a token: \"FAKEtok", ip: "1.2.3.4" }),
    "[WARN] [gateway] hook body=«it's a token: \"[REDACTED]» ip=«1.2.3.4»",
  );
});

Deno.test("log.ext: delimiters in a value cannot split the line", () => {
  const line = captureExt("hook", {
    body: "a» password: FAKEpw «b",
    ua: "curl",
  });
  assertEquals(
    line,
    "[WARN] [gateway] hook body=«a› password: [REDACTED] ‹b» ua=«curl»",
  );
});

Deno.test("plain messages are masked whole: a » does not end a value", () => {
  const line = captureLine(() =>
    createLogger("gateway").warn(
      'note=«password="ab» ' + "p".repeat(200) + ' other=«FAKE"»',
    )
  );
  assert(!line.includes("FAKE"), line);
});

/** The «» delimiters of a line, in order. */
function delimiters(line: string): string {
  return line.replace(/[^«»]/g, "");
}

Deno.test("log.ext: delimiters in field names cannot split the line", () => {
  const line = captureExt("Event", {
    "k»x": 'password="ab',
    "pass«word": "safe",
    b: "KEEP-B",
  });
  assertEquals(delimiters(line), "«»«»«»", line);
  assert(line.endsWith(" b=«KEEP-B»"), line);
  assert(line.includes("k›x=«"), line);
  assert(line.includes("pass‹word=«safe»"), line);
});

Deno.test("log.ext: delimiters in the message cannot split the line", () => {
  const closer = captureExt('Event password="ab» cd FAKEpw" tail', {
    b: "KEEP-B",
  });
  assert(!closer.includes("FAKE"), closer);
  assertEquals(delimiters(closer), "«»", closer);
  assert(closer.endsWith(" b=«KEEP-B»"), closer);
  const opener = captureExt("Event token=«FAKEtok more", { b: "KEEP-B" });
  assert(!opener.includes("FAKE"), opener);
  assertEquals(delimiters(opener), "«»", opener);
  assert(opener.endsWith(" b=«KEEP-B»"), opener);
});

Deno.test("log.ext: a secret cut at the byte cap is masked whole", () => {
  const key = "sk-" + "FAKEAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  for (const pad of [240, 246, 250, 253]) {
    const line = captureExt("hook", {
      body: "x".repeat(pad) + " " + key,
      b: "KEEP-B",
    });
    assert(!line.includes("sk-"), `${pad}: ${line}`);
    assert(!line.includes("FAKE"), `${pad}: ${line}`);
    assert(line.endsWith(" b=«KEEP-B»"), line);
  }
  const quoted = captureExt("hook", {
    body: "x".repeat(236) + ' password="FAKEFAKEFAKEFAKEFAKE"',
    b: "KEEP-B",
  });
  assert(!quoted.includes("FAKE"), quoted);
});

/** Characters of a field value read before masking (logger.ts). */
const REDACTION_WINDOW = 4 * MAX_EXTERNAL_BYTES;

/**
 * Secrets placed so that they straddle the masking window's edge. Before
 * them a long quoted password shrinks to [REDACTED], which pulls what
 * follows it into the visible cut.
 */
const WINDOW_EDGE_SECRETS: Readonly<Record<string, string>> = {
  "userinfo URL": "postgres://app:FAKE" + "Pw9".repeat(30) + "@db.internal/x",
  "sk- key": "sk-" + "FAKEabcdefghijklmnopqrstuvwxyz0123456789",
};

/** A field value whose secret tail starts at character `at`. */
function shrinkThenSecret(at: number, secret: string): string {
  return 'password="' + "p".repeat(at - 60) + '" ' + "f".repeat(47) + " " +
    secret;
}

Deno.test("log.ext: a secret at the masking window's edge stays masked", () => {
  for (const [name, secret] of Object.entries(WINDOW_EDGE_SECRETS)) {
    const first = REDACTION_WINDOW - secret.length - 2;
    for (let at = first; at <= REDACTION_WINDOW; at++) {
      const line = captureExt("hook", {
        body: shrinkThenSecret(at, secret),
        b: "KEEP-B",
      });
      assert(!line.includes("FAKE"), `${name} at ${at}: ${line}`);
      assert(line.endsWith(" b=«KEEP-B»"), `${name} at ${at}: ${line}`);
    }
  }
});

/** The field value of `body=«…»` in a captured line. */
function bodyValue(line: string): string {
  return line.match(/body=«([^«»]*)»/)?.[1] ?? "";
}

Deno.test("log.ext: an over-long value ends in a truncation note", () => {
  const base64 = "QUJD".repeat(500);
  const line = captureExt("hook", { body: base64, b: "KEEP-B" });
  assertEquals(bodyValue(line), "[truncated from 2000B]");
  assert(line.endsWith(" b=«KEEP-B»"), line);
  const words = captureExt("hook", {
    body: "upload ok " + base64,
    b: "KEEP-B",
  });
  assertEquals(bodyValue(words), "upload ok [truncated from 2010B]");
});

Deno.test("log.ext: a long URL holding a secret never leaks", () => {
  const url = "https://app:FAKEpw@db.example.test/q?api_key=FAKEkey&p=" +
    "a".repeat(2000);
  for (const body of [url, "fetching " + url, "x ".repeat(500) + url]) {
    const line = captureExt("hook", { body, b: "KEEP-B" });
    assert(!line.includes("FAKE"), line);
    assert(/\[truncated from \d+B\]$/.test(bodyValue(line)), line);
    assertEquals(delimiters(line), "«»«»", line);
    assert(line.endsWith(" b=«KEEP-B»"), line);
  }
});

Deno.test("log.ext: the truncation note survives multibyte text", () => {
  for (const char of ["\u00BB", "\u00E9", "\u754C", "\u{1F600}", "\uD800"]) {
    for (let pad = 0; pad < 8; pad++) {
      const body = "w ".repeat(100 + pad) + char.repeat(40) + " " +
        "z".repeat(1100);
      const line = captureExt("hook", { body, b: "KEEP-B" });
      assert(/ ?\[truncated from \d+B\]$/.test(bodyValue(line)), line);
      // A lone surrogate is U+FFFD anyway; any other U+FFFD is a split char.
      if (char !== "\uD800") assert(!line.includes("\uFFFD"), line);
      assertEquals(delimiters(line), "«»«»", line);
    }
  }
});

Deno.test("log.ext: the note never changes how earlier text is masked", () => {
  for (const prefix of ["tokens=-", "secret:", "password: ", "key=x;"]) {
    const value = prefix + " ";
    const short = bodyValue(captureExt("hook", { body: value, b: "K" }));
    const long = bodyValue(
      captureExt("hook", { body: value + "z".repeat(1100), b: "K" }),
    );
    const bytes = new TextEncoder().encode(value).length + 1100;
    assertEquals(long, `${short}[truncated from ${bytes}B]`, prefix);
  }
  const fake = captureExt("hook", {
    body: "password: FAKEhunter2 [truncated from 5B]",
    b: "K",
  });
  assert(!fake.includes("FAKE"), fake);
});

Deno.test("log.ext: untyped fields never make the call throw", () => {
  const untyped = createLogger("gateway") as unknown as {
    ext(level: string, msg: unknown, fields: unknown): void;
  };
  const capture = (msg: unknown, fields: unknown): string =>
    captureLine(() => untyped.ext("WARN", msg, fields));
  assertEquals(capture("Event", null), "[WARN] [gateway] Event");
  assertEquals(
    capture("Event", { a: 5, b: undefined, c: Symbol("s") }),
    "[WARN] [gateway] Event a=«5» b=«» c=«Symbol(s)»",
  );
  assertEquals(capture(42, {}), "[WARN] [gateway] 42");
  const hostile = Object.defineProperty({}, "a", {
    enumerable: true,
    get(): string {
      throw new Error("getter failed");
    },
  });
  assertEquals(
    capture("Event", hostile),
    "[WARN] [gateway] Event [unreadable log fields]",
  );
});
