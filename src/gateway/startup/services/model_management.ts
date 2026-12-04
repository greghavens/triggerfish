import {
  beginDeviceGrant,
  finishDeviceGrant,
  forgetProviderOAuth,
  providerOAuthAccess,
} from "../../../agent/providers/gateway_oauth.ts";
import { createProviderRegistry } from "../../../agent/llm.ts";
import { loadProvidersFromConfig } from "../../../agent/providers/config.ts";
import { monitorProviderRegistry } from "../../../agent/providers/monitoring.ts";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import {
  loadConfigWithSecrets,
  type TriggerFishConfig,
} from "../../../core/config.ts";
import { readConfigYaml, writeConfigYaml } from "../../../core/config_io.ts";
import { modelMonitor } from "../../../core/model_monitor.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
} from "../../../core/owner_socket.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import type {
  LlmProvider,
  LlmProviderRegistry,
} from "../../../core/types/llm.ts";
import {
  hasOAuthAudience,
  modelInventoryURL,
  type ProviderConnectionConfig,
} from "../../../core/model_connection_config.ts";
import { gatewayPresets } from "../../../agent/providers/gateway_presets.ts";
import {
  chatGptAccess,
  chatGptAccountStatus,
  chatGptAPI,
  signInChatGpt,
  signOutChatGpt,
} from "../../../agent/providers/chatgpt_account.ts";
import { validModelId } from "../../../core/model_connection_config.ts";
import { openAgentProfiles } from "../../../core/agent_profiles.ts";
import { discoverCopilotModels } from "../../../agent/providers/copilot_account.ts";
import { createModelConnectionSetup } from "./model_connection_setup.ts";
import { checkChatModelAvailability } from "./chat_model_availability.ts";
import { chatModelName } from "../../chat_models.ts";

function discoveryEndpoint(
  name: string,
  connection?: ProviderConnectionConfig,
) {
  if (!connection) return;
  if (connection.account === "chatgpt") return new URL(chatGptAPI + "/models");
  if (connection.modelsURL) return modelInventoryURL(connection.modelsURL);
  if (!["lmstudio", "ollama", "llama.cpp", "vllm"].includes(name)) return;
  const endpoint = modelInventoryURL(
    connection.settings?.baseURL ?? connection.endpoint ??
      gatewayPresets.get(name)?.baseURL,
  );
  if (
    !endpoint ||
    !["127.0.0.1", "[::1]", "localhost"].includes(endpoint.hostname)
  ) return;
  const base = endpoint.pathname.replace(/\/$/, "");
  endpoint.pathname = (base || "/v1") + "/models";
  return endpoint;
}

interface ModelManagement {
  reload(current: () => boolean): Promise<void>;
  close(socket: object): void;
  handle(request: Record<string, unknown>, socket: WebSocket): Promise<void>;
}

const managers = new WeakMap<LlmProviderRegistry, ModelManagement>();

export function createModelManagement(
  baseDir: string,
  original: TriggerFishConfig,
  registry: LlmProviderRegistry,
  secrets: SecretStore,
): ModelManagement {
  const previous = managers.get(registry);
  if (previous) return previous;
  const path = resolveConfigPath(baseDir);
  const telemetry = modelMonitor(baseDir);
  const probes = new WeakMap<object, AbortController>();
  const accountTasks = new Map<string, AbortController>();
  let pending = Promise.resolve();
  const setup = createModelConnectionSetup(
    path,
    registry,
    secrets,
    (current) => change({ action: "reload" }, current),
    (provider, model, usage, elapsed) => {
      try {
        telemetry.record(
          "PUBLIC",
          provider,
          model,
          "success",
          Math.round(elapsed),
          usage,
        );
      } catch {
        /* Model testing remains available when the ledger is unavailable. */
      }
    },
  );

  function listed() {
    return registry.listModels?.() ?? [];
  }

  function lastCall(provider: LlmProvider) {
    try {
      const last = telemetry.page(
        "PUBLIC",
        provider.name,
        provider.model ?? "",
        Number.MAX_SAFE_INTEGER,
        1,
      )[0];
      return last && {
        outcome: last.outcome,
        at: last.recordedAt,
        elapsedMs: last.elapsed,
        status: last.httpStatus,
      };
    } catch {
      return undefined;
    }
  }

  function status(provider: LlmProvider) {
    const model = provider.model ?? "";
    const usage = telemetry.usage(
      "PUBLIC",
      provider.name,
      model,
      new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10),
      true,
    );
    const raw = readConfigYaml(path);
    const models = raw.ok
      ? raw.value.models as TriggerFishConfig["models"] | undefined
      : undefined;
    const connection = models?.providers?.[provider.name];
    return {
      provider: provider.name,
      model,
      default: registry.getDefault() === provider,
      contextWindow: provider.contextWindow,
      variants: provider.variants,
      accountSignIn: connection?.account === "chatgpt"
        ? "chatgpt"
        : !!connection?.oauth,
      discovery: connection?.account === "copilot" ||
        !!discoveryEndpoint(provider.name, connection),
      lastCall: lastCall(provider),
      usage,
    };
  }

  function stage(config: TriggerFishConfig) {
    if (
      JSON.stringify(config.models.live_route_allowlists) !==
        JSON.stringify(original.models.live_route_allowlists) ||
      JSON.stringify(config.models.subagent_allowlists) !==
        JSON.stringify(original.models.subagent_allowlists) ||
      config.models.vision !== original.models.vision
    ) {
      throw new Error(
        "Reviewed routing and vision settings require a gateway startup to apply.",
      );
    }
    const next = monitorProviderRegistry(createProviderRegistry(), baseDir);
    loadProvidersFromConfig(config.models, next.registry, next.retryPolicy);
    if (!next.registry.getDefault()) {
      throw new Error("A configured default model is required.");
    }
    for (
      const [level, ref] of Object.entries(
        config.models.classification_models ?? {},
      )
    ) {
      if (ref && !next.registry.get(ref.provider)) {
        throw new Error(`A configured provider is required for ${level}.`);
      }
    }
    for (
      const names of Object.values(config.models.live_route_allowlists ?? {})
    ) {
      if (names?.some((name) => !next.registry.get(name))) {
        throw new Error("A reviewed model provider is missing.");
      }
    }
    return next.registry;
  }

  async function change(
    request: Record<string, unknown>,
    current: () => boolean,
  ) {
    const prior = pending;
    const done = Promise.withResolvers<void>();
    pending = done.promise;
    await prior;
    try {
      if (!current() || !registry.replaceConfiguration) {
        throw new Error("Model change unavailable.");
      }
      const before = Deno.readTextFileSync(path);
      if (request.action === "reload") {
        const loaded = await loadConfigWithSecrets(path, secrets);
        if (!loaded.ok) {
          throw new Error("Model configuration could not be loaded.");
        }
        const next = stage(loaded.value);
        if (!current() || Deno.readTextFileSync(path) !== before) {
          throw new Error("The configuration changed during reload.");
        }
        registry.replaceConfiguration(next);
        return;
      }

      const raw = readConfigYaml(path);
      const loaded = await loadConfigWithSecrets(path, secrets);
      const name = request.provider;
      if (
        !raw.ok || !loaded.ok || typeof name !== "string" ||
        !Object.hasOwn(loaded.value.models.providers, name) ||
        name === "triggerfish"
      ) {
        throw new Error("The requested connection cannot be changed here.");
      }
      const rawModels = raw.value.models as Record<string, unknown>;
      const providers = {
        ...rawModels.providers as Record<string, Record<string, unknown>>,
      };
      const connections = { ...loaded.value.models.providers };
      let secretName: string | undefined;
      if (request.action === "disconnect") {
        delete providers[name];
        delete connections[name];
      } else if (request.action === "rotate") {
        if (
          connections[name].oauth || connections[name].account === "chatgpt"
        ) throw new Error("Use account sign-in for this connection.");
        if (
          typeof request.apiKey !== "string" ||
          request.apiKey.trim() !== request.apiKey ||
          !request.apiKey || request.apiKey.length > 4096
        ) throw new Error("Enter a valid API key.");
        secretName = `provider:${name}:apiKey:${crypto.randomUUID()}`;
        providers[name] = {
          ...providers[name],
          apiKey: `secret:${secretName}`,
        };
        connections[name] = { ...connections[name], apiKey: request.apiKey };
      } else if (
        request.action === "add_model" && validModelId(request.model)
      ) {
        const model = request.model;
        const current = connections[name];
        if (
          Object.hasOwn(current.models ?? {}, model) || current.model === model
        ) return;
        providers[name] = {
          ...providers[name],
          models: {
            ...providers[name]?.models as Record<string, unknown>,
            [model]: {},
          },
        };
        connections[name] = {
          ...current,
          models: { ...current.models, [model]: {} },
        };
      } else throw new Error("Unknown model operation.");

      const next = stage({
        ...loaded.value,
        models: { ...loaded.value.models, providers: connections },
      });
      if (secretName) {
        const updated = next.get(name);
        if (!updated) {
          throw new Error("The provider has no default model to verify.");
        }
        if (
          (await ping(updated, AbortSignal.timeout(15_000))).finishReason ===
            "error"
        ) {
          throw new Error("The new credential did not pass verification.");
        }
        if (!current() || Deno.readTextFileSync(path) !== before) {
          throw new Error("The connection request expired.");
        }
        const saved = await secrets.setSecret(
          secretName,
          request.apiKey as string,
        );
        if (!saved.ok) throw new Error("Could not save the key.");
      }
      const updatedConfig = {
        ...raw.value,
        models: { ...rawModels, providers },
      };
      const saved = await writeConfigYaml(
        path,
        updatedConfig,
        () => current() && Deno.readTextFileSync(path) === before,
      );
      if (!saved.ok) {
        if (secretName) await secrets.deleteSecret(secretName);
        throw new Error("Could not save the model configuration.");
      }
      registry.replaceConfiguration(next);
      if (request.action === "disconnect") accountTasks.get(name)?.abort();
      const priorKey =
        (rawModels.providers as Record<string, ProviderConnectionConfig>)[name]
          ?.apiKey;
      const ownedPrefix = `secret:provider:${name}:apiKey`;
      if (
        typeof priorKey === "string" &&
        (priorKey === ownedPrefix || priorKey.startsWith(ownedPrefix + ":")) &&
        !JSON.stringify(updatedConfig).includes(JSON.stringify(priorKey))
      ) {
        await secrets.deleteSecret(priorKey.slice(7));
      }
      const oauth = loaded.value.models.providers[name].oauth;
      if (request.action === "disconnect" && oauth) {
        await forgetProviderOAuth(name, oauth, secrets);
      }
      if (
        request.action === "disconnect" &&
        loaded.value.models.providers[name].account === "chatgpt"
      ) {
        await signOutChatGpt(name, secrets);
      }
    } finally {
      done.resolve();
    }
  }

  function ping(provider: LlmProvider, signal: AbortSignal) {
    return provider.complete(
      [{ role: "user", content: "Reply with OK." }],
      [],
      {
        signal,
        modelUsageClassification: "PUBLIC",
        maxTokens: 16,
        probe: true,
      },
    );
  }

  const management: ModelManagement = {
    reload: (current) => change({ action: "reload" }, current),
    close(socket: object) {
      probes.get(socket)?.abort();
      setup.close(socket);
    },
    async handle(request: Record<string, unknown>, socket: WebSocket) {
      const current = captureOwnerSocket();
      if (!authenticatedChatEndpoint() || !current()) return;
      const send = (result: Record<string, unknown>) => {
        if (current() && socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              topic: "models",
              requestId: request.requestId,
              ...result,
            }),
          );
        }
      };
      let failure = "Model management failed.";
      try {
        if (await setup.handle(request, socket, current, send)) return;
        if (request.action === "availability") {
          const provider = listed().find((value) =>
            value.name === request.provider &&
            ((chatModelName(value) ?? "") === request.model ||
              (value.model ?? "") === request.model)
          );
          const raw = readConfigYaml(path);
          const config = raw.ok
            ? raw.value.models as TriggerFishConfig["models"] | undefined
            : undefined;
          const connection = provider
            ? config?.providers?.[provider.name]
            : undefined;
          const availability = provider
            ? await checkChatModelAvailability(
              provider,
              connection,
              lastCall(provider),
            )
            : "unknown";
          send({
            type: "availability",
            provider: request.provider,
            model: request.model,
            availability,
          });
          return;
        }
        if (request.action === "cancel") {
          probes.get(socket)?.abort();
          return;
        }
        if (
          ["sign_in", "sign_out", "discover", "account_status"].includes(
            String(request.action),
          )
        ) {
          const config = await loadConfigWithSecrets(path, secrets);
          if (
            !config.ok || typeof request.provider !== "string" ||
            !Object.hasOwn(config.value.models.providers, request.provider) ||
            probes.has(socket) || accountTasks.has(request.provider)
          ) {
            throw new Error("Connection unavailable.");
          }
          const name = request.provider;
          const connection = config.value.models.providers[name];
          const task = new AbortController();
          const chatGpt = connection.account === "chatgpt";
          probes.set(socket, task);
          accountTasks.set(name, task);
          try {
            if (request.action === "account_status") {
              if (chatGpt) {
                send({
                  type: "account_status",
                  ...await chatGptAccountStatus(name, secrets),
                });
              }
            } else if (request.action === "sign_in" && chatGpt) {
              const account = await signInChatGpt(
                name,
                (url) => send({ type: "sign_in_link", url }),
                secrets,
                task.signal,
              );
              send({ type: "sign_in_result", email: account.email });
            } else if (request.action === "sign_in") {
              if (!connection.oauth) {
                throw new Error("Configure a device application first.");
              }
              const grant = await beginDeviceGrant(
                connection.oauth,
                task.signal,
              );
              send({
                type: "device_code",
                verificationUrl: grant.verificationUrl,
                userCode: grant.userCode,
                expiresAt: grant.expiresAt,
              });
              await finishDeviceGrant(
                name,
                connection.oauth,
                grant,
                secrets,
                task.signal,
              );
              send({ type: "sign_in_result" });
            } else if (request.action === "sign_out" && chatGpt) {
              send({
                type: "sign_out_result",
                revoked: await signOutChatGpt(name, secrets),
              });
            } else if (request.action === "sign_out") {
              if (!connection.oauth) {
                throw new Error("Configure a device application first.");
              }
              await forgetProviderOAuth(name, connection.oauth, secrets);
              send({ type: "sign_out_result" });
            } else {
              if (connection.account === "copilot") {
                const models = await discoverCopilotModels(
                  name,
                  connection,
                  AbortSignal.any([task.signal, AbortSignal.timeout(30_000)]),
                  secrets,
                );
                send({
                  type: "discover_result",
                  models: models.filter(({ id, label }) =>
                    validModelId(id) && validModelId(label)
                  ).slice(0, 200),
                });
                return;
              }
              const url = discoveryEndpoint(name, connection);
              if (!url) {
                throw new Error("Configure a model inventory URL first.");
              }
              if (
                connection.oauth &&
                !hasOAuthAudience(url.href, connection.oauth.audience)
              ) {
                throw new Error(
                  "The discovery URL does not match the OAuth audience.",
                );
              }
              const key = chatGpt
                ? await chatGptAccess(name, secrets)
                : connection.oauth
                ? await providerOAuthAccess(name, connection.oauth, secrets)
                : connection.apiKey ??
                  connection.env?.map((variable) => Deno.env.get(variable))
                    .find(Boolean);
              const response = await fetch(url, {
                headers: key ? { authorization: `Bearer ${key}` } : undefined,
                redirect: "error",
                signal: AbortSignal.any([
                  task.signal,
                  AbortSignal.timeout(15_000),
                ]),
              });
              if (!response.ok) throw new Error("Model discovery failed.");
              const payload = await response.json();
              const entries = payload.data ?? payload.models;
              if (!Array.isArray(entries)) {
                throw new Error("Invalid model inventory.");
              }
              const models = entries.slice(0, 200).flatMap((entry) => {
                const id = chatGpt && entry?.visibility === "list"
                  ? entry.slug
                  : chatGpt
                  ? undefined
                  : entry?.id;
                return validModelId(id)
                  ? [{
                    id,
                    label: chatGpt && validModelId(entry.display_name)
                      ? entry.display_name
                      : id,
                  }]
                  : [];
              });
              send({ type: "discover_result", models });
            }
          } finally {
            probes.delete(socket);
            accountTasks.delete(name);
          }
          return;
        }
        if (request.action === "probe") {
          if (probes.has(socket)) {
            throw new Error("This client already has an active model probe.");
          }
          const provider = listed().find((value) =>
            value.name === request.provider &&
            (value.model ?? "") === request.model
          );
          if (!provider) throw new Error("The requested model is unavailable.");
          const probe = new AbortController();
          probes.set(socket, probe);
          failure = "The model did not answer the probe.";
          try {
            const result = await ping(
              provider,
              AbortSignal.any([probe.signal, AbortSignal.timeout(15_000)]),
            );
            if (result.finishReason === "error") throw new Error(failure);
            send({ type: "probe_result", model: status(provider) });
          } catch {
            if (probe.signal.aborted) send({ type: "probe_cancelled" });
            else send({ type: "error", message: failure });
          } finally {
            probes.delete(socket);
          }
          return;
        }
        if (request.action !== "list") {
          failure =
            "The model configuration was not updated. Check the key and the configured routing.";
          await change(request, current);
        }
        const agents = openAgentProfiles(baseDir).list().filter((agent) =>
          agent.definition
        )
          .map(({ id, definition }) => ({ id, name: definition?.name ?? id }));
        send({ type: "list_result", models: listed().map(status), agents });
      } catch {
        send({ type: "error", message: failure });
      }
    },
  };
  managers.set(registry, management);
  return management;
}
