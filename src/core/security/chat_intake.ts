/** @module core/security/chat_intake */

import { isAbsolute, join, relative, SEPARATOR } from "@std/path";
import { authenticatedChatEndpoint } from "../owner_socket.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../types/classification.ts";
import {
  type ChatFileSource,
  type ContentBlock,
  MAX_CHAT_ATTACHMENTS,
  type MessageContent,
  validAttachmentName,
} from "../image/content.ts";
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
type FileApproval = { ticket: string; sources: Set<string> };
const fileDrafts = new Map<string, WeakMap<object, FileApproval>>();

function fileSourceKey(block: ChatFileSource) {
  return block.clipboardImage
    ? "clipboard-image"
    : JSON.stringify([block.name, block.origin ?? ""]);
}

export function parseDraftFileSources(value: unknown): ChatFileSource[] {
  if (
    !Array.isArray(value) || !value.length ||
    value.length > MAX_CHAT_ATTACHMENTS
  ) {
    throw Error("Invalid attachment selection.");
  }
  return value.map((source) => {
    if (
      !validAttachmentName(source?.name) || (source.origin !== undefined &&
        (typeof source.origin !== "string" || source.origin.length > 4096 ||
          /[\p{Cc}]/u.test(source.origin) || !isAbsolute(source.origin)))
    ) {
      throw Error("Invalid attachment source.");
    }
    return {
      name: source.name,
      origin: source.origin,
      clipboardImage: source.clipboardImage === true && !source.origin
        ? true
        : undefined,
    };
  });
}
export function clearIntakeChoices(id: string) {
  fileDrafts.delete(id);
  saved.delete(id);
  clipboardDrafts.delete(id);
}
export async function approveDraftInput(
  id: string,
  current: ClassificationLevel,
  ceiling: ClassificationLevel,
  blocked: (level: ClassificationLevel) => boolean,
  signal?: AbortSignal,
  chatId?: string,
  files?: readonly ChatFileSource[],
) {
  const probe: ContentBlock[] = files
    ? files.map((source) =>
      source.clipboardImage
        ? { type: "text", origin: "clipboard", text: "" }
        : { name: source.name, origin: source.origin, type: "file", data: "" }
    )
    : [{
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
    if (files) {
      const drafts = fileDrafts.get(id) ?? new WeakMap<object, FileApproval>();
      const approval = drafts.get(endpoint) ??
        { ticket: crypto.randomUUID(), sources: new Set<string>() };
      for (const file of files) approval.sources.add(fileSourceKey(file));
      drafts.set(endpoint, approval);
      fileDrafts.set(id, drafts);
      return { level, ticket: approval.ticket };
    }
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
  // A desktop picker can return the physical home path while its rule uses $HOME.
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  const physicalHome = expandTilde("~");
  const homePath = (path: string) =>
    home && (path === home || path.startsWith(home + SEPARATOR))
      ? join(physicalHome, path.slice(home.length))
      : expandTilde(path);
  const directories = new Map<string, ClassificationLevel>();
  for (const [pattern, level] of Object.entries(settings.directories)) {
    const normalized = homePath(pattern);
    directories.set(
      normalized,
      maxClassification(directories.get(normalized) ?? "PUBLIC", level),
    );
  }
  const root = homePath(join(base, "workspaces", "main-session"));
  const classifier = createPathClassifier({
    paths: directories,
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
    let level = settings.uploads,
      source = block.type !== "text" && block.name || "Uploaded file";
    if (block.origin === "clipboard" && block.type !== "file") {
      level = settings.clipboard;
      source = "Clipboard";
    } else if (
      block.type !== "text" && block.origin && isAbsolute(block.origin)
    ) {
      const path = block.origin;
      const paths = [homePath(path)];
      try {
        paths.push(Deno.realPathSync(path));
      } catch {
        // Remote and removed selections still contain uploaded bytes.
      }
      for (const location of paths) {
        // A client-supplied path can raise the upload floor, never lower it.
        level = maxClassification(level, classifier.classifyRealPath(location).classification);
        const within = relative(expandTilde("~/Downloads"), location);
        if (within && within !== ".." && !within.startsWith(".." + SEPARATOR) && !isAbsolute(within)) {
          level = maxClassification(level, "INTERNAL");
        }
      }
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
  const clipboardAccepted =
    ticket && sourceSettings(deployment.config).clipboard === "INTERNAL"
      ? content.filter((block) =>
        block.type === "file" || block.origin !== "clipboard" ||
        block.clipboardTicket !== ticket
      )
      : content;
  if (client && clipboardAccepted.length !== content.length) {
    tickets?.delete(client);
  }
  const fileTickets = fileDrafts.get(id);
  const approval = client && fileTickets?.get(client);
  const accepted = approval
    ? clipboardAccepted.filter((block) =>
      block.type === "text" || block.intakeTicket !== approval.ticket ||
      !approval.sources.has(
        fileSourceKey({
          name: block.name ?? "",
          origin: block.origin,
          clipboardImage: block.type === "image" && block.origin === "clipboard"
            ? true
            : undefined,
        }),
      ) ||
      deployedInputLevel([block]) !== "INTERNAL"
    )
    : clipboardAccepted;
  if (client && accepted.length !== clipboardAccepted.length) {
    fileTickets?.delete(client);
  }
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
      const deadline = setTimeout(close, 120_000);
      function finish(answer: Answer) {
        clearTimeout(deadline);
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
    if (answer.remember && choice !== "cancel" && (choice !== "ignore" || floor === "INTERNAL")) {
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
