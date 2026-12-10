/**
 * Property tests: secret masking never consumes, moves, or adds a «»
 * provenance delimiter. Every secret rule (one sample each) is run with a
 * delimiter inserted at every position of the sample, through both the
 * plain-text and Error-text redactors, and through `log.ext` with
 * secret-shaped and ordinary field names. All values are fabricated; every
 * secret part contains "FAKE" and no other part does.
 */
import { assert, assertEquals } from "@std/assert";
import {
  redactErrorText,
  redactLogText,
} from "../../../src/core/logger/redactor.ts";
import {
  createLogger,
  initLogger,
  shutdownLogger,
} from "../../../src/core/logger/logger.ts";

/** One sample per secret rule (and per key=value reading mode). */
const RULE_SAMPLES: readonly string[] = [
  "Bearer FAKEbearerFAKE123",
  "sk-" + "FAKEFAKEFAKEFAKEFAKE12",
  "eyJ" + "FAKEFAKEFAKE.eyJFAKEFAKEFAKE.FAKEFAKE",
  "-----BEGIN PRIV" + "ATE KEY-----\nMIIFAKE\n-----END PRIV" + "ATE KEY-----",
  "-----BEGIN PRIV" + "ATE KEY----- MIIFAKE unterminated",
  "Cookie: sid=FAKEsid; theme=FAKEdark",
  "Set-Cookie: sid=FAKEset",
  "Authorization: Basic FAKEauth",
  "authorization=FAKEfield",
  "Proxy-Authorization: Bearer FAKEproxy",
  "https://user:FAKEpw@db.example.test/app",
  "https://api.example.test/bot123456:FAKEbotFAKE/getMe",
  "https://hooks.example.test/services/T01/B02/FAKEslack",
  "https://discord.example.test/api/webhooks/123/FAKEdiscord",
  "xapp-" + "1-FAKEFAKEFAKE",
  "AIza" + "FAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123",
  "Bot FAKEFAKEFAKEFAKEFAKEFAKE",
  "bearer FAKE12",
  "https://x.example.test/?token=FAKEquery&page=2",
  "password=FAKEkv",
  'password="FAKE double"',
  "password='FAKE single'",
  '{\\"password\\":\\"FAKEescaped\\"}',
  '{"token":["FAKEa","FAKEb"],"user":"bob"}',
  'password="multi\nline FAKE"',
  "API key: FAKEspaced",
  "client secret:FAKEclient",
  "token.value=FAKEdotted",
  "password=FAKEbang!!",
  "password=sk-" + "FAKEFAKEFAKEFAKEFAKE12+FAKEtail",
  'token: { value: "FAKEinline" }',
  "password: ['a]', 'FAKEsingle']",
  '{\\"token\\":{\\"a\\":\\"}\\",\\"b\\":\\"FAKEesc\\"}}',
  '{"prompt_tokens_details":{"cached_tokens":"FAKEcount"}}',
  "token=abc,password: FAKEglued",
  "token=abc;key: FAKEhidden",
  'token: Token { value: "FAKEtagged" }',
  'token: Map(1) { "v" => "FAKEmap" }',
  'token: { note: don\'t, value: "FAKEapos" }',
  'token="abc password="FAKEunterminated"',
  String.raw`{\\\"token\\\":\\\"FAKEdouble\\\"}`,
  "token:\n  value: FAKEyaml",
];

/** Delimiter tokens inserted into the samples: open, close, a boundary. */
const INSERTS: readonly string[] = ["«", "»", "»«", "» ua=«"];

/** The «» characters of a string, in order. */
function delimiters(text: string): string {
  return text.replace(/[^«»]/g, "");
}

/** Both string redactors under test. */
const REDACTORS: ReadonlyArray<readonly [string, (text: string) => string]> = [
  ["redactLogText", redactLogText],
  ["redactErrorText", redactErrorText],
];

for (const [name, redact] of REDACTORS) {
  Deno.test(`${name}: every rule keeps «» delimiters at every position`, () => {
    for (const sample of RULE_SAMPLES) {
      for (let at = 0; at <= sample.length; at++) {
        for (const insert of INSERTS) {
          const text = `«pre ${sample.slice(0, at)}${insert}${
            sample.slice(at)
          } post»`;
          const out = redact(text);
          assertEquals(delimiters(out), delimiters(text), `${text} -> ${out}`);
        }
      }
    }
  });

  Deno.test(`${name}: a whole sample inside one tag is masked`, () => {
    for (const sample of RULE_SAMPLES) {
      const out = redact(`«x ${sample} y» «z»`);
      assert(!out.includes("FAKE"), `${sample} -> ${out}`);
      assertEquals(delimiters(out), "«»«»", out);
    }
  });
}

/** Field names for log.ext: secret-shaped (masked by key=value) and plain. */
const FIELD_NAMES: readonly string[] = [
  "token",
  "authorization",
  "cookie",
  "password",
  "origin",
];

/** Log one `log.ext` line with the given fields and return it. */
function captureExtLine(fields: Record<string, string>): string {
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
  createLogger("webchat").ext("DEBUG", "WS upgrade", fields);
  shutdownLogger();
  assertEquals(lines.length, 1);
  return lines[0];
}

Deno.test("log.ext: every rule × field name leaves the line balanced", () => {
  for (const sample of RULE_SAMPLES) {
    for (const field of FIELD_NAMES) {
      const line = captureExtLine({ [field]: `pre ${sample}`, ua: "curl" });
      assertEquals(delimiters(line), "«»«»", line);
      assert(line.includes(`${field}=«`), line);
      assert(line.trimEnd().endsWith(" ua=«curl»"), line);
      assert(!line.includes("FAKE"), line);
    }
  }
});

Deno.test("log.ext: a secret-named field's value is masked inside its «»", () => {
  for (const field of ["token", "authorization", "cookie", "password"]) {
    const line = captureExtLine({ [field]: "FAKEvalue", ua: "curl" });
    assert(line.includes(`${field}=«[REDACTED]» ua=«curl»`), line);
  }
});
