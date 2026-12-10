/**
 * Tests for where a masked key=value value starts and ends: text glued to
 * an inner mask, trailing punctuation, JSON arrays/objects, quoted values
 * across lines, two-word secret names versus secret references, and names
 * or values that describe tokens without carrying one. Every case runs
 * through both the plain-text and Error-text redactors. All credential
 * values are fabricated.
 */
import { assertEquals } from "@std/assert";
import {
  redactErrorText,
  redactLogText,
} from "../../../src/core/logger/redactor.ts";

/** Both string redactors under test. */
const REDACTORS: ReadonlyArray<readonly [string, (text: string) => string]> = [
  ["redactLogText", redactLogText],
  ["redactErrorText", redactErrorText],
];

/** Register one test per redactor asserting each [input, expected] pair. */
function testPairs(
  title: string,
  pairs: ReadonlyArray<readonly [string, string]>,
): void {
  for (const [name, redact] of REDACTORS) {
    Deno.test(`${name}: ${title}`, () => {
      for (const [input, expected] of pairs) {
        assertEquals(redact(input), expected, JSON.stringify(input));
      }
    });
  }
}

testPairs("text glued to an inner mask is masked with it", [
  ["password=sk-" + "FAKEFAKEFAKEFAKEFAKE+S3CRtail", "password=[REDACTED]"],
  ["token=Bearer FAKEFAKEFAKE:S3CRtail", "token=[REDACTED]"],
  ["password=AKIA" + "FAKEFAKEFAKEFAKE/S3CRtail", "password=[REDACTED]"],
  ["api_key=ghp_" + "FAKEFAKEFAKEFAKEFAKEFAKE.S3CRtail", "api_key=[REDACTED]"],
  ["token=[REDACTED]S3CR next", "token=[REDACTED] next"],
  ['"password":"[REDACTED]S3CR"', '"password":"[REDACTED]"'],
  ["token=[REDACTED] next", "token=[REDACTED] next"],
]);

testPairs("trailing punctuation that may be part of a secret is masked", [
  ["password=hunter2!!", "password=[REDACTED]"],
  ["password=hunter2?", "password=[REDACTED]"],
  ["password=hunter2.. next", "password=[REDACTED] next"],
  ["password=hunter2!.", "password=[REDACTED]"],
]);

testPairs("sentence punctuation and unmatched closers stay outside", [
  ["token=abc. Retrying", "token=[REDACTED]. Retrying"],
  ["token=abc, retrying", "token=[REDACTED], retrying"],
  ["(token=abc)", "(token=[REDACTED])"],
  ["(token=abc).", "(token=[REDACTED])."],
  ["[token=abc]", "[token=[REDACTED]]"],
  ["{token=abc}", "{token=[REDACTED]}"],
  ["Sending 'password=abc' now", "Sending 'password=[REDACTED]' now"],
  ["password=f(x) next", "password=[REDACTED] next"],
  ["password=736251.", "password=[REDACTED]."],
]);

testPairs("JSON arrays and objects under secret names are masked whole", [
  ['{"token":["a","b"],"user":"bob"}', '{"token":[REDACTED],"user":"bob"}'],
  ['{"token":{"a":1},"user":"bob"}', '{"token":[REDACTED],"user":"bob"}'],
  ['{"token":[["a"],{"b":["c"]}],"n":1}', '{"token":[REDACTED],"n":1}'],
  ['{"token":["a]b","c"],"n":1}', '{"token":[REDACTED],"n":1}'],
  ['{"token":["a"]S3CRtail,"n":1}', '{"token":[REDACTED],"n":1}'],
  [
    '{\\"token\\":[\\"a\\",\\"b\\"],\\"n\\":1}',
    '{\\"token\\":[REDACTED],\\"n\\":1}',
  ],
  ['{"token":["S3CRunterminated', '{"token":[REDACTED]'],
  ['{"tokens":["a",2],"n":1}', '{"tokens":[REDACTED],"n":1}'],
]);

testPairs("quoted values are masked through the closing quote across lines", [
  ['password="multi\nline S3CR" next', 'password="[REDACTED]" next'],
  ["password='a\nb\nS3CR' next", "password='[REDACTED]' next"],
  [
    // Past MAX_QUOTED_VALUE_LINES the quote counts as unterminated and
    // only its first line is masked (bounded scan).
    'password="S3CR' + "\nprose".repeat(9) + '"',
    'password="[REDACTED]' + "\nprose".repeat(9) + '"',
  ],
  [
    'password="' + "a".repeat(1100) + ' S3CR" next',
    'password="[REDACTED]',
  ],
  ['password="unterminated S3CR\nnext line', 'password="[REDACTED]\nnext line'],
]);

testPairs("two-word secret names are masked; references stay readable", [
  ["client secret:S3CRa", "client secret:[REDACTED]"],
  ["app secret:S3CRa next", "app secret:[REDACTED] next"],
  ["shared secret:S3CRa", "shared secret:[REDACTED]"],
  ["webhook secret = S3CRa", "webhook secret = [REDACTED]"],
  ["secret:123456", "secret:[REDACTED]"],
  ["secret: S3CRa", "secret: [REDACTED]"],
  ["secret:github_pat", "secret:github_pat"],
  ["apiKey: {{secret:openai_key}}", "apiKey: {{secret:openai_key}}"],
  [
    "token=secret:provider:anthropic:apiKey",
    "token=secret:provider:anthropic:apiKey",
  ],
  ["client secret: missing", "client secret: missing"],
]);

testPairs("names and values that describe tokens are kept", [
  ["tokenizer: cl100k_base loaded", "tokenizer: cl100k_base loaded"],
  ["token_type: bearer", "token_type: bearer"],
  [
    "token_endpoint: https://oauth.example.test/token",
    "token_endpoint: https://oauth.example.test/token",
  ],
  ["tokenUsage: in=5 out=6", "tokenUsage: in=5 out=6"],
  ["tokens: 1,234", "tokens: 1,234"],
  ["tokens=4096/200000", "tokens=4096/200000"],
  ["tokens: ~4000", "tokens: ~4000"],
  ["max_tokens: 1,234,567 used", "max_tokens: 1,234,567 used"],
  [
    "OAuth token: refreshed successfully",
    "OAuth token: refreshed successfully",
  ],
  ["API key: loaded from keychain", "API key: loaded from keychain"],
  ["token: cached, password: set", "token: cached, password: set"],
  ["refresh_token: rotating", "refresh_token: rotating"],
  ["Unexpected token: } in JSON", "Unexpected token: } in JSON"],
  ["Unexpected token: ] at 4", "Unexpected token: ] at 4"],
]);

testPairs("secrets near the exemptions are still masked", [
  ["tokens: 1234567890", "tokens: [REDACTED]"],
  ["max_tokens: 1,234,567,890", "max_tokens: [REDACTED]"],
  ["tokens=4096/1234567890", "tokens=[REDACTED]"],
  ["password=1,234", "password=[REDACTED]"],
  ["access_token: ~4000", "access_token: [REDACTED]"],
  ["password=loadedS3CR", "password=[REDACTED]"],
  ["token_value=S3CR", "token_value=[REDACTED]"],
  ["id_token: S3CR", "id_token: [REDACTED]"],
]);

testPairs("masking keeps «» delimiters around secret-shaped values", [
  [
    "origin=«https://x.test/?token=abc»",
    "origin=«https://x.test/?token=[REDACTED]»",
  ],
  [
    "authorization=«S3CRauth» ua=«curl»",
    "authorization=«[REDACTED]» ua=«curl»",
  ],
  ["token=«S3CRtok» next", "token=«[REDACTED]» next"],
  ["cookie=«sid=S3CR» ua=«curl»", "cookie=«[REDACTED]» ua=«curl»"],
  ["«https://u:S3CR@h.test/»", "«https://u:[REDACTED]@h.test/»"],
  ["«x ?code=S3CR»«y»", "«x ?code=[REDACTED]»«y»"],
]);

testPairs("arrays and objects after unquoted names are masked whole", [
  ['token: { value: "S3CR" }', "token: [REDACTED]"],
  ['token: ["a", "S3CR"]', "token: [REDACTED]"],
  [
    '{ token: [ "a", "S3CR" ], user: "bob" }',
    '{ token: [REDACTED], user: "bob" }',
  ],
  ["password: {\n  value: 'S3CR'\n}", "password: [REDACTED]"],
  ["token: {a: 1}, next", "token: [REDACTED], next"],
  [
    "credentials: { accessKeyId: 'a', secretAccessKey: 'S3CR' }",
    "credentials: [REDACTED]",
  ],
  ["password=[REDACTED PRIVATE KEY]S3CR", "password=[REDACTED]"],
  ["token: {S3CR", "token: [REDACTED]"],
]);

testPairs("an unclosed bracket after an unquoted name is prose", [
  ["Unexpected token: { in JSON", "Unexpected token: { in JSON"],
  ["Unexpected token: [ at 3", "Unexpected token: [ at 3"],
]);

testPairs("brackets inside escaped-JSON and single-quoted strings are text", [
  [
    '{\\"token\\":{\\"a\\":\\"}\\",\\"b\\":\\"S3CR\\"},\\"u\\":1}',
    '{\\"token\\":[REDACTED],\\"u\\":1}',
  ],
  ['{\\"token\\":[\\"a\\\\\\"]\\",\\"S3CR\\"]}', '{\\"token\\":[REDACTED]}'],
  ['{\\"token\\":[\\"a\\\\\\\\\\",\\"S3CR]\\"]}', '{\\"token\\":[REDACTED]}'],
  ["{'token': ['a]', 'S3CR']}", "{'token': [REDACTED]}"],
  [
    "{'token': {'a': '}', 'b': 'S3CR'}, 'u': 1}",
    "{'token': [REDACTED], 'u': 1}",
  ],
  ["token: ['a]', 'S3CR']", "token: [REDACTED]"],
]);

testPairs("a «» inside a secret value is kept and both sides are masked", [
  ['"token":["a«","S3CR"]', '"token":[REDACTED]«[REDACTED]'],
  ['"token":[{"«":"S3CR"}],"n":1', '"token":[REDACTED]«[REDACTED],"n":1'],
  ['password="abc«S3CR" next', 'password="[REDACTED]«[REDACTED]" next'],
  ['password="abc»«S3CR" next', 'password="[REDACTED]»«[REDACTED]" next'],
  ['token: {a: "x«y", b: "S3CR"}', "token: [REDACTED]«[REDACTED]"],
  ["token=«a«S3CR»", "token=«[REDACTED]«[REDACTED]»"],
  // The closing quote is far past the delimiter: still inside the value.
  [
    'password="S3CR«' + "x".repeat(200) + '"',
    'password="[REDACTED]«[REDACTED]"',
  ],
]);

testPairs("count-only usage structures under count-like names are kept", [
  [
    '{"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17,"prompt_tokens_details":{"cached_tokens":0,"audio_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}',
    '{"usage":{"prompt_tokens":12,"completion_tokens":5,"total_tokens":17,"prompt_tokens_details":{"cached_tokens":0,"audio_tokens":0},"completion_tokens_details":{"reasoning_tokens":0}}}',
  ],
  ['"tokens":[1,2,3]', '"tokens":[1,2,3]'],
  ['"tokens":[]', '"tokens":[]'],
  ['"tokens":{"input":5,"output":6}', '"tokens":{"input":5,"output":6}'],
  ["tokens: [ 1, 2 ]", "tokens: [ 1, 2 ]"],
]);

testPairs("anything else under count-like names stays masked", [
  [
    '"prompt_tokens_details":{"cached_tokens":"S3CR"}',
    '"prompt_tokens_details":[REDACTED]',
  ],
  ['"tokens":["S3CR"]', '"tokens":[REDACTED]'],
  ['"tokens":[1234567890]', '"tokens":[REDACTED]'],
  ['"tokens":{"S3CR key":1}', '"tokens":[REDACTED]'],
  [
    '"logprobs":{"tokens":["Hello"," world"]}',
    '"logprobs":{"tokens":[REDACTED]}',
  ],
  ['"access_token":{"a":1}', '"access_token":[REDACTED]'],
]);

testPairs("a pair glued to a masked value is masked too", [
  ["token=abc,password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc;password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc&password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc|password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc/password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["password=abc(token: S3CR)", "password=[REDACTED] [REDACTED])"],
  ["token:abc,password: S3CR", "token:[REDACTED] [REDACTED]"],
  ["token=abc,secret:\tS3CR", "token=[REDACTED]\t[REDACTED]"],
  ['token=abc,password: "S3CR"', 'token=[REDACTED] "[REDACTED]"'],
  ["token=abc,password: 'S3CR'", "token=[REDACTED] '[REDACTED]'"],
  ['token=abc,"password": "S3CR"', 'token=[REDACTED] "[REDACTED]"'],
  ["{token:abc,password: S3CR}", "{token:[REDACTED] [REDACTED]}"],
  ["DB_PASSWORD=abc,API_TOKEN: S3CR", "DB_PASSWORD=[REDACTED] [REDACTED]"],
  ["token=a,b,password: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc\\npassword: S3CR", "token=[REDACTED] [REDACTED]"],
  ["secret: }#secret: S3CR", "secret: [REDACTED] [REDACTED]"],
  ["token: -password: S3CR", "token: [REDACTED] [REDACTED]"],
  ["password=<token: S3CR>", "password=[REDACTED] [REDACTED]>"],
  ["token=abc,pwd: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=x,client secret: S3CR", "token=[REDACTED] secret: [REDACTED]"],
  ["apiKey=abc,apiSecret: S3CR", "apiKey=[REDACTED] [REDACTED]"],
  [
    "connect failed (token=abc,password: S3CR)",
    "connect failed (token=[REDACTED] [REDACTED])",
  ],
  // The mask hides the glued name, so its value fails closed even when
  // the name alone is not secret-shaped; status words stay readable.
  ["token=abc;key: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc,status: ok", "token=[REDACTED] ok"],
  ["token=abc,password=S3CR", "token=[REDACTED]"],
  ["user=bob,password: S3CR", "user=bob,password: [REDACTED]"],
  ["token=abc user: bob", "token=[REDACTED] user: bob"],
]);

/** Filler that pushes a structure past the 4096-character scan bound. */
const PAD = "p".repeat(5000);

testPairs(
  "over-long or unparseable structures under secret names fail closed",
  [
    [`token: { pad: "${PAD}", value: "S3CR" }`, "token: [REDACTED]"],
    [`token: { value: "S3CR", pad: "${PAD}" }`, "token: [REDACTED]"],
    [`token: [ "S3CR", "${PAD}" ] tail ok`, "token: [REDACTED] tail ok"],
    [`token: { v: S3CR ${PAD} } after`, "token: [REDACTED] after"],
    ['token: { note: don\'t, value: "S3CR" }', "token: [REDACTED]"],
    ['token: { value: "S3CR", note: don\'t }', "token: [REDACTED]"],
    // Unclosed: masked to the end of the text, since the structure may
    // continue on later lines (multi-line inspect output).
    ['token: { value: "S3CR" \nnext line', "token: [REDACTED]"],
  ],
);

testPairs("structures after an earlier unclosed opener are still scanned", [
  [
    'Unexpected token: { in JSON at 3. Retry with token: { value: "S3CR" }',
    "Unexpected token: { in JSON at 3. Retry with token: [REDACTED]",
  ],
  [
    'token: [ unclosed and later password: { v: "S3CR" }',
    "token: [ unclosed and later password: [REDACTED]",
  ],
  [
    "Unexpected token: [ x ".repeat(3) + 'secret: [ "S3CR" ]',
    "Unexpected token: [ x ".repeat(3) + "secret: [REDACTED]",
  ],
  [
    `Unexpected token: { ${PAD} token: { v: "S3CR" } tail`,
    `Unexpected token: { ${PAD} token: [REDACTED] tail`,
  ],
]);

testPairs("a prose opener stays readable however long the line is", [
  [
    `Unexpected token: { ${"p ".repeat(2500)}`,
    `Unexpected token: { ${"p ".repeat(2500)}`,
  ],
  [`bad token: [ ${"x ".repeat(100)}`, `bad token: [ ${"x ".repeat(100)}`],
]);

testPairs("an inspect class tag is part of the value", [
  [
    '{ token: Token { value: "S3CR" }, user: "bob" }',
    '{ token: [REDACTED], user: "bob" }',
  ],
  ['{ token: Map(1) { "v" => "S3CR" } }', "{ token: [REDACTED] }"],
  ['{ token: Set(1) { "S3CR" } }', "{ token: [REDACTED] }"],
  [
    '{ token: [Object: null prototype] { v: "S3CR" } }',
    "{ token: [REDACTED] }",
  ],
  ["{ apiKey: Uint8Array(3) [ 83, 51, 67 ] }", "{ apiKey: [REDACTED] }"],
  ['{ token: <ref *1> { v: "S3CR" } }', "{ token: [REDACTED] }"],
]);

testPairs("a « far from the closing quote fails closed and stays balanced", [
  [
    `token="ab«${"x".repeat(200)}S3CR" next`,
    'token="[REDACTED]«[REDACTED]" next',
  ],
  [
    `token="«${"x".repeat(200)}»S3CR"`,
    'token="«[REDACTED]»[REDACTED]"',
  ],
  [
    `password='a«b${"y".repeat(300)}S3CR' done`,
    "password='[REDACTED]«[REDACTED]' done",
  ],
]);

testPairs("an unterminated quote does not hide the next pair", [
  ['token="abc password="S3CR"', 'token="[REDACTED]"[REDACTED]"'],
  ["token='abc password='S3CR'", "token='[REDACTED]'[REDACTED]'"],
  ['token="abc, password: S3CR', 'token="[REDACTED]'],
  ['password="abc\napi_key=S3CR', 'password="[REDACTED]\napi_key=[REDACTED]'],
]);

testPairs("doubly escaped JSON and YAML block values are masked", [
  [
    String.raw`{\\\"token\\\":\\\"S3CR\\\"}`,
    String.raw`{\\\"token\\\":\\\"[REDACTED]\\\"}`,
  ],
  [
    String.raw`{\\\"token\\\":[\\\"a\\\",\\\"S3CR\\\"]}`,
    String.raw`{\\\"token\\\":[REDACTED]}`,
  ],
  ["token:\n  value: S3CR\nuser: bob", "token:\n  [REDACTED]\nuser: bob"],
  [
    "credentials:\n  - S3CRa\n  - S3CRb\nregion: us",
    "credentials:\n  [REDACTED]\nregion: us",
  ],
  ["auth:\n  password: S3CR", "auth:\n  password: [REDACTED]"],
  // An indented stack trace after a name is not a YAML block.
  [
    "token: expired\n    at refresh (file:///a.ts:1:1)",
    "token: expired\n    at refresh (file:///a.ts:1:1)",
  ],
]);

testPairs("a name that starts a mask after = is judged by its own shape", [
  [
    "Invalid token=abc: connection refused",
    "Invalid token=[REDACTED] connection refused",
  ],
  [
    "auth failed for api_key=abc: status: 401 body: not found",
    "auth failed for api_key=[REDACTED] status: 401 body: not found",
  ],
  [
    "password=abc: Error: connect ECONNREFUSED 127.0.0.1:5432",
    "password=[REDACTED] Error: connect ECONNREFUSED 127.0.0.1:5432",
  ],
  ["token=abc: password: S3CR", "token=[REDACTED] password: [REDACTED]"],
  // Names past the mask's first character are still swallowed.
  ["token=abc;x=1;y: S3CR", "token=[REDACTED] [REDACTED]"],
  ["token=abc:k: S3CR", "token=[REDACTED] [REDACTED]"],
  // After a colon the value's name is a nested key (YAML flattened onto
  // one line, as in a sanitized log.ext field), so it stays swallowed.
  ["token: value: S3CR", "token: [REDACTED] [REDACTED]"],
  ["token:   a: S3CR", "token:   [REDACTED] [REDACTED]"],
  // A name whose value is on the next line is a YAML key: swallowed.
  ["token=sid=\n  S3CR", "token=[REDACTED]\n  [REDACTED]"],
  // Accepted: a value glued to `=abc:` reads as prose detail.
  ["token=abc: S3CR", "token=[REDACTED] S3CR"],
]);

testPairs("a quoted value after secret: is a secret, not a reference", [
  ['secret:"S3CR"', 'secret:"[REDACTED]"'],
  ["secret:'S3CR'", "secret:'[REDACTED]'"],
  ["secret:`S3CR`", "secret:`[REDACTED]`"],
  ['secret:\\"S3CR\\"', 'secret:\\"[REDACTED]\\"'],
  ["secret:«S3CR»", "secret:«[REDACTED]»"],
  ['secret:"S3CR', 'secret:"[REDACTED]'],
  // Unquoted names, and reference values in a config, stay readable.
  ["secret:github_pat", "secret:github_pat"],
  ['{"token":"secret:github-pat"}', '{"token":"secret:github-pat"}'],
  ['{"token":"{{secret:github_pat}}"}', '{"token":"{{secret:github_pat}}"}'],
  ["token: '{{secret:x}}'", "token: '{{secret:x}}'"],
]);

testPairs("every Deno.inspect class tag is part of the value", [
  ["token: myClass { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: Foo.Bar { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: $Tok { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: _Tok { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [class X] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [class X extends Y] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [Function: f] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [Function (anonymous)] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [AsyncFunction: f] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: Token(2) [Map] { 'v' => 'S3CR' }", "token: [REDACTED]"],
  ["token: Token [Array(1)] [ 'S3CR' ]", "token: [REDACTED]"],
  ["token: Token  { v: 'S3CR' }", "token: [REDACTED]"],
  ['{ token: Set(1) { "S3CR" } }', "{ token: [REDACTED] }"],
]);

testPairs("a status word before braces is not a class tag", [
  [
    'Token: Expired {code: 401, reason: "expired"} for user bob',
    'Token: Expired {code: 401, reason: "expired"} for user bob',
  ],
  [
    "api key: Missing { header: x-api-key } on request 12",
    "api key: Missing { header: x-api-key } on request 12",
  ],
  ["token: expired { code: 401 } retry", "token: expired { code: 401 } retry"],
]);

testPairs("YAML block scalars, comments, and deep indents are masked", [
  // A header (indicator or comment) ending the name's line is masked with
  // its block: a "comment" may be part of the value (`secret:#x`).
  [
    "password: |\n  S3CR line1\n  line2 S3CR\nnext: ok",
    "password: [REDACTED]\nnext: ok",
  ],
  ["password: >-\n  S3CR\nnext: ok", "password: [REDACTED]\nnext: ok"],
  ["password: |2+\n    S3CR\nnext: ok", "password: [REDACTED]\nnext: ok"],
  ["password: | # c\n  S3CR\nnext: ok", "password: [REDACTED]\nnext: ok"],
  ["\ntoken: |\n  S3CR", "\ntoken: [REDACTED]"],
  [
    "token: # comment\n  value: S3CR\nnext: ok",
    "token: [REDACTED]\nnext: ok",
  ],
  ["token: # comment\n  - S3CR", "token: [REDACTED]"],
  ['secret:#S3CR\n  - "x"', "secret:[REDACTED]"],
  [
    "  token: # c\n    value: S3CR\n  other: ok",
    "  token: [REDACTED]\n  other: ok",
  ],
  [
    "token:\n" + " ".repeat(24) + "value: S3CR",
    "token:\n" + " ".repeat(24) + "[REDACTED]",
  ],
  [
    "token:\n" + " ".repeat(60) + "- S3CR\nnext: ok",
    "token:\n" + " ".repeat(60) + "[REDACTED]\nnext: ok",
  ],
]);

testPairs("lines that only look like a YAML block header are kept", [
  ["token: # comment\nnext: x", "token: # comment\nnext: x"],
  ["token: # comment\n  just prose", "token: # comment\n  just prose"],
  ["token: |\nnext: x", "token: |\nnext: x"],
  ["token: > threshold", "token: > threshold"],
  ["token: #", "token: #"],
]);

testPairs("count-only YAML blocks under count-like names are kept", [
  [
    "tokens:\n  input: 5\n  output: 6\nmodel: x",
    "tokens:\n  input: 5\n  output: 6\nmodel: x",
  ],
  ["tokens:\n  input: 5\nmodel: x", "tokens:\n  input: 5\nmodel: x"],
  ["tokens:\n  - 5\n  - 6", "tokens:\n  - 5\n  - 6"],
  ['tokens: "input: 5"', 'tokens: "input: 5"'],
  // Anything but counts is masked.
  ["tokens:\n  input: S3CR\nmodel: x", "tokens:\n  [REDACTED]\nmodel: x"],
  ["tokens:\n  input: 5\n  key: S3CR", "tokens:\n  [REDACTED]"],
  ["tokens=abc:", "tokens=[REDACTED]"],
]);

/** Apply JSON.stringify `times` times to a string. */
function stringifyTimes(text: string, times: number): string {
  let out = text;
  for (let i = 0; i < times; i++) out = JSON.stringify(out);
  return out;
}

/** A run of `n` backslashes. */
const slashes = (n: number): string => "\\".repeat(n);

testPairs("JSON escaped up to fifteen backslashes deep is masked", [
  [
    `${slashes(8)}"token${slashes(8)}":${slashes(8)}"S3CR${slashes(8)}"`,
    `${slashes(8)}"token${slashes(8)}":${slashes(8)}"[REDACTED]${slashes(8)}"`,
  ],
  [
    stringifyTimes('{"token":"S3CR","u":1}', 4),
    stringifyTimes('{"token":"[REDACTED]","u":1}', 4),
  ],
  [
    stringifyTimes('{"token":["a]","S3CR"],"u":1}', 4),
    stringifyTimes('{"token":[REDACTED],"u":1}', 4),
  ],
]);

testPairs("source-like class tags are part of the value", [
  ["token: Token<string> { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: Map<string, Array<number>> { 'v' => 'S3CR' }", "token: [REDACTED]"],
  ["token: new Token { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: class Token { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: class Token extends Base { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: new Expired { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [Token: null prototype] { v: 'S3CR' }", "token: [REDACTED]"],
  ["token: [Foo: null prototype] {}", "token: [REDACTED]"],
]);

testPairs("prose that only starts like a class tag is kept as before", [
  ["token: new value {x: 1}", "token: [REDACTED] value {x: 1}"],
  ["token: new session started", "token: [REDACTED] session started"],
  ["token: List<int> is empty", "token: [REDACTED] is empty"],
  [
    "token: class Foo is deprecated { see docs }",
    "token: [REDACTED] Foo is deprecated { see docs }",
  ],
]);

testPairs("blank lines inside a YAML block stay inside it", [
  [
    "password: |+\n  S3CR\n\n  S3CR\nnext: ok",
    "password: [REDACTED]\nnext: ok",
  ],
  [
    "password: |+\n  S3CR\n\n\n  S3CR\n\nnext: ok",
    "password: [REDACTED]\n\nnext: ok",
  ],
  ["token:\n  a: 1\n\n  b: S3CR\nc: ok", "token:\n  [REDACTED]\nc: ok"],
  ["token:\n  a: 1\r\n  \r\n  b: S3CR", "token:\n  [REDACTED]"],
  // A blank line followed by a shallower line ends the block there.
  ["password: |\n  a\n\nnext: x", "password: [REDACTED]\n\nnext: x"],
  [
    "tokens:\n  input: 5\n\n  output: 6\nmodel: x",
    "tokens:\n  input: 5\n\n  output: 6\nmodel: x",
  ],
]);
