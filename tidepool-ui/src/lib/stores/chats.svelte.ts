import { chatAttachments, extractText, type ChatAttachment, type ChatAttachmentPreview, type MessageContent } from "../../../../src/core/image/content.ts";
import type { ChatHistoryWireEntry } from "../../../../src/core/types/chat_event.ts";
import { chatCanvas } from "./canvas.svelte.js";
import type { ChatEvent, ChatMessage, ClassificationLevel, ToolCall } from "../types.js";
import { isConnected, offTopic, onTopic, send } from "./websocket.svelte.js";
import { replaceOwnerTranscript, showChatAction } from "./chat.svelte.js";

export const OWNER_CHAT = "owner";
const storageKey = "triggerfish.tidepool.chatTabs";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface ChatSummary {
  id: string;
  parentChatId?: string;
  name: string;
  updatedAt: string;
  pinnedAt: string | null;
  version: number;
  archived?: boolean;
  deleted?: boolean;
}

export interface JailEntry {
  path: string;
  bytes: number;
  modified: number;
}

interface Thread {
  sentinel: boolean;
  sentinelMessages: ChatMessage[];
  messages: ChatMessage[];
  tools: ToolCall[];
  reviewedDraftId?: string;
  partial: string;
  running: boolean;
  pending: boolean;
  queue: {content:MessageContent; selectedOutput:string}[];
  waitingForModel: boolean;
  loaded: boolean;
  provider: string;
  model: string;
  taint: ClassificationLevel;
  jailed: boolean;
  jailEntries: JailEntry[];
}

function savedTabs(): { tabs: string[]; selected?: string } {
  try {
    const value = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Array.isArray(value?.tabs)) {
      const tabs = [...new Set<string>(value.tabs.filter((id: unknown) =>
        typeof id === "string" && (id === OWNER_CHAT || uuid.test(id))))];
      return { tabs, selected: tabs.includes(value.selected) ? value.selected : tabs[0] };
    }
  } catch { /* Storage can be unavailable in a browser profile. */ }
  return { tabs: [OWNER_CHAT], selected: OWNER_CHAT };
}

const initial = savedTabs();
let tabs = $state(initial.tabs);
let selected = $state(initial.selected);
let records = $state<ChatSummary[]>([]);
let threads = $state<Record<string, Thread>>({});
let creating = $state(false);
let problem = $state("");
export const pastedDrafts = new Map<string,string | undefined>();
const drafts = new Map<string, string>();
const draftAttachments = $state<Record<string, ChatAttachment[]>>({});
export function getDraftAttachments(id: string): readonly ChatAttachment[] {
  return draftAttachments[id] ?? [];
}
export function setDraftAttachments(id: string, attachments: readonly ChatAttachment[]) {
  if (attachments.length) draftAttachments[id] = [...attachments];
  else delete draftAttachments[id];
}
let nextMessageId = 0;

export function getTabs() { return tabs; }
export function getSelectedChat() { return selected; }
export function getChatHistory(archived = false) {
  return records.filter(record => Boolean(record.archived) === archived);
}
export function updateChat(record: ChatSummary, action: "delete" | "archive" | "restore") {
  if (!isConnected()) {
    problem = "Reconnect to update this chat.";
    return;
  }
  problem = "";
  request(action, record.id, { version: record.version });
}
export function getThread(id: string) { return threads[id]; }
export function getCreatingChat() { return creating; }
export function getChatProblem() { return problem; }
export function getDraft(id: string) { return drafts.get(id) ?? ""; }
export function setDraft(id: string, text: string) { drafts.set(id, text); }

export function chatName(id: string) {
  return id === OWNER_CHAT ? "Owner chat" : records.find((item) => item.id === id)?.name ?? "New chat";
}

function saveTabs() {
  try { localStorage.setItem(storageKey, JSON.stringify({ tabs, selected })); } catch { /* In-memory tabs still work. */ }
}

function request(action: string, chatId?: string, fields: Record<string, unknown> = {}) {
  send({ topic: "chats", action, chatId, ...fields });
}

function thread(id: string): Thread {
  if (!threads[id]) threads[id] = {
    sentinel: false, sentinelMessages: [], messages: [], tools: [], partial: "", running: false, pending: false, queue: [], waitingForModel: false, loaded: false,
    provider: "", model: "", taint: "PUBLIC", jailed: false, jailEntries: [],
  };
  return threads[id];
}

export function openChat(id: string) {
  if (!tabs.includes(id)) tabs.push(id);
  if (selected !== id) showChatAction();
  selected = id;
  problem = "";
  if (id !== OWNER_CHAT && !thread(id).loaded) request("open", id);
  saveTabs();
}

export function closeChat(id: string) {
  const index = tabs.indexOf(id);
  if (index === -1) return;
  tabs.splice(index, 1);
  if (selected === id) {
    showChatAction();
    selected = tabs[Math.min(index, tabs.length - 1)];
  }
  saveTabs();
}

export function createChat() {
  if (!isConnected() || creating) return;
  creating = true;
  problem = "";
  request("create");
}

export async function editHistory(chatId: string, action: "resume" | "delete_response", messageId: string, headId: string): Promise<boolean> {
  if (!isConnected()) return false;
  const requestId = crypto.randomUUID();
  problem = "";
  return await new Promise(resolve => {
    function finish(ok: boolean) {
      offTopic("chats", receive);
      offTopic("shell", disconnect);
      resolve(ok);
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId === requestId) finish(event.type === "history_edit_done");
    }
    function disconnect(event: Record<string, unknown>) {
      if (event.type === "ws_disconnected") finish(false);
    }
    onTopic("chats", receive);
    onTopic("shell", disconnect);
    request(action, chatId, { messageId, headId, requestId });
  });
}

export function branchChat(id: string, messageId: string) {
  if (creating || !isConnected()) return;
  creating = true;
  problem = "";
  request("branch", id, { messageId });
}

export function continueThreadMessage(id: string, messageId: string) {
  const chat = thread(id);
  if (!isConnected() || !chat.loaded || chat.running || chat.pending || chat.sentinel) return;
  chat.pending = true;
  request("continue_message", id, { messageId, selectedOutput: chatCanvas(id).activeId });
}

export function sendThreadMessage(id: string, content: MessageContent, selectedOutput = chatCanvas(id).activeId) {
  const chat = thread(id);
  if (!chat.loaded || !isConnected()) return;
  if (chat.running || chat.pending) {
    chat.queue.push({content,selectedOutput});
    return;
  }
  chat.pending = true;
  if (chat.sentinel || (typeof content === "string" && /^\/sentinel(?:\s|$)/.test(content.trim()))) {
    if (chat.sentinel) {
      chat.sentinelMessages.push({ id: `thread-${++nextMessageId}`, role: "user", text: extractText(content), attachments: chatAttachments(content), timestamp: Date.now(), taint: "INTERNAL" });
    }
    request("sentinel", id, { content });
  } else request("message", id, { content,selectedOutput });
}

export function changeThreadContext(id: string, action: "clear" | "compact" | "bumpers" | "jail") {
  request(action, id);
}

/** Ask the gateway for the jailed chat's RAM entries. */
export function requestJailEntries(id: string) { request("jail_list", id); }

/** Save As: flush one jailed entry to a user-chosen disk path. */
export function saveJailEntry(id: string, path: string, diskPath: string) {
  request("jail_save", id, { path, diskPath });
}

export function stopThread(id: string) {
  // STOP resets locally at once: drop queued messages so the next send goes
  // straight to the model, and clear the running state so the composer is
  // usable without waiting on the gateway to unwind the turn.
  const chat = getThread(id);
  if (chat) {
    chat.queue = [];
    chat.running = false;
    chat.pending = false;
    chat.partial = "";
    chat.waitingForModel = false;
  }
  request("cancel", id);
}
export function selectThreadModel(id: string, model: string) { request("model", id, { model }); }

function replaceHistory(chat: Thread, entries: unknown, edited = false) {
  if (!Array.isArray(entries)) return;
  const prior = new Map(chat.messages.filter(m => m.messageId).map(m => [m.messageId, m]));
  const errors = edited ? [] : chat.messages.filter((message) => message.role === "error");
  chat.messages = entries.map((entry) => ({ ...entry, id: entry.messageId ?? `thread-${++nextMessageId}`, toolCalls: prior.get(entry.messageId)?.toolCalls }));
  if (errors.length) {
    chat.messages = [...chat.messages, ...errors].sort((a, b) => a.timestamp - b.timestamp);
  }
}

function applyModel(chat: Thread, message: Record<string, unknown>) {
  if (typeof message.provider === "string") chat.provider = message.provider;
  if (typeof message.model === "string") chat.model = message.model;
  if (typeof message.taint === "string") chat.taint = message.taint as ClassificationLevel;
}

function applyEvent(chat: Thread, event: Record<string, unknown>) {
  if (event.type === "reviewed_draft" || event.type === "tool_progress") {
    const entry = event.entry as ChatHistoryWireEntry;
    if (event.type === "tool_progress") {
      chat.partial = "";
      if (chat.messages.some((message) => message.messageId === entry.messageId)) return;
    }
    const id = entry.messageId ?? `thread-${++nextMessageId}`;
    chat.messages.push({
      ...entry,
      id,
      toolCalls: chat.tools,
    });
    if (event.type === "reviewed_draft") chat.reviewedDraftId = id;
    chat.tools = [];
    return;
  }
  if (event.type === "llm_start") chat.waitingForModel = true;
  if (event.type === "llm_complete") chat.waitingForModel = false;
  if (event.type === "llm_start") chat.partial = "";
  if (event.type === "tool_call" && typeof event.name === "string") {
    chat.partial = "";
    chat.tools.push({ id: `tool-${++nextMessageId}`, name: event.name, args: JSON.stringify(event.args ?? {}), state: "running", isWeb: ["web_search", "web_fetch", "brave_search", "google_search"].includes(event.name) });
  }
  if (event.type === "tool_result") {
    const tool = chat.tools.findLast((item) => item.name === event.name && item.state === "running");
    if (tool) {
      tool.state = event.blocked === true ? "error" : "done";
      if (typeof event.result === "string") tool.result = event.result;
    }
  }
}

onTopic("chats", (message) => {
  if (message.type === "list" && Array.isArray(message.records)) {
    records = message.records;
    const available = new Set(getChatHistory().map(({ id }) => id));
    tabs = tabs.filter((id) => id === OWNER_CHAT || available.has(id));
    if (selected && !tabs.includes(selected)) selected = tabs[0];
    for (const id of tabs) if (id !== OWNER_CHAT) request("open", id);
    saveTabs();
    return;
  }
  if ((message.type === "record" || message.type === "created") && message.record) {
    const record = message.record as ChatSummary;
    if (record.archived || record.deleted) {
      closeChat(record.id);
      delete threads[record.id];
      chatCanvas(record.id).receive({ type: "canvas_clear" });
      if (record.deleted) {
        pastedDrafts.delete(record.id);
        drafts.delete(record.id);
        delete draftAttachments[record.id];
      }
    }
    const others = records.filter(item => item.id !== record.id);
    records = record.deleted ? others : [record, ...others].sort((a, b) =>
      (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "") || b.updatedAt.localeCompare(a.updatedAt));
    if (message.type === "created") {
      creating = false;
      openChat(record.id);
    }
    return;
  }
  if (message.type === "record_error") {
    creating = false;
    problem = String(message.message);
    return;
  }
  const id = message.chatId;
  if (message.type === "history_edited" && Array.isArray(message.messages)) {
    if (id === OWNER_CHAT) replaceOwnerTranscript(message.messages);
    else if (typeof id === "string" && uuid.test(id)) {
      replaceHistory(thread(id), message.messages, true);
    }
    return;
  }
  if (typeof id !== "string" || !uuid.test(id)) {
    if (message.type === "error") {
      creating = false;
      problem = String(message.message);
    }
    return;
  }
  const chat = thread(id);
  switch (message.type) {
    case "sentinel_event": {
      const event = message.event as ChatEvent;
      if (event.type === "sentinel_mode") {
        chat.sentinel = event.active;
        chat.sentinelMessages = [];
        chat.tools = [];
      } else if (event.type === "response" || event.type === "error" || event.type === "cancelled") {
        const messages = chat.sentinel ? chat.sentinelMessages : chat.messages;
        messages.push({ id: `thread-${++nextMessageId}`, role: event.type === "error" ? "error" : "assistant",
          text: event.type === "response" ? event.text : event.type === "error" ? event.message : "Generation cancelled.",
          timestamp: Date.now(), taint: event.taint ?? "INTERNAL", toolCalls: [...chat.tools] });
        chat.partial = "";
        chat.tools = [];
      } else if (event.type === "response_chunk") {
        chat.partial += event.text;
      } else applyEvent(chat, event);
      break;
    }
    case "sentinel_error": {
      const messages = chat.sentinel ? chat.sentinelMessages : chat.messages;
      messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: String(message.message), timestamp: Date.now() });
      chat.pending = false;
      break;
    }
    case "sentinel_end": {
      chat.pending = false;
      chat.waitingForModel = false;
      chat.partial = "";
      chat.tools = [];
      const next = chat.queue.shift();
      if (next !== undefined) sendThreadMessage(id, next.content, next.selectedOutput);
      break;
    }
    case "canvas":
      if (message.event) chatCanvas(id).receive(message.event as ChatEvent);
      break;
    case "opened":
      if (Array.isArray(message.canvas)) chatCanvas(id).restore(message.canvas as ChatEvent[]);
      replaceHistory(chat, message.messages);
      chat.loaded = true;
      chat.running = message.running === true;
      chat.partial = typeof message.preview === "string" ? message.preview : "";
      chat.jailed = message.jailed === true;
      if (chat.jailed) requestJailEntries(id);
      applyModel(chat, message);
      break;
    case "started":
      chat.pending = false;
      chat.running = true;
      chat.partial = "";
      chat.tools = [];
      chat.reviewedDraftId = undefined;
      if (!message.savedUserMessageId) chat.messages.push({ id: `thread-${++nextMessageId}`, role: message.workerResult ? "assistant" : "user", text: String(message.content), attachments: Array.isArray(message.attachments) ? message.attachments as ChatAttachmentPreview[] : undefined, timestamp: Number(message.timestamp), taint: chat.taint });
      break;
    case "chunk":
      if (typeof message.text === "string") chat.partial += message.text;
      break;
    case "event":
      if (message.event && typeof message.event === "object") applyEvent(chat, message.event as Record<string, unknown>);
      break;
    case "finished": {
      replaceHistory(chat, message.messages);
      const last = chat.messages.at(-1);
      if (chat.tools.length) {
        if (last?.role === "error" ||
            (last?.role === "assistant" && last.id !== chat.reviewedDraftId && Array.isArray(message.messages))) {
          last.toolCalls = chat.tools;
        } else if (message.cancelled && chat.reviewedDraftId) {
          chat.messages.push({
            id: `thread-${++nextMessageId}`,
            role: "assistant",
            text: "Generation cancelled.",
            timestamp: Date.now(),
            toolCalls: chat.tools,
          });
        }
      }
      chat.reviewedDraftId = undefined;
      chat.running = false;
      chat.pending = false;
      chat.partial = "";
      chat.tools = [];
      applyModel(chat, message);
      chat.waitingForModel = false;
      if (chat.jailed) requestJailEntries(id);
      if (message.cancelled) {
        // A cancelled turn stops everything: drop queued messages so the
        // owner's next send reaches the model instead of continuing the run.
        chat.queue = [];
      } else {
        const next = chat.queue.shift();
        if (next !== undefined) sendThreadMessage(id, next.content, next.selectedOutput);
      }
      break;
    }
    case "jail_entries":
      chat.jailed = message.jailed === true;
      chat.jailEntries = Array.isArray(message.entries)
        ? message.entries as JailEntry[]
        : [];
      break;
    case "jail_saved": {
      chat.jailEntries = chat.jailEntries.filter(entry => entry.path !== message.path);
      chat.messages.push({ id: `thread-${++nextMessageId}`, role: "assistant", text: `Saved \`${String(message.path)}\` to \`${String(message.diskPath)}\`.`, timestamp: Date.now() });
      break;
    }
    case "cleared":
      drafts.delete(id);
      pastedDrafts.delete(id);
      delete draftAttachments[id];
      chat.messages = [];
      chat.partial = "";
      chat.tools = [];
      applyModel(chat, message);
      break;
    case "notice":
      if (typeof message.jailed === "boolean") {
        chat.jailed = message.jailed;
        chat.jailEntries = message.jailed ? chat.jailEntries : [];
        if (chat.jailed) requestJailEntries(id);
      }
      chat.messages.push({ id: `thread-${++nextMessageId}`, role: "assistant", text: String(message.message), timestamp: Date.now() });
      break;
    case "model":
      applyModel(chat, message);
      break;
    case "error": {
      chat.pending = false;
      const messages = chat.sentinel ? chat.sentinelMessages : chat.messages;
      messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: String(message.message), timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now() });
      break;
    }
  }
});

onTopic("chat", (message) => {
  if (message.type === "model_status") {
    for (const id of tabs) if (id !== OWNER_CHAT) request("model_status", id);
  }
});

onTopic("shell", (message) => {
  if (message.type === "ws_connected") request("list");
  if (message.type === "ws_disconnected") {
    creating = false;
    for (const chat of Object.values(threads)) {
      chat.pending = false;
      chat.loaded = false;
      chat.sentinel = false;
      chat.sentinelMessages = [];
      chat.waitingForModel = false;
      for (const {content} of chat.queue.splice(0)) {
        chat.messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: "Disconnected before sending: " + extractText(content), timestamp: Date.now() });
      }
    }
  }
});
