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
  stopping?: boolean;
  sendingAttachments?: {requestId: string; files: ChatAttachment[]};
  turnStart?: number;
  turnErrorId?: string;
  /** Earliest possible sequence for a provisional jailed row. */
  nextSequence?: number;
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

let restoreTabs: ReturnType<typeof savedTabs> | undefined = savedTabs();
// Restore named tabs only after the gateway confirms they are visible.
let tabs = $state<string[]>(restoreTabs.tabs.filter(id => id === OWNER_CHAT));
let selected = $state<string | undefined>(tabs[0]);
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
  if (getThread(id)?.jailed) return "Jailed chat";
  return id === OWNER_CHAT ? "Owner chat" : records.find((item) => item.id === id)?.name ?? "New chat";
}

function saveTabs() {
  const saved = tabs.filter(id => !getThread(id)?.jailed);
  try {
    localStorage.setItem(storageKey, JSON.stringify({ tabs: saved, selected: selected && saved.includes(selected) ? selected : saved[0] }));
  } catch { /* In-memory tabs still work. */ }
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
  if (!isConnected() || !chat.loaded || chat.running || chat.pending || chat.stopping || chat.sentinel) return;
  chat.pending = true;
  request("continue_message", id, { messageId, selectedOutput: chatCanvas(id).activeId });
}

function restoreAttachments(id: string, files: readonly ChatAttachment[]) {
  if (files.length) setDraftAttachments(id, [...files, ...getDraftAttachments(id)]);
}

function restoreQueue(id: string, chat: Thread) {
  const files = chat.queue.flatMap(({content}) => typeof content === "string" ? [] : content.filter(block => block.type !== "text"));
  restoreAttachments(id, files);
  chat.queue = [];
}

export function sendThreadMessage(id: string, content: MessageContent, selectedOutput = chatCanvas(id).activeId) {
  const chat = thread(id);
  if (!chat.loaded || !isConnected()) return false;
  if (chat.running || chat.pending || chat.stopping) {
    chat.queue.push({content,selectedOutput});
    return true;
  }
  chat.pending = true;
  if (chat.sentinel || (typeof content === "string" && /^\/sentinel(?:\s|$)/.test(content.trim()))) {
    if (chat.sentinel) {
      chat.sentinelMessages.push({ id: `thread-${++nextMessageId}`, role: "user", text: extractText(content), attachments: chatAttachments(content), timestamp: Date.now(), taint: "INTERNAL" });
    }
    request("sentinel", id, { content });
  } else {
    const requestId = crypto.randomUUID();
    const files = typeof content === "string" ? [] : content.filter(block => block.type !== "text");
    if (files.length) chat.sendingAttachments = {requestId, files};
    request("message", id, { content, selectedOutput, requestId });
  }
  return true;
}

export function changeThreadContext(id: string, action: "clear" | "compact" | "bumpers" | "jail") {
  request(action, id);
}

/** Ask the gateway for the jailed chat's RAM entries. */
export function requestJailEntries(id: string) { request("jail_list", id); }

function exportJailEntry(id: string, path: string) {
  const requestId = crypto.randomUUID();
  return new Promise<{ data: string; version: string }>((resolve, reject) => {
    function cleanup() {
      clearTimeout(timer);
      offTopic("chats", receive);
      offTopic("shell", disconnect);
    }
    function fail(reason: string) {
      cleanup();
      reject(Error(reason));
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId !== requestId) return;
      if (event.type !== "jail_exported" || typeof event.data !== "string" ||
          typeof event.version !== "string") {
        fail(String(event.message ?? "Could not export the jailed entry."));
        return;
      }
      cleanup();
      resolve({ data: event.data, version: event.version });
    }
    function disconnect(event: Record<string, unknown>) {
      if (event.type === "ws_disconnected") fail("Reconnect to save the jailed entry.");
    }
    const timer = setTimeout(() => fail("The jailed file could not be retrieved. Try Save As again."), 60_000);
    onTopic("chats", receive);
    onTopic("shell", disconnect);
    request("jail_export", id, { path, requestId });
  });
}

/** The destination is chosen and written on the device that initiated Save As. */
export async function saveJailEntry(id: string, path: string) {
  const name = path.split(/[\\/]/).pop() || "entry";
  const client = window as Window & {
    __TAURI__?: { core: { invoke<T>(command: string, args: Record<string, unknown>): Promise<T> } };
    showSaveFilePicker?: (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
  };
  const chat = thread(id);
  try {
    if (!isConnected()) throw Error("Reconnect to save the jailed entry.");
    // Invoke the browser picker during the button's user-activation window.
    const handle = !client.__TAURI__ && client.showSaveFilePicker
      ? await client.showSaveFilePicker({ suggestedName: name }) : undefined;
    const exported = await exportJailEntry(id, path);
    let destination = name;
    if (client.__TAURI__) {
      const savedPath = await client.__TAURI__.core.invoke<string | null>("save_jail_entry", {
        suggestedName: name, data: exported.data,
      });
      if (savedPath === null) return;
      destination = savedPath;
    } else {
      const bytes = Uint8Array.from(atob(exported.data), c => c.charCodeAt(0));
      if (!handle) {
        // Browsers with downloads only cannot acknowledge a successful write.
        // Keep the RAM copy when the user cancels or the download fails.
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([bytes]));
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
        return;
      }
      const writer = await handle.createWritable();
      try {
        await writer.write(bytes);
        await writer.close();
      } catch (error) {
        await writer.abort().catch(() => {});
        throw error;
      }
      destination = handle.name;
    }
    request("jail_release", id, { path, version: exported.version });
    chat.messages.push({ id: `thread-${++nextMessageId}`, role: "assistant",
      text: `Saved \`${path}\` to \`${destination}\`.`, timestamp: Date.now() });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    chat.messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: String(error), timestamp: Date.now() });
  }
}

export function stopThread(id: string) {
  // Discard sends queued before STOP. New submissions remain in the queue
  // until the gateway releases the stopped turn.
  const chat = getThread(id);
  if (chat) {
    restoreQueue(id, chat);
    chat.stopping = true;
    chat.running = false;
    chat.pending = false;
    chat.partial = "";
    chat.waitingForModel = false;
  }
  request("cancel", id);
}
export function selectThreadModel(id: string, model: string) { request("model", id, { model }); }

function replaceHistory(chat: Thread, entries: unknown, edited = false, from = 0) {
  if (!Array.isArray(entries)) return;
  const replaced = chat.messages.slice(from);
  const prior = new Map(replaced.filter(m => m.messageId).map(m => [m.messageId, m]));
  const errors = edited ? [] : replaced.filter((message) => message.role === "error");
  const restored = entries.map((entry) => ({ ...entry, id: entry.messageId ?? `thread-${++nextMessageId}`, toolCalls: prior.get(entry.messageId)?.toolCalls }));
  chat.messages = [...chat.messages.slice(0, from), ...(errors.length
    ? [...restored, ...errors].sort((a, b) => a.timestamp - b.timestamp)
    : restored)];
}

function sendNext(chat: Thread, id: string) {
  if (chat.running || chat.pending || chat.stopping) return;
  const next = chat.queue.shift();
  if (next) sendThreadMessage(id, next.content, next.selectedOutput);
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
      sequence: chat.nextSequence === undefined ? undefined : entry.sequence ?? chat.nextSequence,
      id,
      toolCalls: chat.tools,
    });
    if (chat.nextSequence !== undefined && entry.sequence !== undefined) chat.nextSequence = entry.sequence + 1;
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
  if (message.type === "history_changed") {
    request("list");
    return;
  }
  if (message.type === "list" && Array.isArray(message.records)) {
    records = message.records;
    const available = new Set(getChatHistory().map(({ id }) => id));
    tabs = (restoreTabs?.tabs ?? tabs).filter((id) => id === OWNER_CHAT || available.has(id));
    const previous = restoreTabs?.selected ?? selected;
    selected = previous && tabs.includes(previous) ? previous : tabs[0];
    restoreTabs = undefined;
    for (const id of tabs) if (id !== OWNER_CHAT && !getThread(id)?.loaded) request("open", id);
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
      if (message.jailed === true) thread(record.id).jailed = true;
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
  if (message.type === "history_edited") {
    if (id === OWNER_CHAT && Array.isArray(message.messages)) replaceOwnerTranscript(message.messages);
    else if (typeof id === "string" && uuid.test(id)) {
      const chat = thread(id);
      const through = message.throughSequence;
      if (typeof through === "number") {
        const retained = typeof message.retainedMessageId === "string"
          ? chat.messages.findIndex(row => row.messageId === message.retainedMessageId)
          : -1;
        const discarded = retained >= 0 ? retained + 1 :
          chat.messages.findIndex(row => row.sequence !== undefined && row.sequence > through);
        if (discarded !== -1) chat.messages = chat.messages.slice(0, discarded);
      } else replaceHistory(chat, message.messages, true);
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
      chat.stopping = false;
      sendNext(chat, id);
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
      chat.turnStart = chat.running ? chat.messages.length : undefined;
      chat.partial = typeof message.preview === "string" ? message.preview : "";
      chat.jailed = message.jailed === true;
      saveTabs();
      if (chat.jailed) requestJailEntries(id);
      applyModel(chat, message);
      break;
    case "input_saved":
      if (chat.sendingAttachments?.requestId === message.requestId) delete chat.sendingAttachments;
      break;
    case "started":
      chat.pending = false;
      chat.running = !chat.stopping;
      chat.turnStart = chat.messages.length;
      chat.nextSequence = typeof message.afterSequence === "number" ? message.afterSequence + 1 : undefined;
      chat.partial = "";
      chat.tools = [];
      chat.reviewedDraftId = undefined;
      chat.turnErrorId = undefined;
      if (!message.savedUserMessageId) chat.messages.push({ id: `thread-${++nextMessageId}`, sequence: chat.nextSequence, role: message.workerResult ? "assistant" : "user", text: String(message.content), attachments: Array.isArray(message.attachments) ? message.attachments as ChatAttachmentPreview[] : undefined, timestamp: Number(message.timestamp), taint: chat.taint });
      break;
    case "chunk":
      if (typeof message.text === "string") chat.partial += message.text;
      break;
    case "event":
      if (message.event && typeof message.event === "object") applyEvent(chat, message.event as Record<string, unknown>);
      break;
    case "finished": {
      if (chat.sendingAttachments && chat.sendingAttachments.requestId === message.requestId) {
        restoreAttachments(id, chat.sendingAttachments.files);
        delete chat.sendingAttachments;
      }
      const delta = message.messageDelta === true;
      const from = chat.turnStart ?? chat.messages.length;
      replaceHistory(chat, message.messages, false, delta ? from : 0);
      const last = !delta || chat.messages.length > from ? chat.messages.at(-1) : undefined;
      if (chat.tools.length) {
        if ((last?.role === "error" && last.id === chat.turnErrorId) ||
            (last?.role === "assistant" && last.id !== chat.reviewedDraftId && Array.isArray(message.messages))) {
          last.toolCalls = chat.tools;
        } else if (message.cancelled && chat.reviewedDraftId) {
          chat.messages.push({
            id: `thread-${++nextMessageId}`,
            role: "assistant",
            text: "Generation cancelled.",
            sequence: chat.nextSequence,
            timestamp: Date.now(),
            toolCalls: chat.tools,
          });
        }
      }
      chat.reviewedDraftId = undefined;
      chat.turnStart = undefined;
      chat.nextSequence = undefined;
      chat.running = false;
      chat.pending = false;
      chat.partial = "";
      chat.tools = [];
      applyModel(chat, message);
      chat.waitingForModel = false;
      if (chat.jailed) requestJailEntries(id);
      if (message.cancelled && !chat.stopping) restoreQueue(id, chat);
      chat.stopping = false;
      sendNext(chat, id);
      break;
    }
    case "cancel_idle": {
      chat.stopping = false;
      sendNext(chat, id);
      break;
    }
    case "jail_entries":
      chat.jailed = message.jailed === true;
      chat.jailEntries = Array.isArray(message.entries)
        ? message.entries as JailEntry[]
        : [];
      break;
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
        saveTabs();
        if (Array.isArray(message.canvas)) chatCanvas(id).restore(message.canvas as ChatEvent[]);
        chat.jailEntries = message.jailed ? chat.jailEntries : [];
        if (chat.jailed) requestJailEntries(id);
      }
      chat.messages.push({ id: `thread-${++nextMessageId}`, role: "assistant", text: String(message.message), timestamp: Date.now() });
      break;
    case "model":
      applyModel(chat, message);
      break;
    case "error": {
      if (chat.sendingAttachments && message.requestId === chat.sendingAttachments.requestId) {
        restoreAttachments(id, chat.sendingAttachments.files);
        delete chat.sendingAttachments;
      }
      chat.pending = false;
      const messages = chat.sentinel ? chat.sentinelMessages : chat.messages;
      const errorId = `thread-${++nextMessageId}`;
      if (chat.turnStart !== undefined) chat.turnErrorId = errorId;
      messages.push({ id: errorId, sequence: chat.nextSequence, role: "error", text: String(message.message), timestamp: typeof message.timestamp === "number" ? message.timestamp : Date.now() });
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
    for (const [id, chat] of Object.entries(threads)) {
      if (chat.jailed) {
        closeChat(id);
        records = records.filter(record => record.id !== id);
        delete threads[id];
        pastedDrafts.delete(id);
        drafts.delete(id);
        delete draftAttachments[id];
        chatCanvas(id).receive({ type: "canvas_clear" });
        continue;
      }
      if (chat.sendingAttachments) restoreAttachments(id, chat.sendingAttachments.files);
      delete chat.sendingAttachments;
      chat.pending = false;
      chat.loaded = false;
      chat.stopping = false;
      chat.turnStart = undefined;
      chat.sentinel = false;
      chat.sentinelMessages = [];
      chat.waitingForModel = false;
      for (const {content} of chat.queue.splice(0)) {
        if (typeof content !== "string") restoreAttachments(id, content.filter(block => block.type !== "text"));
        chat.messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: "Disconnected before sending: " + extractText(content), timestamp: Date.now() });
      }
    }
  }
});
