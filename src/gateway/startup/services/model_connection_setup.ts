import { gatewayPresets } from "../../../agent/providers/gateway_presets.ts";
import { gatewayPackage } from "../../../agent/providers/gateway_packages.ts";
import {
  authorizeOpenRouter,
  listOpenRouterSetupModels,
  openRouterKeyIsValid,
} from "../../../agent/providers/openrouter_setup.ts";
import { isModelProfileName } from "../../../core/model_profile_selection.ts";
import { validModelId } from "../../../core/model_connection_config.ts";
import type { SecretStore } from "../../../core/secrets/keychain/keychain.ts";
import type { LlmProviderRegistry, LlmUsage } from "../../../core/types/llm.ts";
import {
  PRODUCTION_GATEWAY_URL,
  sendMagicLink,
  startCallbackServer,
  triggerfishCheckoutUrl,
} from "../../../dive/cloud.ts";
import { chatModelRef } from "../../chat_models.ts";
import { connectChatProvider } from "../../chat_connections.ts";

const highlighted = [
  { id: "triggerfish", label: "Triggerfish Gateway" },
  { id: "openrouter", label: "OpenRouter" },
  { id: "openai", label: "OpenAI API" },
  { id: "anthropic", label: "Anthropic API" },
  { id: "google", label: "Google Gemini" },
];
const local = new Set(["lmstudio", "ollama", "llama.cpp", "vllm", "qvac"]);
const methods = new Set([
  "setup_catalog",
  "setup_openrouter",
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
    method !== "signup" &&
    (method !== "magic_link" || email.length > 254 ||
      !/^[^\s@]+@[^\s@]+$/.test(email))
  ) throw new Error("Invalid Triggerfish account setup request.");

  const deadline = AbortSignal.any([
    signal,
    AbortSignal.timeout(CLOUD_ACCOUNT_SETUP_TIMEOUT_MS),
  ]);
  deadline.throwIfAborted();
  const gatewayUrl = Deno.env.get("TRIGGERFISH_GATEWAY_URL") ??
    PRODUCTION_GATEWAY_URL;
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
        const license = await secrets.getSecret("cloud:licenseKey");
        const presets = [...gatewayPresets].flatMap(([id, preset]) =>
          highlighted.some((option) => option.id === id) ? [] : [{
            id,
            label: id === "lmstudio" ? "LM Studio" : id,
            endpoint: preset.baseURL,
            anonymous: local.has(id),
            account: preset.account,
          }]
        );
        send({
          type: "setup_catalog",
          presets: [...highlighted, ...presets],
          configured: (registry.listModels?.() ?? []).map((model) => ({
            provider: model.name,
            model: model.model ?? "",
            reference: chatModelRef(model),
          })),
          savedLicense: license.ok && !!license.value,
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
      const cloudAccount = action === "setup_triggerfish_account";
      const name = cloudAccount ? "triggerfish" : request.provider;
      if (
        !isModelProfileName(name) ||
        (name !== "triggerfish" && !validModelId(request.model)) ||
        (!gatewayPresets.has(name) && !gatewayPackage(name) &&
          typeof request.baseURL !== "string" &&
          !highlighted.some((item) => item.id === name))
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
        error = "Triggerfish sign-in could not be completed. Try again.";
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
      await connectChatProvider(
        path,
        registry,
        secrets,
        {
          name,
          guided: true,
          model: name === "triggerfish" ? undefined : request.model as string,
          baseURL: name !== "openrouter" && name !== "triggerfish" &&
              typeof request.baseURL === "string"
            ? request.baseURL.trim() || undefined
            : undefined,
          onVerified: (usage, elapsed) =>
            record(name, request.model as string, usage, elapsed),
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
        reference: name === "triggerfish" ? name : name + "/" + request.model,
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
