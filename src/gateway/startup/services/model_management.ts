/** @module gateway/startup/services/model_management */

import {
  beginDeviceGrant,
  finishDeviceGrant,
  forgetProviderOAuth,
  providerOAuthAccess,
} from "../../../agent/providers/gateway_oauth.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { buildModelRegistry } from "./model_registry_build.ts";
import {
  offerPrebuiltRegistry,
  takePrebuiltRegistry,
} from "./config_reload_models.ts";
import { publishConfig } from "./config_bus.ts";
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
import { gatewayPackage } from "../../../agent/providers/gateway_packages.ts";
import {
  gatewayInventoryPreset,
  gatewayInventoryURL,
  listGatewayModels,
} from "../../../agent/providers/gateway_inventory.ts";
import {
  chatGptAccess,
  chatGptAccountStatus,
  chatGptAPI,
  signInChatGpt,
  signOutChatGpt,
} from "../../../agent/providers/chatgpt_account.ts";
import { validModelId } from "../../../core/model_connection_config.ts";
import { openAgentProfiles } from "../../../core/agent_profiles.ts";
import { createModelConnectionSetup } from "./model_connection_setup.ts";
import { checkChatModelAvailability } from "./chat_model_availability.ts";
import { retireCopilotAccounts } from "../retired_copilot.ts";
import { chatModelName } from "../../chat_models.ts";

function discoveryEndpoint(
  name: string,
  connection?: ProviderConnectionConfig,
) {
  if (!connection || connection.account === "copilot" || name === "triggerfish") return;
  if (connection.account === "chatgpt") {
    return { url: new URL(chatGptAPI + "/models"), format: "chatgpt" as const };
  }
  if (connection.modelsURL) {
    const url = modelInventoryURL(connection.modelsURL);
    return url && { url, format: "openai" as const };
  }
  const baseURL = connection.settings?.baseURL ?? connection.endpoint;
  // A model-named entry records its provider type in catalogProvider.
  const type = connection.catalogProvider ?? name;
  const source = gatewayInventoryPreset(type, connection.package) ??
    (baseURL && !gatewayPresets.has(type) &&
        !connection.package && !gatewayPackage(type)
      ? gatewayInventoryPreset("custom")
      : undefined);
  if (!source) return;
  const url = gatewayInventoryURL(
    source,
    baseURL === gatewayPresets.get(type)?.baseURL ? undefined : baseURL,
  );
  if (url) {
    const env = gatewayInventoryURL(source)?.href === url.href
      ? source.env
      : undefined;
    return { url, format: source.format, env };
  }
}

const log = createLogger("model-management");

/** A registry built for a saved models section, not yet live. */
interface StagedModels {
  readonly registry: LlmProviderRegistry;
  readonly models: TriggerFishConfig["models"];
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
      discovery: !!discoveryEndpoint(provider.name, connection),
      lastCall: lastCall(provider),
      usage,
    };
  }

  /** Build and check the registry for a saved configuration's models. */
  function stage(config: TriggerFishConfig): StagedModels {
    const models = config.models;
    return { registry: buildModelRegistry(baseDir, models), models };
  }

  /**
   * Publish the new models to every config subscriber. The models subscriber
   * swaps in the registry built here; without one (no config reload is
   * running) the registry is swapped directly.
   */
  async function commitModels(staged: StagedModels): Promise<void> {
    offerPrebuiltRegistry(registry, staged.models, staged.registry);
    await publishConfig(original, { ...original, models: staged.models }, {
      log,
    });
    if (takePrebuiltRegistry(registry, staged.models)) {
      registry.replaceConfiguration!(staged.registry);
    }
    log.info("Model configuration applied", {
      operation: "modelManagementCommit",
      primary: staged.models.primary.provider,
      connections: Object.keys(staged.models.providers ?? {}).sort(),
    });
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
      if (request.action === "disconnect" && typeof request.provider === "string") {
        const config = readConfigYaml(path);
        const models = config.ok ? config.value.models as TriggerFishConfig["models"] | undefined : undefined;
        if (models?.providers?.[request.provider]?.account === "copilot") {
          await retireCopilotAccounts(path, secrets, current);
        }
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
        await commitModels(next);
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
      if (connections[name].account === "copilot") {
        if (request.action !== "disconnect") throw new Error("Replace this retired connection using model setup.");
      }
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
        const updated = next.registry.get(name);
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
      await commitModels(next);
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
          const base = listed().find((value) =>
            value.name === request.provider &&
            ((chatModelName(value) ?? "") === request.model ||
              (value.model ?? "") === request.model)
          );
          const variant = request.variant;
          const provider = variant === undefined
            ? base
            : typeof variant === "string" && variant.length <= 128
            ? base?.variant === variant ? base : base?.forVariant?.(variant)
            : undefined;
          const raw = readConfigYaml(path);
          const models = raw.ok ? raw.value.models as TriggerFishConfig["models"] | undefined : undefined;
          const connection = provider ? models?.providers?.[provider.name] : undefined;
          const availability = provider
            ? await checkChatModelAvailability(
              provider,
              connection,
              variant === undefined ? lastCall(provider) : undefined,
              secrets,
            )
            : "unknown";
          send({
            type: "availability",
            provider: request.provider,
            model: request.model,
            ...(typeof variant === "string" && { variant }),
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
          if (connection.account === "copilot") throw new Error("Replace this retired connection using model setup.");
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
              const inventory = discoveryEndpoint(name, connection);
              if (!inventory) {
                throw new Error("Configure a model inventory URL first.");
              }
              const { url, format, env } = inventory;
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
                  (connection.env ?? env)?.map((variable) =>
                    Deno.env.get(variable)
                  )
                    .find(Boolean);
              const models = await listGatewayModels(
                url,
                key,
                task.signal,
                format,
              );
              send({ type: "discover_result", models: models.slice(0, 200) });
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
