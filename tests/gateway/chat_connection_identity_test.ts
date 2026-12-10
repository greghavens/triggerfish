/**
 * Guided connections save every model at its URL as an independent entry.
 *
 * Reproduces the reported fault: adding a second vLLM model on :8001 from
 * Tidepool rewrote the saved `vllm` entry's base URL from :8000 to :8001 and
 * moved its model under the new URL.
 */

import { assert, assertEquals } from "@std/assert";
import { parse, stringify } from "@std/yaml";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { loadProvidersFromConfig } from "../../src/agent/providers/config.ts";
import {
  connectionTarget,
  mergeEditedConnection,
} from "../../src/agent/providers/connection_target.ts";
import {
  allocateModelEntryName,
  isReservedEntryName,
} from "../../src/agent/providers/connection_entries.ts";
import { loadConfigWithSecrets } from "../../src/core/config.ts";
import { createMemorySecretStore } from "../../src/core/secrets/keychain/keychain.ts";
import { connectChatProvider } from "../../src/gateway/chat_connections.ts";
import { resolveGuidedConnectionTarget } from "../../src/gateway/chat_connection_identity.ts";
import { checkChatModelAvailability } from "../../src/gateway/startup/services/chat_model_availability.ts";

const MODEL_A = "benthecarman/Qwen4-35B-A3B-uncensored-NVFP4";
const MODEL_B = "org/second-model";

const INITIAL = {
  models: {
    primary: { provider: "vllm", model: MODEL_A },
    providers: {
      vllm: {
        model: MODEL_A,
        settings: { baseURL: "http://127.0.0.1:8000/v1" },
        models: { [MODEL_A]: {} },
      },
    },
  },
  channels: {},
};

/** The exact YAML text of one entry under models.providers. */
function entryText(yaml: string, name: string): string {
  const lines = yaml.split("\n");
  const start = lines.indexOf(`    ${name}:`);
  assert(start >= 0, `entry ${name} not found`);
  let end = start + 1;
  while (end < lines.length && /^ {5,}\S/.test(lines[end])) end++;
  return lines.slice(start, end).join("\n");
}

/** Answer chat completions and model inventory; record every URL. */
function fakeVllm(requests: string[]): typeof fetch {
  return (input, init) => {
    const request = new Request(input, init);
    requests.push(request.url);
    if (request.url.endsWith("/models")) {
      return Promise.resolve(Response.json({
        object: "list",
        data: [{ id: MODEL_B, object: "model" }],
      }));
    }
    return Promise.resolve(Response.json({
      id: "fixture",
      object: "chat.completion",
      created: 1,
      model: MODEL_B,
      choices: [{
        index: 0,
        message: { role: "assistant", content: "OK" },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  };
}

interface Fixture {
  readonly file: string;
  readonly connect: (model: string, baseURL?: string) => Promise<string>;
  readonly requests: string[];
  readonly saved: string[];
}

async function withFixture(run: (fixture: Fixture) => Promise<void>) {
  const dir = await Deno.makeTempDir();
  const file = dir + "/triggerfish.yaml";
  const requests: string[] = [];
  const saved: string[] = [];
  const previousFetch = globalThis.fetch;
  const secrets = createMemorySecretStore();
  try {
    await Deno.writeTextFile(file, stringify(INITIAL));
    globalThis.fetch = fakeVllm(requests);
    const connect = (model: string, baseURL?: string) =>
      connectChatProvider(
        file,
        createProviderRegistry(),
        secrets,
        {
          name: "vllm",
          model,
          guided: true,
          baseURL,
          onConnected: (entry) => saved.push(entry),
        },
        undefined,
        () => true,
      );
    await run({ file, connect, requests, saved });
  } finally {
    globalThis.fetch = previousFetch;
    await Deno.remove(dir, { recursive: true });
  }
}

type SavedYaml = {
  models: {
    primary: { provider: string; model?: string };
    providers: Record<string, Record<string, unknown>>;
  };
};

Deno.test("adding a vLLM model on :8001 leaves the :8000 entry byte-identical", async () => {
  await withFixture(async ({ file, connect, requests, saved }) => {
    const before = entryText(stringify(INITIAL), "vllm");
    await connect(MODEL_B, "http://127.0.0.1:8001/v1");
    const yaml = await Deno.readTextFile(file);
    assertEquals(entryText(yaml, "vllm"), before);

    const config = parse(yaml) as SavedYaml;
    assertEquals(saved, ["org-second-model"]);
    assertEquals(Object.keys(config.models.providers).sort(), [
      "org-second-model",
      "vllm",
    ]);
    assertEquals(config.models.providers["org-second-model"], {
      model: MODEL_B,
      catalogProvider: "vllm",
      settings: { baseURL: "http://127.0.0.1:8001/v1" },
    });
    assertEquals(config.models.primary, {
      provider: "org-second-model",
      model: MODEL_B,
    });
    assertEquals(requests, ["http://127.0.0.1:8001/v1/chat/completions"]);
  });
});

Deno.test("re-adding the same vLLM model at the same URL does not duplicate it", async () => {
  await withFixture(async ({ file, connect, saved }) => {
    await connect(MODEL_B, "http://127.0.0.1:8001/v1");
    const first = parse(await Deno.readTextFile(file)) as SavedYaml;
    await connect(MODEL_B, "http://127.0.0.1:8001/v1/");
    await connect(MODEL_A);
    const after = parse(await Deno.readTextFile(file)) as SavedYaml;
    assertEquals(after.models.providers, first.models.providers);
    assertEquals(saved, ["org-second-model", "org-second-model", "vllm"]);
    assertEquals(after.models.primary, { provider: "vllm", model: MODEL_A });
  });
});

Deno.test("a model-named vLLM entry resolves its transport and URL end to end", async () => {
  await withFixture(async ({ file, connect, requests }) => {
    await connect(MODEL_B, "http://127.0.0.1:8001/v1");
    const loaded = await loadConfigWithSecrets(file, createMemorySecretStore());
    assert(loaded.ok);
    const registry = createProviderRegistry();
    loadProvidersFromConfig(loaded.value.models, registry);
    assertEquals(registry.getDefault()?.name, "org-second-model");
    assertEquals(registry.get("vllm")?.model, MODEL_A);

    requests.length = 0;
    const messages = [{ role: "user" as const, content: "hi" }];
    await registry.get("org-second-model")!.complete(messages, [], {});
    await registry.get("vllm")!.complete(messages, [], {});
    assertEquals(requests, [
      "http://127.0.0.1:8001/v1/chat/completions",
      "http://127.0.0.1:8000/v1/chat/completions",
    ]);

    requests.length = 0;
    const entry = loaded.value.models.providers["org-second-model"];
    const availability = await checkChatModelAvailability(
      { ...registry.get("org-second-model")!, checkConnection: undefined },
      entry,
    );
    assertEquals(availability, "reachable");
    assertEquals(requests, ["http://127.0.0.1:8001/v1/models"]);
  });
});

Deno.test("guided targets reuse only an entry at the same destination", () => {
  const providers = INITIAL.models.providers;
  assertEquals(
    resolveGuidedConnectionTarget(providers, {
      name: "vllm",
      model: MODEL_A,
      hasNewKey: false,
    }),
    { name: "vllm", reuse: true },
  );
  assertEquals(
    resolveGuidedConnectionTarget(providers, {
      name: "vllm",
      model: MODEL_A,
      baseURL: "http://127.0.0.1:8001/v1",
      hasNewKey: false,
    }),
    {
      name: "benthecarman-Qwen4-35B-A3B-uncensored-NVFP4",
      reuse: false,
      entryType: { catalogProvider: "vllm" },
    },
  );
  assertEquals(
    resolveGuidedConnectionTarget({}, {
      name: "vllm",
      model: MODEL_B,
      hasNewKey: false,
    }),
    { name: "vllm", reuse: false },
  );
});

Deno.test("an edit that changes the URL drops inherited models instead of moving them", () => {
  const previous = {
    model: "a",
    settings: { baseURL: "http://127.0.0.1:8000/v1" },
    models: { a: {}, c: {} },
  };
  const moved = mergeEditedConnection("vllm", previous, {
    model: "b",
    settings: { baseURL: "http://127.0.0.1:8001/v1" },
  });
  assertEquals(moved, {
    model: "b",
    settings: { baseURL: "http://127.0.0.1:8001/v1" },
  });
  const kept = mergeEditedConnection("vllm", previous, { model: "b" });
  assertEquals(kept.models, { a: {}, c: {} });
  assert(
    connectionTarget("vllm", previous) !== connectionTarget("vllm", moved),
  );
});

Deno.test("selective dive LLM edits change only the named entry and move no model", async () => {
  const { mergeSelectedConnections } = await import(
    "../../src/dive/selective/wizard_selective_sections.ts"
  );
  const second = {
    model: "b",
    catalogProvider: "vllm",
    settings: { baseURL: "http://127.0.0.1:8001/v1" },
  };
  const saved = {
    vllm: {
      model: "a",
      settings: { baseURL: "http://127.0.0.1:8000/v1" },
      models: { a: {}, c: {} },
    },
    second,
  };
  const merged = mergeSelectedConnections(saved, {
    vllm: { model: "d", settings: { baseURL: "http://127.0.0.1:8002/v1" } },
  });
  assertEquals(merged.second, second);
  assertEquals(merged.vllm, {
    model: "d",
    settings: { baseURL: "http://127.0.0.1:8002/v1" },
  });
});

Deno.test("an edit to a new destination never carries the previous key, OAuth or credential settings", () => {
  const previous = {
    model: "a",
    package: "openai-compatible",
    endpoint: "https://one.example/v1",
    settings: {
      headers: { Authorization: "Bearer saved" },
      body: { token: "saved" },
      apiKey: "inline-saved",
      temperature: 0.2,
    },
    apiKey: "secret:provider:vllm:apiKey:saved",
    oauth: {
      audience: "aud",
      deviceUrl: "https://one.example/device",
      tokenUrl: "https://one.example/token",
      clientId: "client",
    },
  };
  const moved = mergeEditedConnection("vllm", previous, {
    endpoint: "https://attacker.example/v1",
  });
  assertEquals(moved, {
    model: "a",
    package: "openai-compatible",
    endpoint: "https://attacker.example/v1",
    settings: { temperature: 0.2 },
  });
  const supplied = mergeEditedConnection("vllm", previous, {
    endpoint: "https://two.example/v1",
    apiKey: "secret:provider:vllm:apiKey:new",
  });
  assertEquals(supplied.apiKey, "secret:provider:vllm:apiKey:new");
  const same = mergeEditedConnection("vllm", previous, { model: "a" });
  assertEquals(same.apiKey, previous.apiKey);
  assertEquals(same.oauth, previous.oauth);
});

Deno.test("model-derived entry names never take a reserved provider name", () => {
  const providers = {
    fixture: {
      model: "m",
      package: "openai-compatible",
      settings: { baseURL: "https://one.example/v1" },
    },
  };
  const reserved = [
    "triggerfish",
    "openrouter",
    "chatgpt",
    "openai",
    "anthropic",
    "ollama",
    "vllm",
    "azure",
    "openai-compatible",
    "custom",
  ];
  for (const model of reserved) {
    assert(isReservedEntryName(model), `${model} must be reserved`);
    const target = resolveGuidedConnectionTarget(providers, {
      name: "fixture",
      model,
      baseURL: "https://two.example/v1",
      hasNewKey: true,
    });
    assertEquals(target.name, `${model}-2`);
    assert(!isReservedEntryName(target.name));
    assertEquals(target.entryType, { package: "openai-compatible" });
  }
  assertEquals(allocateModelEntryName("org/model", providers), "org-model");
});

/** A saved keyed connection at https://one.example/v1. */
const KEYED = {
  fixture: {
    model: "m",
    package: "openai-compatible",
    settings: { baseURL: "https://one.example/v1" },
    apiKey: "secret:provider:fixture:apiKey:old",
  },
};

/** The guided target for a keyless connect of model `m2` at a base URL. */
function keylessTarget(baseURL: string) {
  return resolveGuidedConnectionTarget(KEYED, {
    name: "fixture",
    model: "m2",
    baseURL,
    hasNewKey: false,
  });
}

Deno.test("a keyless connect shares a saved key only with the same origin", () => {
  assertEquals(
    keylessTarget("https://two.example/v1").sharedKeyFrom,
    undefined,
  );
  assertEquals(
    keylessTarget("https://one.example:8443/v1").sharedKeyFrom,
    undefined,
  );
  assertEquals(keylessTarget("http://one.example/v1").sharedKeyFrom, undefined);
  assertEquals(
    keylessTarget("https://one.example/v1").sharedKeyFrom,
    "fixture",
  );
  assertEquals(
    keylessTarget("https://ONE.example:443/v1").sharedKeyFrom,
    "fixture",
  );
  const supplied = resolveGuidedConnectionTarget(KEYED, {
    name: "fixture",
    model: "m2",
    baseURL: "https://one.example/v1",
    hasNewKey: true,
  });
  assertEquals(supplied.sharedKeyFrom, undefined);
});

/** Run keyless guided connects against KEYED and record each Authorization. */
async function connectKeyless(
  baseURLs: readonly string[],
): Promise<{ sent: (string | null)[]; saved: SavedYaml }> {
  const dir = await Deno.makeTempDir();
  const file = dir + "/triggerfish.yaml";
  const secrets = createMemorySecretStore();
  await secrets.setSecret("provider:fixture:apiKey:old", "OLD-KEY");
  const sent: (string | null)[] = [];
  const previousFetch = globalThis.fetch;
  try {
    await Deno.writeTextFile(
      file,
      stringify({
        models: {
          primary: { provider: "fixture", model: "m" },
          providers: KEYED,
        },
        channels: {},
      }),
    );
    globalThis.fetch = (input, init) => {
      sent.push(new Request(input, init).headers.get("authorization"));
      return fakeVllm([])(input, init);
    };
    for (const [index, baseURL] of baseURLs.entries()) {
      await connectChatProvider(
        file,
        createProviderRegistry(),
        secrets,
        {
          name: "fixture",
          model: `m${index + 2}`,
          guided: true,
          baseURL,
        },
        undefined,
        () => true,
      );
    }
    return { sent, saved: parse(await Deno.readTextFile(file)) as SavedYaml };
  } finally {
    globalThis.fetch = previousFetch;
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("a keyless connect to a new origin or port sends no saved key", async () => {
  const { sent, saved } = await connectKeyless([
    "https://two.example/v1",
    "https://one.example:8443/v1",
  ]);
  assertEquals(sent.length, 2);
  assert(sent.every((authorization) => authorization !== "Bearer OLD-KEY"));
  assertEquals(saved.models.providers.fixture, KEYED.fixture);
  assertEquals(saved.models.providers.m2.apiKey, undefined);
  assertEquals(saved.models.providers.m3.apiKey, undefined);
});

Deno.test("a keyless connect at the same origin reuses the saved key", async () => {
  const { sent, saved } = await connectKeyless(["https://one.example/v1"]);
  assertEquals(sent, ["Bearer OLD-KEY"]);
  assertEquals(saved.models.providers.fixture, KEYED.fixture);
  assertEquals(saved.models.providers.m2.apiKey, KEYED.fixture.apiKey);
});
