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
  "setup_save",
  "setup_cancel",
]);
type Send = (message: Record<string, unknown>) => void;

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
    tasks.get(socket)?.abort();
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
      const name = request.provider;
      if (
        !isModelProfileName(name) ||
        (name !== "triggerfish" && !validModelId(request.model)) ||
        (!gatewayPresets.has(name) && !gatewayPackage(name) &&
          typeof request.baseURL !== "string" &&
          !highlighted.some((item) => item.id === name))
      ) throw new Error("Invalid provider.");
      const selected = drafts.get(socket);
      const key = name === "openrouter"
        ? selected && selected.expires >= Date.now() ? selected.key : undefined
        : typeof request.apiKey === "string"
        ? request.apiKey.trim() || undefined
        : undefined;
      if (name === "openrouter" && !key) {
        error = "Verify your OpenRouter credential again to continue.";
        throw new Error("Credential expired.");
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
