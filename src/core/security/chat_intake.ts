import { isAbsolute, join } from "@std/path";
import { authenticatedChatEndpoint } from "../owner_socket.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../types/classification.ts";
import type { MessageContent } from "../image/content.ts";
import type { TriggerFishConfig } from "../config_types.ts";
import { sourceSettings } from "./intake_settings.ts";
import { createPathClassifier, expandTilde } from "./path_classification.ts";
import { createLogger } from "../logger/mod.ts";

let deployment: { config: TriggerFishConfig; base: string } | undefined;
export function configureChatIntake(config: TriggerFishConfig, base: string) {
  deployment = { config, base };
}
export function deployedInputLevel(content: MessageContent) {
  return deployment
    ? classifyChatInput(content, deployment.config, deployment.base).floor
    : "PUBLIC";
}
type Choice = "ok" | "cancel" | "ignore";
type Answer = { choice: Choice; remember: boolean };
const saved = new Map<string, Map<string, Choice>>();
const clipboardDrafts = new Map<string, WeakMap<object, string>>();
export function clearIntakeChoices(id: string) {
  saved.delete(id);
  clipboardDrafts.delete(id);
}
export async function approveClipboard(
  id: string,
  current: ClassificationLevel,
  ceiling: ClassificationLevel,
  blocked: (level: ClassificationLevel) => boolean,
  signal?: AbortSignal,
  chatId?: string,
) {
  const probe = [{
    type: "text" as const,
    origin: "clipboard" as const,
    text: "",
  }];
  const level = await approveChatIntake(
    probe,
    id,
    current,
    ceiling,
    blocked,
    signal,
    chatId,
  );
  if (deployedInputLevel(probe) === "INTERNAL" && level === "PUBLIC") {
    const endpoint = authenticatedChatEndpoint();
    if (!endpoint) throw Error("Clipboard approval expired.");
    const drafts = clipboardDrafts.get(id) ?? new WeakMap<object, string>();
    const ticket = drafts.get(endpoint) ?? crypto.randomUUID();
    drafts.set(endpoint, ticket);
    clipboardDrafts.set(id, drafts);
    return { level, ticket };
  }
  return { level };
}
const pending = new Map<
  string,
  { client: object; finish: (answer: Answer) => void }
>();
export function replyToIntake(
  nonce: unknown,
  choice: unknown,
  remember: unknown,
) {
  if (
    typeof nonce !== "string" ||
    (choice !== "ok" && choice !== "cancel" && choice !== "ignore")
  ) return;
  const item = pending.get(nonce);
  if (item && item.client === authenticatedChatEndpoint()) {
    item.finish({ choice, remember: remember === true });
  }
}

/** Resolve the source on the gateway. Clients can identify an input but cannot assign a level. */
export function classifyChatInput(
  content: MessageContent,
  config: TriggerFishConfig,
  base: string,
) {
  const settings = sourceSettings(config);
  const root = join(base, "workspaces", "main-session");
  const classifier = createPathClassifier({
    paths: new Map(Object.entries(settings.directories)),
    defaultClassification: config.filesystem?.default as ClassificationLevel ??
      "CONFIDENTIAL",
  }, {
    basePath: root,
    publicPath: join(root, "public"),
    internalPath: join(root, "internal"),
    confidentialPath: join(root, "confidential"),
    restrictedPath: join(root, "restricted"),
  });
  let floor: ClassificationLevel = "PUBLIC", label = "";
  for (const block of typeof content === "string" ? [] : content) {
    if (block.type === "text" && block.origin !== "clipboard") continue;
    let level = settings.uploads, source = "Uploaded file";
    if (block.origin === "clipboard") {
      level = settings.clipboard;
      source = "Clipboard";
    } else if (
      block.type !== "text" && block.origin && isAbsolute(block.origin)
    ) {
      const path = block.origin;
      const real = Deno.realPathSync(path);
      level = maxClassification(
        classifier.classifyRealPath(path).classification,
        classifier.classifyRealPath(real).classification,
      );
      if (
        [path, real].some((p) => p.startsWith(expandTilde("~/Downloads") + "/"))
      ) level = maxClassification(level, "INTERNAL");
      source = block.name ?? "Selected file";
    }
    if (!canFlowTo(level, floor)) {
      floor = level;
      label = source;
    }
  }
  return { floor, label };
}

export async function approveChatIntake(
  content: MessageContent,
  id: string,
  current: ClassificationLevel,
  ceiling: ClassificationLevel,
  blocked: (lev: ClassificationLevel) => boolean,
  signal?: AbortSignal,
  chatId?: string,
): Promise<ClassificationLevel> {
  if (!deployment || typeof content === "string") return current;
  const client = authenticatedChatEndpoint();
  const tickets = clipboardDrafts.get(id);
  const ticket = client && tickets?.get(client);
  const accepted =
    ticket && sourceSettings(deployment.config).clipboard === "INTERNAL"
      ? content.filter((block) =>
        block.origin !== "clipboard" || block.clipboardTicket !== ticket
      )
      : content;
  if (client && accepted.length !== content.length) tickets?.delete(client);
  const { floor, label } = classifyChatInput(
    accepted,
    deployment.config,
    deployment.base,
  );
  if (canFlowTo(floor, current)) return current;
  if (!canFlowTo(floor, ceiling)) {
    throw new Error("The session’s classification policy blocks this input.");
  }
  const endpoint = authenticatedChatEndpoint();
  if (!(endpoint instanceof WebSocket)) {
    throw new Error(
      "Classified input requires an authenticated owner decision.",
    );
  }
  const socket: WebSocket = endpoint;
  const choices = saved.get(id) ?? new Map<string, Choice>();
  saved.set(id, choices);
  const key = JSON.stringify([
    id,
    current,
    floor,
    label === "Clipboard" ? "clipboard" : "file",
  ]);
  let choice = choices.get(key);
  if (!choice) {
    const nonce = crypto.randomUUID();
    const answer = await new Promise<Answer>((resolve, reject) => {
      const close = () => finish({ choice: "cancel", remember: false });
      function finish(answer: Answer) {
        pending.delete(nonce);
        socket.removeEventListener("close", close);
        signal?.removeEventListener("abort", close);
        resolve(answer);
      }
      pending.set(nonce, { client: endpoint, finish });
      endpoint.addEventListener("close", close, { once: true });
      signal?.addEventListener("abort", close, { once: true });
      if (signal?.aborted || endpoint.readyState !== WebSocket.OPEN) {
        return close();
      }
      try {
        endpoint.send(
          JSON.stringify({
            type: "input_classification",
            nonce,
            chatId,
            source: label,
            current,
            level: floor,
          }),
        );
      } catch (e) {
        close();
        reject(e);
      }
    });
    if (endpoint.readyState === WebSocket.OPEN) {
      endpoint.send(
        JSON.stringify({ type: "input_classification_closed", nonce }),
      );
    }
    choice = answer.choice;
    if (answer.remember && (choice !== "ignore" || floor === "INTERNAL")) {
      choices.set(key, choice);
    }
  }
  if (choice === "cancel" || signal?.aborted) {
    throw new Error("Input cancelled.");
  }
  if (choice === "ignore" && floor !== "INTERNAL") {
    throw new Error("This classification requires escalation.");
  }
  if (choice !== "ignore" && blocked(floor)) {
    throw new Error("Session bumpers block this escalation.");
  }
  createLogger("security").info("Owner classified chat input", {
    sessionId: id,
    from: current,
    to: floor,
    choice,
  });
  return choice === "ignore" ? current : floor;
}
