/**
 * Manages setup of language model provider connections.
 *
 * @module
 */

import { gatewayPresets } from "../../../agent/providers/gateway_presets.ts";
import { gatewayPackage } from "../../../agent/providers/gateway_packages.ts";
import {
  catalogConnection,
  catalogIdentity,
  catalogDeploymentFields,
  loadGatewayCatalog,
} from "../../../agent/providers/gateway_catalog.ts";
import {
  gatewayInventoryPreset,
  gatewayInventoryURL,
  listGatewayModels,
} from "../../../agent/providers/gateway_inventory.ts";
import {
  authorizeOpenRouter,
  listOpenRouterSetupModels,
  openRouterKeyIsValid,
} from "../../../agent/providers/openrouter_setup.ts";
import { isModelProfileName } from "../../../core/model_profile_selection.ts";
import {
  type ProviderConnectionConfig,
  validModelId,
} from "../../../core/model_connection_config.ts";
import { loadConfigWithSecrets } from "../../../core/config.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import type { LlmProviderRegistry, LlmUsage } from "../../../core/types/llm.ts";
import {
  pollDeviceCodeLoop,
  PRODUCTION_GATEWAY_URL,
  requestDeviceCode,
  sendMagicLink,
  startCallbackServer,
  triggerfishCheckoutUrl,
} from "../../../dive/cloud.ts";
import { chatModelRef } from "../../chat_models.ts";
import { connectChatProvider } from "../../chat_connections.ts";
import {
  discoverGenerationModels,
  generationPresets,
  generationSetupStatus,
  isGenerationPurpose,
  saveGenerationConnection,
} from "./generation_connection_setup.ts";

const additionalProviders = [
  { id: "triggerfish", label: "Triggerfish Gateway" },
  { id: "openai", label: "OpenAI API" },
  { id: "anthropic", label: "Anthropic API" },
  { id: "google", label: "Google Gemini" },
];
const methods = new Set([
  "setup_catalog",
  "setup_openrouter",
  "setup_discover_models",
  "setup_triggerfish_account",
  "setup_save",
  "setup_cancel",
]);
type Send = (message: Record<string, unknown>) => void;
const CLOUD_ACCOUNT_SETUP_TIMEOUT_MS = 10 * 60_000;

async function authorizeTriggerfishAccount(
  method: unknown,
  emailInput: unknown,
  send: Send,
  signal: AbortSignal,
): Promise<string> {
  const email = typeof emailInput === "string" ? emailInput.trim() : "";
  if (
    method !== "signup" && method !== "device" &&
    (method !== "magic_link" || email.length > 254 ||
      !/^[^\s@]+@[^\s@]+$/.test(email))
  ) throw new Error("Invalid Triggerfish account setup request.");

  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(method === "signup" ? 60 * 60_000 : CLOUD_ACCOUNT_SETUP_TIMEOUT_MS),
  ]);
  deadline.throwIfAborted();
  const gatewayUrl = Deno.env.get("TRIGGERFISH_GATEWAY_URL") ??
    PRODUCTION_GATEWAY_URL;
  if (method === "device") {
    const fetcher: typeof fetch = (input, init) => fetch(input, {
      ...init,
      redirect: "error",
      signal: init?.signal ? AbortSignal.any([deadline, init.signal]) : deadline,
    });
    const grant = await requestDeviceCode(gatewayUrl, fetcher);
    deadline.throwIfAborted();
    if (!grant.ok) throw new Error("Device sign-in is unavailable.");
    const { code, expires_in, verification_url } = grant.value;
    const url = typeof verification_url === "string" && verification_url.length <= 2048
      ? URL.parse(verification_url)
      : null;
    if (!url || url.username || url.password || url.protocol !== "https:" ||
        !validModelId(code) || !Number.isSafeInteger(expires_in) || expires_in <= 0) {
      throw new Error("Invalid device sign-in response.");
    }
    send({ type: "setup_device_code", url: url.href, code });
    const result = await pollDeviceCodeLoop(gatewayUrl, code, expires_in, fetcher, undefined, deadline);
    deadline.throwIfAborted();
    if (!result.ok) throw new Error("Device sign-in expired.");
    return result.value;
  }
  const flowId = crypto.randomUUID();
  const callback = startCallbackServer(deadline, flowId);
  try {
    if (method === "signup") {
      send({
        type: "setup_login",
        url: triggerfishCheckoutUrl(gatewayUrl, flowId, callback.port),
      });
    } else {
      const result = await sendMagicLink(
        gatewayUrl,
        email,
        flowId,
        callback.port,
        fetch,
        deadline,
      );
      deadline.throwIfAborted();
      if (!result.ok || !result.value.sent) {
        throw new Error("Could not send the Triggerfish sign-in link.");
      }
      send({ type: "setup_magic_link_sent" });
    }
    const key = await callback.keyPromise;
    deadline.throwIfAborted();
    return key;
  } finally {
    await callback.close();
  }
}

/** The model inventory URL a saved connection uses. */
function savedInventoryURL(
  saved: ProviderConnectionConfig,
  source: NonNullable<ReturnType<typeof gatewayInventoryPreset>>,
  presetBaseURL: string | undefined,
): URL | undefined {
  const savedBaseURL = (saved.model
    ? saved.models?.[saved.model]?.settings?.baseURL
    : undefined) ?? saved.settings?.baseURL ?? saved.endpoint;
  return gatewayInventoryURL(
    source,
    savedBaseURL === presetBaseURL ? undefined : savedBaseURL,
  );
}

/** The key a saved connection uses for its own inventory. */
function savedConnectionKey(
  name: string,
  saved: ProviderConnectionConfig,
): string | undefined {
  const legacyCatalog = catalogIdentity(saved, name, saved.model ?? "");
  return saved.apiKey ?? (!legacyCatalog
    ? saved.env?.map((variable) => Deno.env.get(variable)).find(Boolean)
    : undefined);
}

/**
 * The saved key of a connection of this provider type whose model inventory
 * is at this URL. Each saved entry keeps its own key bound to its own URL.
 */
function savedInventoryKey(
  providers: Readonly<Record<string, ProviderConnectionConfig>>,
  type: string,
  url: URL,
): string | undefined {
  const source = gatewayInventoryPreset(type);
  if (!source) return undefined;
  const presetBaseURL = gatewayPresets.get(type)?.baseURL;
  for (const [name, saved] of Object.entries(providers)) {
    if (name !== type && saved.catalogProvider !== type) continue;
    if (savedInventoryURL(saved, source, presetBaseURL)?.href !== url.href) {
      continue;
    }
    const key = savedConnectionKey(name, saved);
    if (key) return key;
  }
  return undefined;
}

export function createModelConnectionSetup(
  path: string,
  registry: LlmProviderRegistry,
  secrets: SecretStore,
  reload: (current: () => boolean) => Promise<void>,
  record: (
    provider: string,
    model: string,
    usage: LlmUsage,
    elapsed: number,
  ) => void,
) {
  const tasks = new WeakMap<object, AbortController>();
  const drafts = new WeakMap<object, { key: string; expires: number }>();

  function close(socket: object) {
    const task = tasks.get(socket);
    tasks.delete(socket);
    task?.abort();
    drafts.delete(socket);
  }

  async function handle(
    request: Record<string, unknown>,
    socket: object,
    current: () => boolean,
    send: Send,
  ) {
    const action = request.action;
    if (typeof action !== "string" || !methods.has(action)) return false;
    if (action === "setup_cancel") {
      close(socket);
      return true;
    }
    if (tasks.has(socket)) {
      send({
        type: "setup_error",
        message: "Finish or cancel the current setup step.",
      });
      return true;
    }
    const task = new AbortController();
    tasks.set(socket, task);
    const allowed = () => current() && !task.signal.aborted;
    let error =
      "The connection could not be verified. Check the provider, model, and credential.";
    try {
      if (action === "setup_catalog") {
        const [license, catalog] = await Promise.all([
          secrets.getSecret("cloud:licenseKey"),
          loadGatewayCatalog().catch(() => undefined),
        ]);
        if (!allowed()) return true;
        const presets = new Map([...gatewayPresets].map(([id, preset]) => [
          id,
          {
            id,
            label: preset.label,
            endpoint: preset.baseURL,
            discoverModels: !!gatewayInventoryPreset(id),
            account: preset.account,
          },
        ]));
        for (const provider of additionalProviders) {
          presets.set(provider.id, {
            ...provider,
            endpoint: undefined,
            account: undefined,
            discoverModels: !!gatewayInventoryPreset(provider.id),
          });
        }
        send({
          type: "setup_catalog",
          catalogAvailable: !!catalog,
          presets: [
            ...[...presets.values()].filter(({ id }) =>
              gatewayPresets.get(id)?.local || !catalog?.has(id)
            ),
            ...[...(catalog?.values() ?? [])].filter(({ id }) =>
              !gatewayPresets.get(id)?.local
            ).map(({ id, label }) => ({
              id,
              label,
              catalog: id !== "openrouter",
              discoverModels: true,
              fields: catalogDeploymentFields(id),
            })),
          ],
          configured: (registry.listModels?.() ?? []).map((model) => ({
            provider: model.name,
            model: model.model ?? "",
            reference: chatModelRef(model),
          })),
          savedLicense: license.ok && !!license.value,
          generation: generationSetupStatus(path),
          generationPresets,
        });
        return true;
      }
      if (action === "setup_openrouter") {
        error =
          "OpenRouter could not verify the credential or load your models.";
        const input = request.apiKey;
        const key = request.browser === true
          ? await authorizeOpenRouter(
            (url) => send({ type: "setup_login", url }),
            task.signal,
          )
          : typeof input === "string" && input.trim().length <= 4096 &&
              !/\s/.test(input.trim())
          ? input.trim()
          : "";
        if (!key || !await openRouterKeyIsValid(key, task.signal)) {
          throw new Error("Invalid credential.");
        }
        const models = await listOpenRouterSetupModels(key, task.signal);
        if (!allowed()) return true;
        drafts.set(socket, { key, expires: Date.now() + 5 * 60_000 });
        send({ type: "setup_models", models });
        return true;
      }
      if (action === "setup_discover_models") {
        error =
          "Could not list models. Check the API base URL and key, or enter a model ID.";
        if (isGenerationPurpose(request.purpose)) {
          const models = await discoverGenerationModels(
            path, request.purpose, request, secrets, allowed, task.signal,
          );
          if (allowed()) send({ type: "setup_models", models });
          return true;
        }
        const name = request.provider;
        if (typeof name !== "string") {
          throw new Error("Model discovery is unavailable for this provider.");
        }
        if (request.catalog === true) {
          const provider = (await loadGatewayCatalog()).get(name);
          if (!provider) throw new Error("Catalog provider unavailable.");
          const models = [...provider.models.values()]
            .map(({ id, label }) => ({ id, label }))
            .sort((a, b) => a.label.localeCompare(b.label));
          if (allowed()) send({ type: "setup_models", models });
          return true;
        }
        const source = gatewayInventoryPreset(name);
        if (!source) throw new Error("Model discovery is unavailable.");
        const preset = gatewayPresets.get(name);
        const baseURL = typeof request.baseURL === "string"
          ? request.baseURL.trim()
          : "";
        const url = gatewayInventoryURL(
          source,
          baseURL && baseURL !== preset?.baseURL ? baseURL : undefined,
        );
        if (!url) throw new Error("Invalid model endpoint.");

        let key = typeof request.apiKey === "string"
          ? request.apiKey.trim() || undefined
          : undefined;
        if (key && (key.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(key))) {
          throw new Error("Invalid credential.");
        }
        if (!key) {
          const config = await loadConfigWithSecrets(path, secrets);
          key = config.ok
            ? savedInventoryKey(config.value.models.providers, name, url)
            : undefined;
          if (!key && gatewayInventoryURL(source)?.href === url.href) {
            key = source.env?.map((variable) => Deno.env.get(variable))
              .find(Boolean);
          }
        }
        if (!allowed()) return true;
        const models = await listGatewayModels(
          url,
          key,
          task.signal,
          source.format,
        );
        models.sort((a, b) => a.label.localeCompare(b.label));
        if (allowed()) send({ type: "setup_models", models });
        return true;
      }
      if (action === "setup_save" && isGenerationPurpose(request.purpose)) {
        error = "Could not save the generation connection.";
        const saved = await saveGenerationConnection(path, request, secrets, allowed);
        if (allowed()) {
          send(saved.ok
            ? { type: "setup_generation_saved", ...saved.value }
            : { type: "setup_error", message: saved.error });
        }
        return true;
      }
      const cloudAccount = action === "setup_triggerfish_account";
      const name = cloudAccount ? "triggerfish" : request.provider;
      if (
        !isModelProfileName(name) ||
        (name !== "triggerfish" && !validModelId(request.model)) ||
        (request.catalog !== true && !gatewayPresets.has(name) &&
          !gatewayPackage(name) && typeof request.baseURL !== "string" &&
          !additionalProviders.some((item) => item.id === name))
      ) throw new Error("Invalid provider.");
      const selected = drafts.get(socket);
      let key = name === "openrouter"
        ? selected && selected.expires >= Date.now() ? selected.key : undefined
        : typeof request.apiKey === "string"
        ? request.apiKey.trim() || undefined
        : undefined;
      if (name === "openrouter" && !key) {
        error = "Verify your OpenRouter credential again to continue.";
        throw new Error("Credential expired.");
      }
      if (cloudAccount) {
        error = request.method === "signup"
          ? "Checkout did not connect to this gateway. If you completed payment, use a sign-in link or device code to connect your existing account."
          : "Sign-in did not connect to this gateway. Request a new sign-in link on the gateway computer or use a device code.";
        key = await authorizeTriggerfishAccount(
          request.method,
          request.email,
          (message) => {
            if (allowed()) send(message);
          },
          task.signal,
        );
        if (!allowed()) return true;
        error =
          "The Triggerfish Cloud connection could not be verified or saved.";
      }
      const baseURL = name !== "openrouter" && name !== "triggerfish" &&
          typeof request.baseURL === "string"
        ? request.baseURL.trim() || undefined
        : undefined;
      let catalog;
      if (request.catalog === true && validModelId(request.model)) {
        const provider = (await loadGatewayCatalog()).get(name);
        const model = provider?.models.get(request.model);
        if (!provider || !model) throw new Error("Catalog model unavailable.");
        const supplied = request.settings as
          | Record<string, unknown>
          | undefined;
        const settings = Object.fromEntries(
          catalogDeploymentFields(name).flatMap(({ key }) => {
            const value = supplied?.[key];
            return validModelId(value) ? [[key, value]] : [];
          }),
        );
        if (settings.instanceUrl) {
          const url = URL.parse(String(settings.instanceUrl));
          if (
            url?.protocol !== "https:" || url.username || url.password ||
            url.search || url.hash
          ) {
            error = "Enter an HTTPS GitLab instance URL.";
            throw new Error(error);
          }
        }
        try {
          catalog = catalogConnection(provider, model, baseURL, settings);
        } catch {
          error = "Enter the API base URL for this deployment.";
          throw new Error(error);
        }
      }
      let entry = name;
      await connectChatProvider(
        path,
        registry,
        secrets,
        {
          name,
          guided: true,
          model: name === "triggerfish" ? undefined : request.model as string,
          baseURL,
          catalog,
          onConnected: (saved) => entry = saved,
          onVerified: (usage, elapsed) =>
            record(entry, request.model as string, usage, elapsed),
        },
        key,
        allowed,
        task.signal,
      );
      if (!allowed()) return true;
      await reload(allowed);
      if (!allowed()) return true;
      drafts.delete(socket);
      send({
        type: "setup_connected",
        reference: entry === "triggerfish"
          ? entry
          : entry + "/" + request.model,
        needsSignIn: gatewayPresets.get(name)?.account === "chatgpt",
      });
    } catch {
      if (allowed()) send({ type: "setup_error", message: error });
    } finally {
      if (tasks.get(socket) === task) tasks.delete(socket);
    }
    return true;
  }

  return { handle, close };
}
