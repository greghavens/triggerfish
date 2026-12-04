import { isAbsolute, join } from "@std/path";
import type { ProviderConnectionConfig } from "../../core/model_connection_config.ts";
import type { LlmProvider, LlmUsage } from "../../core/types/llm.ts";
import type { SecretStore } from "../../core/secrets/keychain/keychain.ts";
import { providerOAuthAccess } from "./gateway_oauth.ts";
import type { CopilotClient } from "@github/copilot-sdk";

async function withCopilot<T>(
  name: string,
  config: ProviderConnectionConfig,
  operation: (client: CopilotClient, cwd: string) => Promise<T>,
  signal?: AbortSignal,
  secrets?: SecretStore,
) {
  signal?.throwIfAborted();
  const token = config.oauth
    ? await providerOAuthAccess(name, config.oauth, secrets)
    : config.apiKey ??
      (config.env ?? ["COPILOT_GITHUB_TOKEN"]).map((key) => Deno.env.get(key))
        .find(Boolean);
  if (!token) {
    throw new Error("Authorize GitHub Copilot or configure a Copilot token.");
  }
  const cli = config.settings?.cliPath ?? "copilot";
  if (typeof cli !== "string" || (cli !== "copilot" && !isAbsolute(cli))) {
    throw new Error("The Copilot executable must use an absolute path.");
  }
  const { CopilotClient, RuntimeConnection } = await import(
    "@github/copilot-sdk"
  );
  signal?.throwIfAborted();
  const temporary = await Deno.makeTempDir({ prefix: "triggerfish-copilot-" });
  let client: CopilotClient | undefined;
  const interrupted = Promise.withResolvers<never>();
  const abort = () => interrupted.reject(signal?.reason);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    const work = join(temporary, "work");
    await Deno.mkdir(work);
    client = new CopilotClient({
      mode: "empty",
      connection: RuntimeConnection.forStdio({
        path: cli,
        env: {
          PATH: Deno.env.get("PATH") ?? "",
          HOME: temporary,
          USERPROFILE: temporary,
          ...(Deno.env.get("SystemRoot") &&
            { SystemRoot: Deno.env.get("SystemRoot")! }),
        },
      }),
      baseDirectory: temporary,
      workingDirectory: work,
      gitHubToken: token,
      useLoggedInUser: false,
      logLevel: "error",
    });
    const active = client;
    return await Promise.race([
      active.start().then(async () => {
        signal?.throwIfAborted();
        return await operation(active, work);
      }),
      interrupted.promise,
    ]);
  } finally {
    signal?.removeEventListener("abort", abort);
    await client?.stop().catch(() => undefined);
    await Deno.remove(temporary, { recursive: true }).catch(() => undefined);
  }
}

/** List model entitlements using the same managed account as inference. */
export function discoverCopilotModels(
  name: string,
  config: ProviderConnectionConfig,
  signal: AbortSignal,
  secrets: SecretStore,
) {
  return withCopilot(
    name,
    config,
    async (client) =>
      (await client.listModels())
        .map(({ id, name }) => ({ id, label: name })),
    signal,
    secrets,
  );
}

/** A text completion through a disposable, tool-free Copilot SDK session. */
export function createCopilotProvider(
  name: string,
  model: string,
  config: ProviderConnectionConfig,
  variant?: string,
): LlmProvider {
  const entry = Object.hasOwn(config.models ?? {}, model)
    ? config.models?.[model]
    : undefined;
  const variants = entry?.variants ?? {};
  const options = variant && Object.hasOwn(variants, variant)
    ? variants[variant]
    : undefined;
  const configuredEffort = options?.providerOptions?.copilot;
  const reasoningEffort =
    configuredEffort && typeof configuredEffort === "object" &&
      "reasoningEffort" in configuredEffort &&
      typeof configuredEffort.reasoningEffort === "string"
      ? configuredEffort.reasoningEffort
      : undefined;
  return {
    name,
    model,
    variant,
    variants: Object.keys(variants),
    forVariant: (id) =>
      Object.hasOwn(variants, id)
        ? createCopilotProvider(name, model, config, id)
        : undefined,
    supportsStreaming: false,
    contextWindow: options?.contextWindow ?? entry?.contextWindow,
    async complete(messages, _tools, args) {
      const signal = args.signal as AbortSignal | undefined;
      const timeout = AbortSignal.timeout(120_000);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      try {
        return await withCopilot(name, config, async (client, cwd) => {
          const instruction = messages.filter(({ role }) => role === "system")
            .map(({ content }) => String(content)).join("\n\n");
          const conversation = messages.filter(({ role }) => role !== "system");
          const session = await client.createSession({
            model: entry?.modelID ?? model,
            ...(reasoningEffort && { reasoningEffort }),
            systemMessage: { mode: "append", content: instruction },
            availableTools: [],
            enableConfigDiscovery: false,
            enableSessionTelemetry: false,
            memory: { enabled: false },
            infiniteSessions: { enabled: false },
            workingDirectory: cwd,
            mcpServers: {},
            onPermissionRequest: () => Promise.resolve({ kind: "reject" }),
          });
          let usage: LlmUsage = { inputTokens: 0, outputTokens: 0 };
          const stopUsage = session.on("assistant.usage", ({ data }) => {
            usage = {
              inputTokens: usage.inputTokens + (data.inputTokens ?? 0),
              outputTokens: usage.outputTokens + (data.outputTokens ?? 0),
              ...(data.cacheReadTokens !== undefined && {
                cachedInputTokens: (usage.cachedInputTokens ?? 0) +
                  data.cacheReadTokens,
              }),
              ...(data.reasoningTokens !== undefined && {
                reasoningTokens: (usage.reasoningTokens ?? 0) +
                  data.reasoningTokens,
              }),
            };
          });
          try {
            combined.throwIfAborted();
            const response = await session.sendAndWait(
              "Respond to the final user message in this conversation.\n" +
                JSON.stringify(conversation),
              110_000,
            );
            if (!response?.data.content?.trim()) {
              throw new Error("Missing provider response.");
            }
            return {
              content: response.data.content,
              toolCalls: [],
              usage,
              finishReason: "stop",
            };
          } finally {
            stopUsage();
            await session.disconnect().catch(() => undefined);
          }
        }, combined);
      } catch {
        combined.throwIfAborted();
        throw new Error("GitHub Copilot request failed.");
      }
    },
  };
}
