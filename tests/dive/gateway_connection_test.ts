/**
 * Tests for the gateway connection prompt in the dive wizard.
 *
 * Drives the real Cliffy prompts through their inject hook, so prompt
 * defaults and validation run as they do for a user. Output goes to an
 * in-memory writer.
 *
 * Nothing here reaches the real keychain, network or home directory:
 * - `fetch` is replaced for every flow. Each test routes only the requests it
 *   expects and every other request rejects.
 * - The OS keychain is reached through `Deno.Command` (`secret-tool` on
 *   Linux, `security` on macOS), which is replaced by an in-memory fake.
 *   Docker and Windows use file-backed stores instead, so the flows that
 *   touch the keychain are skipped there.
 *
 * The public model catalog is cached at module level in
 * `src/agent/providers/gateway_catalog.ts` for 30 minutes, it has no exported
 * reset, and a failed refresh falls back to the cached copy. Deno gives each
 * test file its own module graph, so only tests in this file share the
 * cache. All catalog flows therefore live in one test whose steps run in a
 * fixed order starting from a cold cache, and no other test loads the
 * catalog (their fetch fakes reject the catalog request).
 */
import { assert, assertEquals, assertRejects } from "@std/assert";
import { Confirm, Input, Secret, Select } from "@cliffy/prompt";
import {
  type GatewayConnectionAnswer,
  promptGatewayConnection,
} from "../../src/dive/gateway_connection/mod.ts";
import type { ProviderConnections } from "../../src/core/model_connection_config.ts";
import { providerOAuthSecretName } from "../../src/agent/providers/gateway_oauth.ts";
import { isDockerEnvironment } from "../../src/core/env.ts";

/** The subset of a Cliffy prompt class that the tests patch. */
interface InjectablePrompt {
  prompt(options: PromptOptions): Promise<unknown>;
  inject(value: string): void;
}

/** The prompt options the tests record and extend. */
interface PromptOptions {
  readonly message: string;
  readonly default?: unknown;
  readonly writer?: { writeSync(data: Uint8Array): number };
}

/** A prompt shown to the user, with the default it offered. */
interface ShownPrompt {
  readonly kind: string;
  readonly message: string;
  readonly default: unknown;
}

/** An outbound HTTP request made during a flow. */
interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly body: string;
}

/** A keychain read or write made during a flow. */
interface SecretOperation {
  readonly op: "get" | "set";
  readonly name: string;
  readonly ok: boolean;
}

/** Fakes standing in for the network and the OS keychain. */
interface FakeServices {
  /** Answers routed requests; return undefined to reject the request. */
  readonly route?: (request: Request) => Response | undefined;
  readonly secrets?: Readonly<Record<string, string>>;
  /**
   * Whether keychain writes succeed. Defaults to "fail", so a flow that
   * unexpectedly starts a sign-in stops at its first write instead of
   * waiting on a loopback callback.
   */
  readonly secretWrites?: "succeed" | "fail";
}

/** What one scripted run of the prompt observed. */
interface PromptRun {
  readonly result: Promise<GatewayConnectionAnswer>;
  readonly shown: readonly ShownPrompt[];
  readonly logs: readonly string[];
  readonly requests: readonly RecordedRequest[];
  readonly secretOps: readonly SecretOperation[];
  readonly secrets: ReadonlyMap<string, string>;
  readonly unexpectedCommands: readonly string[];
  readonly leftover: readonly string[];
}

/** The mutable record a fake keychain writes into. */
interface KeychainRecord {
  readonly secrets: Map<string, string>;
  readonly writesSucceed: boolean;
  readonly ops: SecretOperation[];
  readonly unexpected: string[];
}

/** The parts of a `Deno.CommandOutput` the keychain backends read. */
interface FakeCommandOutput {
  readonly success: boolean;
  readonly code: number;
  readonly signal: null;
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
}

const promptClasses: ReadonlyArray<readonly [string, InjectablePrompt]> = [
  ["Confirm", Confirm as unknown as InjectablePrompt],
  ["Input", Input as unknown as InjectablePrompt],
  ["Secret", Secret as unknown as InjectablePrompt],
  ["Select", Select as unknown as InjectablePrompt],
];

const catalogURL =
  "https://models.opencode.ai/experimental/v2.0/api.json?type=chat";

const catalogFixture = {
  acme: {
    name: "Acme",
    models: {
      "acme-1": {
        id: "acme-1",
        name: "Acme One",
        type: "chat",
        modalities: { output: ["text"] },
        api: {
          "chat-completions": {
            base_url: "https://api.acme.test/v1",
            sdk: { aisdk: "@ai-sdk/openai-compatible" },
          },
        },
      },
    },
  },
};

const silentWriter = { writeSync: (data: Uint8Array) => data.length };

/** The keychain fake works only where the store shells out to a CLI. */
const keychainFakeUnsupported = isDockerEnvironment() ||
  (Deno.build.os !== "linux" && Deno.build.os !== "darwin");

const encoder = new TextEncoder();

function commandOutput(success: boolean, stdout = ""): FakeCommandOutput {
  return {
    success,
    code: success ? 0 : 1,
    signal: null,
    stdout: encoder.encode(stdout),
    stderr: new Uint8Array(),
  };
}

/** Run a `secret-tool` or `security` invocation against the fake store. */
function runKeychainCommand(
  record: KeychainRecord,
  command: string,
  args: readonly string[],
  stdin: string,
): FakeCommandOutput {
  const linux = command === "secret-tool";
  const name = args[args.indexOf(linux ? "key" : "-a") + 1];
  const op = args[0];
  if (op === "lookup" || op === "find-generic-password") {
    const value = record.secrets.get(name);
    record.ops.push({ op: "get", name, ok: value !== undefined });
    return commandOutput(value !== undefined, value);
  }
  if (op === "store" || op === "add-generic-password") {
    const ok = record.writesSucceed;
    record.ops.push({ op: "set", name, ok });
    if (ok) {
      record.secrets.set(name, linux ? stdin : args[args.indexOf("-w") + 1]);
    }
    return commandOutput(ok);
  }
  if (op === "clear" || op === "delete-generic-password") {
    record.secrets.delete(name);
    return commandOutput(true);
  }
  record.unexpected.push([command, ...args].join(" "));
  return commandOutput(false);
}

/** A `Deno.Command` stand-in that serves keychain commands from memory. */
function createFakeCommand(record: KeychainRecord): typeof Deno.Command {
  class FakeCommand {
    readonly #command: string;
    readonly #args: readonly string[];
    constructor(command: string | URL, options?: Deno.CommandOptions) {
      this.#command = String(command);
      this.#args = options?.args?.map(String) ?? [];
    }
    spawn() {
      const chunks: Uint8Array[] = [];
      const stdin = new WritableStream<Uint8Array>({
        write: (chunk) => {
          chunks.push(chunk);
        },
      });
      const output = () => {
        const text = chunks.map((chunk) => new TextDecoder().decode(chunk))
          .join("");
        return Promise.resolve(
          runKeychainCommand(record, this.#command, this.#args, text),
        );
      };
      return { stdin, output };
    }
  }
  return FakeCommand as unknown as typeof Deno.Command;
}

/** A `fetch` stand-in that records requests and answers routed ones. */
function createFakeFetch(
  requests: RecordedRequest[],
  route: FakeServices["route"],
): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push({
      method: request.method,
      url: request.url,
      authorization: request.headers.get("authorization"),
      body: await request.clone().text(),
    });
    const response = route?.(request);
    if (!response) throw new TypeError(`Unexpected fetch: ${request.url}`);
    return response;
  };
}

/** Make every prompt class answer from `queue`, recording what it showed. */
function installScriptedPrompts(queue: string[], shown: ShownPrompt[]): void {
  for (const [kind, cls] of promptClasses) {
    const original = cls.prompt.bind(cls);
    cls.prompt = (options: PromptOptions) => {
      shown.push({ kind, message: options.message, default: options.default });
      const answer = queue.shift();
      if (answer === undefined) {
        throw new Error(`Scripted answers exhausted at: ${options.message}`);
      }
      cls.inject(answer);
      return original({ ...options, writer: silentWriter });
    };
  }
}

/**
 * Answer the prompts of `flow` in order, recording what the user saw. The
 * originals are captured before any replacement, and every replacement is
 * installed inside the `try`, so the `finally` always restores them all.
 */
async function runScriptedPrompts(
  answers: readonly string[],
  flow: () => Promise<GatewayConnectionAnswer>,
  services: FakeServices = {},
): Promise<PromptRun> {
  const queue = [...answers];
  const shown: ShownPrompt[] = [];
  const logs: string[] = [];
  const requests: RecordedRequest[] = [];
  const keychain: KeychainRecord = {
    secrets: new Map(Object.entries(services.secrets ?? {})),
    writesSucceed: services.secretWrites === "succeed",
    ops: [],
    unexpected: [],
  };
  const originals = promptClasses.map(([, cls]) => cls.prompt);
  const originalLog = console.log;
  const originalFetch = globalThis.fetch;
  const originalCommand = Deno.Command;
  let result: Promise<GatewayConnectionAnswer>;
  try {
    installScriptedPrompts(queue, shown);
    console.log = (...args: unknown[]) => logs.push(args.join(" "));
    globalThis.fetch = createFakeFetch(requests, services.route);
    Deno.Command = createFakeCommand(keychain);
    result = flow();
    await Promise.allSettled([result]);
  } finally {
    promptClasses.forEach(([, cls], i) => cls.prompt = originals[i]);
    console.log = originalLog;
    globalThis.fetch = originalFetch;
    Deno.Command = originalCommand;
  }
  return {
    result,
    shown,
    logs,
    requests,
    secretOps: keychain.ops,
    secrets: keychain.secrets,
    unexpectedCommands: keychain.unexpected,
    leftover: queue,
  };
}

/** Run with the given environment variables set, restoring them afterwards. */
async function withEnv<T>(
  env: Readonly<Record<string, string | undefined>>,
  run: () => Promise<T>,
): Promise<T> {
  const saved = Object.keys(env).map((name) => [name, Deno.env.get(name)]);
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) Deno.env.delete(name);
    else Deno.env.set(name, value);
  }
  try {
    return await run();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) Deno.env.delete(name!);
      else Deno.env.set(name!, value);
    }
  }
}

/** The messages of the prompts shown, in order. */
function shownMessages(run: PromptRun): string[] {
  return run.shown.map((shown) => shown.message);
}

/** A minimal successful OpenAI-compatible chat completion. */
function chatCompletion(): Response {
  return Response.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 1,
    model: "m1",
    choices: [{
      index: 0,
      message: { role: "assistant", content: "OK" },
      finish_reason: "stop",
    }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
}

/** Route requests whose URL starts with `prefix` to `respond`. */
function routePrefix(
  prefix: string,
  respond: (request: Request) => Response,
): (request: Request) => Response | undefined {
  return (request) =>
    request.url.startsWith(prefix) ? respond(request) : undefined;
}

const presetApiKeyPrompt =
  "API key (Enter for existing, environment, cloud, or anonymous credentials)";

const verificationFailedLog =
  "  Model verification failed. Check the model ID, endpoint, and credentials.";

/** The answer for the ChatGPT preset with its default name and model gpt-5. */
const chatGptAnswer: GatewayConnectionAnswer = {
  provider: "chatgpt",
  model: "gpt-5",
  connection: {
    model: "gpt-5",
    package: "openai/responses",
    account: "chatgpt",
    oauth: undefined,
    apiKey: undefined,
  },
};

const chatGptConnectionKeys = [
  "model",
  "package",
  "account",
  "oauth",
  "apiKey",
];

Deno.test("promptGatewayConnection: renamed Ollama preset carries the preset base URL", async () => {
  const run = await runScriptedPrompts(
    ["ollama", "local2", "m1", "", "", "n"],
    () => promptGatewayConnection(),
  );
  assertEquals(await run.result, {
    provider: "local2",
    model: "m1",
    connection: {
      model: "m1",
      package: "openai-compatible",
      settings: { baseURL: "http://127.0.0.1:11434/v1" },
    },
  });
  assertEquals(run.shown, [
    { kind: "Select", message: "Gateway or provider", default: undefined },
    { kind: "Input", message: "Connection name", default: "ollama" },
    {
      kind: "Input",
      message: "Model ID from the provider",
      default: undefined,
    },
    {
      kind: "Input",
      message: "API base URL (Enter for the provider default)",
      default: undefined,
    },
    { kind: "Secret", message: presetApiKeyPrompt, default: undefined },
    { kind: "Confirm", message: "Send a small test request?", default: true },
  ]);
  assertEquals(run.leftover, []);
  assertEquals(run.requests, []);
  assertEquals(run.secretOps, []);
});

Deno.test("promptGatewayConnection: Azure preset offers the saved entry's answers and saves a new model as a new entry", async () => {
  const existing: ProviderConnections = {
    azure: {
      model: "m0",
      package: "azure",
      settings: { resourceName: "old-res" },
    },
  };
  const before = structuredClone(existing);
  const run = await withEnv(
    { AZURE_RESOURCE_NAME: "env-res" },
    () =>
      runScriptedPrompts(
        ["azure", "", "m1", "", "", "sk-new", "n"],
        () => promptGatewayConnection(existing),
      ),
  );
  assertEquals(await run.result, {
    provider: "m1",
    model: "m1",
    connection: {
      model: "m1",
      package: "azure",
      catalogProvider: "azure",
      settings: { resourceName: "old-res" },
      apiKey: "sk-new",
    },
  });
  assertEquals(
    run.shown.map((shown) => [shown.message, shown.default]),
    [
      ["Gateway or provider", undefined],
      ["Connection name", "azure"],
      ["Model ID from the provider", "m0"],
      ["API base URL (Enter for the provider default)", undefined],
      ["Azure resource name", "old-res"],
      [presetApiKeyPrompt, undefined],
      ["Send a small test request?", true],
    ],
  );
  assertEquals(run.leftover, []);
  assertEquals(existing, before);
});

Deno.test("promptGatewayConnection: a new key for the same Azure model and deployment edits that entry", async () => {
  const existing: ProviderConnections = {
    azure: {
      model: "m0",
      package: "azure",
      settings: { resourceName: "old-res" },
      models: { m2: {} },
      apiKey: "secret:provider:azure:apiKey:old",
    },
  };
  const run = await runScriptedPrompts(
    ["azure", "", "m0", "", "", "sk-new", "n"],
    () => promptGatewayConnection(existing),
  );
  assertEquals(await run.result, {
    provider: "azure",
    model: "m0",
    connection: { ...existing.azure, apiKey: "sk-new" },
  });
  assertEquals(run.leftover, []);
});

/** A saved vLLM entry at :8000 with an inherited and a pinned model. */
function savedVllmAt8000(): ProviderConnections {
  return {
    vllm: {
      model: "org/model-a",
      settings: { baseURL: "http://127.0.0.1:8000/v1" },
      models: {
        "org/model-c": {},
        "org/pinned": { settings: { baseURL: "http://127.0.0.1:8009/v1" } },
      },
      apiKey: "secret:provider:vllm:apiKey:k8000",
    },
  };
}

/** Pick vLLM, keep the default name `vllm`, and answer model and URL. */
async function promptVllmAnswer(
  existing: ProviderConnections,
  model: string,
  baseURL: string,
) {
  const before = structuredClone(existing);
  const run = await runScriptedPrompts(
    ["vllm", "", model, baseURL, "", "n"],
    () => promptGatewayConnection(existing),
  );
  const answer = await run.result;
  assertEquals(run.leftover, []);
  assertEquals(run.requests, []);
  assertEquals(existing, before);
  return answer;
}

Deno.test("promptGatewayConnection: the same vLLM model at a new URL is a new entry and leaves vllm untouched", async () => {
  const answer = await promptVllmAnswer(
    savedVllmAt8000(),
    "org/model-a",
    "http://127.0.0.1:8001/v1",
  );
  assertEquals(answer, {
    provider: "org-model-a",
    model: "org/model-a",
    connection: {
      model: "org/model-a",
      package: "openai-compatible",
      catalogProvider: "vllm",
      settings: { baseURL: "http://127.0.0.1:8001/v1" },
    },
  });
});

Deno.test("promptGatewayConnection: a different vLLM model at a new URL is a new entry without the saved key", async () => {
  const answer = await promptVllmAnswer(
    savedVllmAt8000(),
    "org/model-b",
    "http://127.0.0.1:8001/v1",
  );
  assertEquals(answer.provider, "org-model-b");
  assertEquals(answer.connection, {
    model: "org/model-b",
    package: "openai-compatible",
    catalogProvider: "vllm",
    settings: { baseURL: "http://127.0.0.1:8001/v1" },
  });
});

Deno.test("promptGatewayConnection: a different vLLM model at the same URL is a new entry", async () => {
  const answer = await promptVllmAnswer(
    savedVllmAt8000(),
    "org/model-b",
    "",
  );
  assertEquals(answer.provider, "org-model-b");
  assertEquals(answer.connection, {
    model: "org/model-b",
    package: "openai-compatible",
    catalogProvider: "vllm",
    settings: { baseURL: "http://127.0.0.1:8000/v1" },
  });
});

Deno.test("promptGatewayConnection: a model the vllm entry already serves at its URL leaves the entry as saved", async () => {
  const existing = savedVllmAt8000();
  const answer = await promptVllmAnswer(existing, "org/model-c", "");
  assertEquals(answer.provider, "vllm");
  assertEquals(answer.model, "org/model-c");
  assertEquals(answer.connection, {
    ...existing.vllm,
    package: "openai-compatible",
  });
});

Deno.test("promptGatewayConnection: a model ID that names a provider never becomes that entry name", async () => {
  const answer = await promptVllmAnswer(
    savedVllmAt8000(),
    "openrouter",
    "http://127.0.0.1:8001/v1",
  );
  assertEquals(answer.provider, "openrouter-2");
  assertEquals(answer.connection.catalogProvider, "vllm");
});

Deno.test("promptGatewayConnection: a new entry does not copy credential settings from the prompted entry", async () => {
  const existing: ProviderConnections = {
    vllm: {
      model: "org/model-a",
      settings: {
        baseURL: "http://127.0.0.1:8000/v1",
        headers: { Authorization: "Bearer saved" },
        apiKey: "inline-saved",
      },
    },
  };
  const answer = await promptVllmAnswer(
    existing,
    "org/model-b",
    "http://127.0.0.1:8001/v1",
  );
  assertEquals(answer.provider, "org-model-b");
  assertEquals(answer.connection.settings, {
    baseURL: "http://127.0.0.1:8001/v1",
  });
  assertEquals(answer.connection.apiKey, undefined);
});

const remoteURL = "https://remote.example/v1";

/** A saved vLLM entry at :8000 with every kind of credential material. */
function credentialedVllm(
  oauth: boolean,
): ProviderConnections[string] {
  return {
    model: "org/model-a",
    settings: {
      baseURL: "http://127.0.0.1:8000/v1",
      headers: { Authorization: "Bearer vllm-header" },
      apiKey: "vllm-inline-key",
      body: { token: "vllm-body-token" },
    },
    apiKey: "secret:provider:vllm:apiKey:k8000",
    ...(oauth && {
      oauth: {
        deviceUrl: "https://auth.vllm.example/device",
        tokenUrl: "https://auth.vllm.example/token",
        clientId: "vllm-client",
        audience: "http://127.0.0.1:8000",
      },
    }),
  };
}

/** A saved entry that already serves `org/model-r` at the remote URL. */
function remoteOther(): ProviderConnections[string] {
  return {
    model: "org/model-r",
    package: "openai-compatible",
    settings: {
      baseURL: remoteURL,
      headers: { Authorization: "Bearer other-header" },
    },
    apiKey: "secret:provider:other:apiKey:remote",
  };
}

/** Run the vLLM preset prompt with the given answers and check nothing saved changed. */
async function promptVllmScripted(
  existing: ProviderConnections,
  answers: readonly string[],
) {
  const before = JSON.stringify(existing);
  const run = await runScriptedPrompts(
    answers,
    () => promptGatewayConnection(existing),
  );
  const answer = await run.result;
  assertEquals(run.leftover, []);
  assertEquals(run.requests, []);
  assertEquals(JSON.stringify(existing), before);
  return answer;
}

Deno.test("promptGatewayConnection: placing on another entry carries none of the prompted entry's credentials", async () => {
  const existing: ProviderConnections = {
    vllm: credentialedVllm(true),
    other: remoteOther(),
  };
  const vllmBefore = JSON.stringify(existing.vllm);
  const answer = await promptVllmScripted(
    existing,
    ["vllm", "", "org/model-r", remoteURL, "n", "n"],
  );
  assertEquals(answer.provider, "other");
  assertEquals(answer.connection, {
    model: "org/model-r",
    package: "openai-compatible",
    settings: {
      baseURL: remoteURL,
      headers: { Authorization: "Bearer other-header" },
    },
    apiKey: "secret:provider:other:apiKey:remote",
  });
  assertEquals(JSON.stringify(existing.vllm), vllmBefore);
});

Deno.test("promptGatewayConnection: a new entry inherits no credentials from the prompted entry", async () => {
  const answer = await promptVllmScripted(
    { vllm: credentialedVllm(true) },
    ["vllm", "", "org/model-b", "https://new.example/v1", "n", "n"],
  );
  assertEquals(answer, {
    provider: "org-model-b",
    model: "org/model-b",
    connection: {
      model: "org/model-b",
      package: "openai-compatible",
      catalogProvider: "vllm",
      settings: { baseURL: "https://new.example/v1" },
    },
  });
});

Deno.test("promptGatewayConnection: a key typed in the prompt goes only to the placed entry", async () => {
  const existing: ProviderConnections = {
    vllm: credentialedVllm(false),
    other: remoteOther(),
  };
  const vllmBefore = JSON.stringify(existing.vllm);
  const answer = await promptVllmScripted(
    existing,
    ["vllm", "", "org/model-r", remoteURL, "n", "sk-typed", "n"],
  );
  assertEquals(answer.provider, "other");
  assertEquals(answer.connection, {
    ...remoteOther(),
    apiKey: "sk-typed",
  });
  assertEquals(JSON.stringify(existing.vllm), vllmBefore);
});

Deno.test("promptGatewayConnection: custom endpoint key order and transport prompt", async () => {
  const run = await runScriptedPrompts(
    ["custom", "my-conn", "", "m1", "http://local.test/v1", "sk-1", "n"],
    () => promptGatewayConnection(),
  );
  const answer = await run.result;
  assertEquals(answer, {
    provider: "my-conn",
    model: "m1",
    connection: {
      model: "m1",
      package: "openai-compatible",
      settings: { baseURL: "http://local.test/v1" },
      apiKey: "sk-1",
    },
  });
  assertEquals(Object.keys(answer.connection), [
    "model",
    "package",
    "settings",
    "apiKey",
  ]);
  assertEquals(run.shown[2], {
    kind: "Input",
    message: "Model transport",
    default: "openai-compatible",
  });
  assertEquals(run.leftover, []);
});

Deno.test("promptGatewayConnection: rejects the reserved connection name", async () => {
  const run = await runScriptedPrompts(
    ["custom", "triggerfish"],
    () => promptGatewayConnection(),
  );
  await assertRejects(
    () => run.result,
    Error,
    "Enter a provider ID using letters, digits, dots, underscores or hyphens.",
  );
  assertEquals(run.leftover, []);
});

Deno.test("promptGatewayConnection: rejects a base URL with embedded credentials", async () => {
  const run = await runScriptedPrompts(
    ["custom", "c", "", "m1", "https://u:p@x.example"],
    () => promptGatewayConnection(),
  );
  await assertRejects(
    () => run.result,
    Error,
    "Enter an HTTP or HTTPS URL without embedded credentials.",
  );
  assertEquals(run.leftover, []);
});

Deno.test("promptGatewayConnection: discarding an unverified connection starts over", async () => {
  const run = await runScriptedPrompts(
    [
      ...["custom", "my-conn", "", "m1", "http://local.test/v1", "sk-1", "y"],
      "n",
      ...["ollama", "", "m2", "", "", "n"],
    ],
    () => promptGatewayConnection(),
    {
      route: routePrefix(
        "http://local.test/v1/",
        () => Response.json({ error: { message: "bad" } }, { status: 400 }),
      ),
    },
  );
  assertEquals(await run.result, {
    provider: "ollama",
    model: "m2",
    connection: {
      model: "m2",
      package: "openai-compatible",
    },
  });
  assertEquals(shownMessages(run).slice(6, 9), [
    "Send a small test request?",
    "Keep this connection anyway?",
    "Gateway or provider",
  ]);
  assertEquals(run.shown[7].default, false);
  assertEquals(run.logs, [verificationFailedLog]);
  assertEquals(
    run.requests.map(({ method, url, authorization }) => [
      method,
      url,
      authorization,
    ]),
    [["POST", "http://local.test/v1/chat/completions", "Bearer sk-1"]],
  );
  assertEquals(run.leftover, []);
});

Deno.test("promptGatewayConnection: keeping an unverified connection returns it", async () => {
  const run = await runScriptedPrompts(
    ["custom", "my-conn", "", "m1", "http://local.test/v1", "sk-1", "y", "y"],
    () => promptGatewayConnection(),
    {
      route: routePrefix(
        "http://local.test/v1/",
        () => Response.json({ error: { message: "bad" } }, { status: 400 }),
      ),
    },
  );
  assertEquals((await run.result).provider, "my-conn");
  assertEquals(run.logs, [verificationFailedLog]);
  assertEquals(run.leftover, []);
});

Deno.test({
  name:
    "promptGatewayConnection: test request resolves a stored key from the keychain",
  ignore: keychainFakeUnsupported,
  fn: async () => {
    const existing: ProviderConnections = {
      prev: {
        model: "old-model",
        package: "openai-compatible",
        settings: { baseURL: "http://prev.test/v1" },
        apiKey: "secret:provider:prev:apiKey",
      },
    };
    const run = await runScriptedPrompts(
      ["custom", "prev", "", "", "", "", "y"],
      () => promptGatewayConnection(existing),
      {
        route: routePrefix("http://prev.test/v1/", chatCompletion),
        secrets: { "provider:prev:apiKey": "sk-stored" },
      },
    );
    const answer = await run.result;
    assertEquals(answer, {
      provider: "prev",
      model: "old-model",
      connection: {
        model: "old-model",
        package: "openai-compatible",
        settings: { baseURL: "http://prev.test/v1" },
        apiKey: "secret:provider:prev:apiKey",
      },
    });
    assertEquals(
      run.shown.map((shown) => [shown.message, shown.default]),
      [
        ["Gateway or provider", undefined],
        ["Connection name", undefined],
        ["Model transport", "openai-compatible"],
        ["Model ID from the provider", "old-model"],
        [
          "API base URL (Enter for the provider default)",
          "http://prev.test/v1",
        ],
        [presetApiKeyPrompt, undefined],
        ["Send a small test request?", true],
      ],
    );
    assertEquals(run.secretOps, [
      { op: "get", name: "provider:prev:apiKey", ok: true },
    ]);
    assertEquals(run.requests.length, 1);
    assertEquals(run.requests[0].url, "http://prev.test/v1/chat/completions");
    assertEquals(run.requests[0].authorization, "Bearer sk-stored");
    assertEquals(JSON.parse(run.requests[0].body).model, "old-model");
    assertEquals(run.logs, ["  ✓ Model connection verified."]);
    assertEquals(run.unexpectedCommands, []);
    assertEquals(run.leftover, []);
  },
});

Deno.test({
  name:
    "promptGatewayConnection: OAuth device application is authorized and stored",
  ignore: keychainFakeUnsupported,
  fn: async () => {
    const oauth = {
      deviceUrl: "https://idp.test/device",
      tokenUrl: "https://idp.test/token",
      clientId: "client-1",
      scope: "read write",
      audience: "https://api.oa.test",
    };
    const run = await runScriptedPrompts(
      [
        ...["custom", "oa", "", "m1", "https://api.oa.test/v1", "y"],
        ...[oauth.deviceUrl, oauth.tokenUrl, oauth.clientId, oauth.scope],
        ...["y", "n"],
      ],
      () => promptGatewayConnection(),
      {
        secretWrites: "succeed",
        route: (request) => {
          if (request.url === oauth.deviceUrl) {
            return Response.json({
              device_code: "device-1",
              user_code: "ABCD-1234",
              verification_uri: "https://idp.test/verify",
              interval: 1,
              expires_in: 60,
            });
          }
          if (request.url === oauth.tokenUrl) {
            return Response.json({
              access_token: "access-1",
              token_type: "Bearer",
              expires_in: 3600,
            });
          }
          return undefined;
        },
      },
    );
    assertEquals(await run.result, {
      provider: "oa",
      model: "m1",
      connection: {
        model: "m1",
        package: "openai-compatible",
        oauth,
        apiKey: undefined,
        settings: { baseURL: "https://api.oa.test/v1" },
      },
    });
    assertEquals(shownMessages(run).slice(5), [
      "Configure a registered OAuth device application?",
      "Device authorization URL",
      "Token exchange URL",
      "Application client ID",
      "OAuth scopes",
      "Authorize this provider now?",
      "Send a small test request?",
    ]);
    assertEquals(run.logs, [
      "Open https://idp.test/verify and enter ABCD-1234.",
    ]);
    assertEquals(
      run.requests.map(({ method, url, body }) => [method, url, body]),
      [
        [
          "POST",
          oauth.deviceUrl,
          "client_id=client-1&scope=read+write",
        ],
        [
          "POST",
          oauth.tokenUrl,
          "client_id=client-1&grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code&device_code=device-1",
        ],
      ],
    );
    const secretName = providerOAuthSecretName("oa", oauth);
    assertEquals(run.secretOps, [{ op: "set", name: secretName, ok: true }]);
    const stored = JSON.parse(run.secrets.get(secretName) ?? "{}");
    assertEquals(stored.access, "access-1");
    assert(typeof stored.expiresAt === "number");
    assertEquals(run.unexpectedCommands, []);
    assertEquals(run.leftover, []);
  },
});

Deno.test("promptGatewayConnection: failed OAuth authorization keeps the connection", async () => {
  const run = await runScriptedPrompts(
    [
      ...["custom", "oa", "", "m1", "https://api.oa.test/v1", "y"],
      ...["https://idp.test/device", "https://idp.test/token", "client-1", ""],
      "y",
    ],
    () => promptGatewayConnection(),
    {
      route: routePrefix(
        "https://idp.test/device",
        () => Response.json({ error: "invalid_client" }, { status: 400 }),
      ),
    },
  );
  const answer = await run.result;
  assertEquals(answer.connection.oauth, {
    deviceUrl: "https://idp.test/device",
    tokenUrl: "https://idp.test/token",
    clientId: "client-1",
    scope: undefined,
    audience: "https://api.oa.test",
  });
  assertEquals(run.logs, [
    "  Authorization did not complete. You can sign in from Tidepool under Management → Models.",
  ]);
  assertEquals(run.requests.map(({ url }) => url), ["https://idp.test/device"]);
  assertEquals(run.secretOps, []);
  assertEquals(run.leftover, []);
});

Deno.test("promptGatewayConnection: declining ChatGPT sign-in keeps the account connection", async () => {
  const run = await runScriptedPrompts(
    ["chatgpt", "", "gpt-5", "", "n", "n"],
    () => promptGatewayConnection(),
  );
  const answer = await run.result;
  assertEquals(answer, chatGptAnswer);
  assertEquals(Object.keys(answer.connection), chatGptConnectionKeys);
  assertEquals(shownMessages(run), [
    "Gateway or provider",
    "Connection name",
    "Model ID from the provider",
    "API base URL (Enter for the provider default)",
    "Continue with ChatGPT now?",
    "Send a small test request?",
  ]);
  assertEquals(run.shown[4].default, true);
  assertEquals(run.requests, []);
  assertEquals(run.secretOps, []);
  assertEquals(run.leftover, []);
});

Deno.test({
  name:
    "promptGatewayConnection: ChatGPT sign-in failure keeps the connection without a test request",
  ignore: keychainFakeUnsupported,
  fn: async () => {
    const run = await runScriptedPrompts(
      ["chatgpt", "", "gpt-5", "", "y"],
      () => promptGatewayConnection(),
      { secretWrites: "fail" },
    );
    const answer = await run.result;
    assertEquals(answer, chatGptAnswer);
    assertEquals(run.secretOps, [
      { op: "get", name: "provider:chatgpt:chatgpt-account", ok: false },
      { op: "get", name: "provider:chatgpt:host", ok: false },
      { op: "set", name: "provider:chatgpt:host", ok: false },
    ]);
    assertEquals(run.logs, [
      "  ChatGPT sign-in was not completed. You can sign in from Tidepool model management.",
    ]);
    assertEquals(run.requests, []);
    assertEquals(run.unexpectedCommands, []);
    assertEquals(run.leftover, []);
  },
});

Deno.test("promptGatewayConnection: public model catalog flows", async (t) => {
  let catalogAvailable = false;
  const route = (request: Request) => {
    if (request.url !== catalogURL) return undefined;
    return catalogAvailable
      ? Response.json(catalogFixture)
      : new Response("unavailable", { status: 503 });
  };
  const acmeAnswers = ["catalog", "acme", "acme-1", "", "", "sk-acme", "n"];
  const acmeAnswer = {
    provider: "acme",
    model: "acme-1",
    connection: {
      model: "acme-1",
      catalogProvider: "acme",
      env: [],
      settings: { baseURL: "https://api.acme.test/v1" },
      models: {
        "acme-1": {
          package: "@ai-sdk/openai-compatible",
          settings: { baseURL: "https://api.acme.test/v1" },
        },
      },
      apiKey: "sk-acme",
    },
  };

  await t.step(
    "an unavailable catalog falls back to the gateway list",
    async () => {
      const run = await runScriptedPrompts(
        ["catalog", "ollama", "", "m1", "", "", "n"],
        () => promptGatewayConnection(),
        { route },
      );
      assertEquals((await run.result).provider, "ollama");
      assertEquals(shownMessages(run).slice(0, 2), [
        "Gateway or provider",
        "Gateway or provider",
      ]);
      assertEquals(run.logs, [
        "  The public model catalog is unavailable. Select a preset or enter an endpoint.",
      ]);
      assertEquals(run.requests.map(({ url }) => url), [catalogURL]);
      assertEquals(run.leftover, []);
    },
  );

  await t.step(
    "a catalog provider asks for its deployment endpoint",
    async () => {
      catalogAvailable = true;
      const run = await runScriptedPrompts(
        acmeAnswers,
        () => promptGatewayConnection(),
        { route },
      );
      const answer = await run.result;
      assertEquals(answer, acmeAnswer);
      assertEquals(Object.keys(answer.connection), [
        "model",
        "catalogProvider",
        "env",
        "settings",
        "models",
        "apiKey",
      ]);
      assertEquals(
        run.shown.map((shown) => [shown.message, shown.default]),
        [
          ["Gateway or provider", undefined],
          ["Catalog provider", undefined],
          ["Catalog model", undefined],
          ["Connection name", "acme"],
          ["API base URL for your deployment", "https://api.acme.test/v1"],
          [
            "API key (Enter for existing, cloud, or anonymous credentials)",
            undefined,
          ],
          ["Send a small test request?", true],
        ],
      );
      assertEquals(run.logs, []);
      assertEquals(run.requests.map(({ url }) => url), [catalogURL]);
      assertEquals(run.leftover, []);
    },
  );

  await t.step(
    "a loaded catalog is reused without another request",
    async () => {
      catalogAvailable = false;
      const run = await runScriptedPrompts(
        acmeAnswers,
        () => promptGatewayConnection(),
        { route },
      );
      assertEquals(await run.result, acmeAnswer);
      assertEquals(run.requests, []);
      assertEquals(run.leftover, []);
    },
  );
});
