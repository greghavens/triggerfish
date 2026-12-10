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
