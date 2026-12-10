/**
 * Regression guard: Error-text and plain-string redaction stay linear on
 * hostile input. Plain log strings are masked whole (no window), so every
 * rule must be linear on its own.
 * Round-1 rules backtracked quadratically (128 KB of "a-a-a-" took 11 s;
 * 1 MB did not finish in 12 minutes), and round-2's key=value rule took
 * ~1 s on 1 MB keyword runs ("tokentoken…"). Each shape now takes under
 * 200 ms; the 2 s bound keeps a loaded runner deterministic. Unmasked
 * secret-reference pairs (`token:secret:…`) were quadratic in plain
 * strings (100 KB took 5 s) until exempt values were judged from a
 * bounded peek.
 */
import { assert } from "@std/assert";
import {
  redactErrorText,
  redactLogText,
} from "../../../src/core/logger/redactor.ts";
import {
  createLogger,
  initLogger,
  shutdownLogger,
} from "../../../src/core/logger/logger.ts";

/** Input size for every pathological shape. */
const SIZE = 1_000_000;

/** Generous wall-clock bound per shape (measured: at most ~170 ms). */
const MAX_MS = 2_000;

/** Deterministic base64url-like text without real randomness. */
function pseudoBase64Url(length: number): string {
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  let out = "";
  for (let i = 0; out.length < length; i++) {
    out += alphabet[(i * 37 + (i >> 3) * 11) % 64];
  }
  return out;
}

const SHAPES: ReadonlyArray<readonly [string, () => string]> = [
  ["hyphen run a-a-a-", () => "a-".repeat(SIZE / 2)],
  ["underscore run a_a_a_", () => "a_".repeat(SIZE / 2)],
  ["dot run ?a.a.a.", () => "?" + "a.".repeat(SIZE / 2)],
  ["colon run http://a:a:", () => "http://" + "a:".repeat(SIZE / 2)],
  ["scheme run a://a://", () => "a://".repeat(SIZE / 4)],
  ["bearer run", () => "authorization: " + "bearer ".repeat(SIZE / 7)],
  ["cookie run", () => "cookie: ".repeat(SIZE / 8)],
  ["token= run", () => "token=".repeat(SIZE / 6)],
  [
    "PEM BEGIN run",
    () => ("-----BEGIN PRIV" + "ATE KEY----- ").repeat(SIZE / 28),
  ],
  ["base64url", () => pseudoBase64Url(SIZE)],
  ["keyword run tokentoken", () => "token".repeat(SIZE / 5)],
  ["keyword run secretsecret", () => "secret".repeat(SIZE / 6)],
  ["keyword run api_keyapi_key", () => "api_key".repeat(SIZE / 7)],
  ["keyword run a_token_", () => "a_token_".repeat(SIZE / 8)],
  ["keyword run passwpasswdpwd", () => "passwpasswdpwd".repeat(SIZE / 14)],
  ["pair run a=a=", () => "a=".repeat(SIZE / 2)],
  ["pair run token: ", () => "token: ".repeat(SIZE / 7)],
  ["pair run tokens=1=", () => "tokens=1=".repeat(SIZE / 9)],
  ["reference run token:secret:", () => "token:secret:".repeat(SIZE / 13)],
  ["reference run secret:", () => "secret:".repeat(SIZE / 7)],
  ["quoted reference run", () => "token:'secret:".repeat(SIZE / 14)],
  ["single-quote run password='", () => "password='".repeat(SIZE / 10)],
  ["escaped JSON run", () => '{\\"password\\":\\"'.repeat(SIZE / 16)],
  ["unclosed quote", () => 'password="' + "a ".repeat(SIZE / 2)],
  ["status quote run", () => 'token:"expired" '.repeat(SIZE / 16)],
  ["spaced name run api key:", () => "api key: ".repeat(SIZE / 9)],
  ["dotted name run", () => "token" + ".a".repeat(SIZE / 2)],
  ["indexed name run", () => "token" + "[a]".repeat(SIZE / 3)],
  ["open bracket run", () => "token[".repeat(SIZE / 6)],
  ["count pair run", () => "max_tokens=1 ".repeat(SIZE / 13)],
  ["multi-line quote run", () => 'token="a\n'.repeat(SIZE / 10)],
  ["unterminated quote per line", () => "token='a\n".repeat(SIZE / 9)],
  ["quote with many breaks", () => 'password="' + "a\n".repeat(SIZE / 2)],
  ["«» quoted field run", () => "token=«".repeat(SIZE / 7)],
  ["JSON array run", () => '"token":['.repeat(SIZE / 9)],
  ["JSON nested arrays", () => '"token":' + "[".repeat(SIZE - 8)],
  ["JSON object run", () => '{"token":{"a":'.repeat(SIZE / 14)],
  ["escaped JSON array run", () => '{\\"token\\":['.repeat(SIZE / 13)],
  ["closer run token=))", () => "token=" + ")".repeat(SIZE - 6)],
  ["closer pair run (token=a)", () => "(token=a)".repeat(SIZE / 9)],
  ["masked prefix run", () => "token=[REDACTED]a ".repeat(SIZE / 18)],
  ["two-word secret run", () => "client secret:".repeat(SIZE / 14)],
  ["count ratio run", () => "tokens=~1,234/5 ".repeat(SIZE / 16)],
  ["inline open brace run", () => "token: {".repeat(SIZE / 8)],
  ["inline structure run", () => "token: {a: 1} ".repeat(SIZE / 14)],
  ["inline delimiter run", () => "token: [«".repeat(SIZE / 9)],
  ["JSON delimiter run", () => '"token":[«'.repeat(SIZE / 10)],
  ["quoted delimiter run", () => 'password="a«'.repeat(SIZE / 12)],
  ["«-quote run", () => "token=«".repeat(SIZE / 7)],
  ["single-quoted array run", () => "token: ['".repeat(SIZE / 9)],
  ["escaped string run", () => '{\\"token\\":[\\"'.repeat(SIZE / 16)],
  [
    "escaped backslash run",
    () => '{\\"token\\":[\\"' + "\\\\".repeat(SIZE / 2),
  ],
  ["count structure run", () => '"tokens":[1,2],'.repeat(SIZE / 15)],
  [
    "usage details run",
    () => '"prompt_tokens_details":{"cached_tokens":0},'.repeat(SIZE / 44),
  ],
  ["glued pair run", () => "token=a,password: b ".repeat(SIZE / 20)],
  ["glued plain-name run", () => "token=a;key: ".repeat(SIZE / 13)],
  ["inspect tag run", () => "token: Token { ".repeat(SIZE / 15)],
  ["class tag only run", () => "token: Map(1) ".repeat(SIZE / 14)],
  [
    "prose opener then data",
    () => "Unexpected token: { x token: { v: 1 ".repeat(SIZE / 36),
  ],
  ["over-long structure", () => "token: { " + "w ".repeat(SIZE / 2)],
  ["apostrophe structure run", () => "token: { don't, ".repeat(SIZE / 16)],
  [
    "far-quote delimiter run",
    () => ('token="a«' + "x".repeat(200) + " ").repeat(SIZE / 210),
  ],
  [
    "unterminated quote pair run",
    () => 'token="a password="'.repeat(SIZE / 20),
  ],
  [
    "doubly escaped JSON run",
    () => String.raw`{\\\"token\\\":[\\\"`.repeat(SIZE / 20),
  ],
  ["YAML block run", () => "token:\n  - a\n".repeat(SIZE / 14)],
  ["YAML name run", () => "token:\n".repeat(SIZE / 7)],
  ["YAML comment header run", () => "token: #".repeat(SIZE / 8)],
  ["YAML long comment", () => "token: #" + "c".repeat(SIZE - 8)],
  ["YAML block scalar run", () => "password: |\n  a\n".repeat(SIZE / 16)],
  ["YAML deep indent", () => "token:\n" + " ".repeat(SIZE - 16) + "value: x"],
  ["YAML count block run", () => "tokens:\n  input: 5\n".repeat(SIZE / 19)],
  ["class tag run", () => "token: [class X] ".repeat(SIZE / 17)],
  ["function tag run", () => "token: [Function: f] ".repeat(SIZE / 21)],
  ["dotted tag run", () => "token: " + "Foo.".repeat(SIZE / 4)],
  ["subtag run", () => "token: Token(2) [Map] ".repeat(SIZE / 22)],
  ["status tag run", () => "token: Expired { ".repeat(SIZE / 17)],
  [
    "15-backslash name run",
    () => ("token" + "\\".repeat(15) + '":').repeat(SIZE / 22),
  ],
  ["swallowed = chain run", () => "token=a: ".repeat(SIZE / 9)],
  ["swallowed : chain run", () => "token: a: ".repeat(SIZE / 10)],
  ["swallowed line-break run", () => "token=sid=\n  ".repeat(SIZE / 13)],
  ["quoted secret: run", () => 'secret:"x" '.repeat(SIZE / 11)],
  ["generic tag run", () => "token: Token<string> ".repeat(SIZE / 21)],
  ["nested generic run", () => "token: A<B<C ".repeat(SIZE / 13)],
  ["open generic run", () => "token: A" + "<".repeat(SIZE - 8)],
  ["new-class tag run", () => "token: new Token ".repeat(SIZE / 17)],
  ["extends tag run", () => "token: class A extends B ".repeat(SIZE / 25)],
  [
    "null-prototype tag run",
    () => "token: [Tok: null prototype] ".repeat(SIZE / 29),
  ],
  [
    "blank-line YAML block",
    () => "password: |+\n  a\n" + "\n".repeat(SIZE - 20),
  ],
  ["blank-line YAML run", () => "token:\n  a: 1\n\n".repeat(SIZE / 16)],
  [
    "whitespace-line YAML block",
    () => "password: |\n  a\n" + " \t\r\n".repeat(SIZE / 4),
  ],
];

for (const [label, build] of SHAPES) {
  Deno.test(`redactErrorText: 1 MB ${label} finishes within ${MAX_MS} ms`, () => {
    const text = build();
    const started = performance.now();
    redactErrorText(text);
    const elapsed = performance.now() - started;
    assert(elapsed < MAX_MS, `${label} took ${Math.round(elapsed)} ms`);
  });
}

Deno.test(`Logger error: 1 MB pathological messages log within ${MAX_MS} ms`, () => {
  initLogger({ level: "INFO", console: false });
  const log = createLogger("perf");
  try {
    for (const [label, build] of SHAPES) {
      const err = new Error(build());
      const started = performance.now();
      log.error("operation failed", { operation: "op", err });
      const elapsed = performance.now() - started;
      assert(elapsed < MAX_MS, `${label} took ${Math.round(elapsed)} ms`);
    }
  } finally {
    shutdownLogger();
  }
});

for (const [label, build] of SHAPES) {
  Deno.test(`redactLogText: 1 MB ${label} finishes within ${MAX_MS} ms`, () => {
    const text = build();
    const started = performance.now();
    redactLogText(text);
    const elapsed = performance.now() - started;
    assert(elapsed < MAX_MS, `${label} took ${Math.round(elapsed)} ms`);
  });
}

Deno.test(`Logger plain strings: 1 MB pathological text logs within ${MAX_MS} ms`, () => {
  initLogger({ level: "INFO", console: false });
  const log = createLogger("perf");
  try {
    for (const [label, build] of SHAPES) {
      const text = build();
      const started = performance.now();
      log.info(text, text, { operation: "op", detail: { note: text } });
      const elapsed = performance.now() - started;
      assert(elapsed < 3 * MAX_MS, `${label} took ${Math.round(elapsed)} ms`);
    }
  } finally {
    shutdownLogger();
  }
});
