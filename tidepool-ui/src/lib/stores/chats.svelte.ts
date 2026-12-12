import { applyChatProgress } from "./chat_progress.js";
import { SvelteMap } from "svelte/reactivity";
import { chatAttachments, extractText, type ChatAttachment, type ChatAttachmentPreview, type MessageContent } from "../../../../src/core/image/content.ts";
import type { ChatHistoryWireEntry } from "../../../../src/core/types/chat_event.ts";
import { chatCanvas } from "./canvas.svelte.js";
import type { ChatEvent, ChatMessage, ClassificationLevel, ToolCall } from "../types.js";
import { isConnected, offTopic, onTopic, send } from "./websocket.svelte.js";
import { getPendingAttachments, replaceOwnerTranscript, setPendingAttachments, showChatAction } from "./chat.svelte.js";

import { OWNER_CHAT, chatTabStorage, isNamedChatId } from "./chat_tabs.js";
import { createChatWindows } from "./chat_windows.svelte.js";
import { createConversationHistory, forgetOpenedConversation, listConversations, rememberOpenedConversation, requestConversationOpen, selectConversation } from "./conversation_history.svelte.js";
import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
import type { PromptEdit } from "./prompt_queue.svelte.js";
import { chatPromptQueue, editTransientPrompt, listTransientPrompts, promoteTransientPrompt, type QueuedChatInput } from "./chat_prompt_queue.svelte.js";

export { OWNER_CHAT };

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
  turnStart?: number;
  turnErrorId?: string;
  /** Earliest possible sequence for a provisional jailed row. */
  nextSequence?: number;
  queue: (QueuedChatInput & { id: string })[];
  pendingInputs: ReturnType<typeof chatPromptQueue>;
  queueDispatch?: string;
  requestInFlight?: string;
  prioritizedTransient?: string;
  contextChange?: { action: "clear" | "jail"; requestId: string };
  queueGeneration: number;
  activeInput?: { id: string; content: MessageContent; started?: boolean };
  waitingForModel: boolean;
  loaded: boolean;
  provider: string;
  model: string;
  taint: ClassificationLevel;
  jailed: boolean;
  jailEntries: JailEntry[];
}

// Restore named tabs only after the gateway confirms they are visible.
const windows = createChatWindows({
  storage: chatTabStorage,
  pinned: id => id === OWNER_CHAT,
  transient: id => getThread(id)?.jailed === true,
  onFocusChange: showChatAction,
  onOpen: materializeChat,
  onRestore: id => {
    if (!getThread(id)?.loaded) requestConversationOpen("chat", { chatId: id });
  },
});
const chatHistory = createConversationHistory(
  (signal) => listConversations<ChatSummary>("chat", signal),
  openAvailableChatTabs,
);
const records = $derived(chatHistory.rows);
let threads = $state<Record<string, Thread>>({});
let creating = $state(false);
let problem = $state("");
export const pastedDrafts = new Map<string,string | undefined>();
const drafts = new SvelteMap<string, string>();
const draftAttachments = $state<Record<string, ChatAttachment[]>>({});
export function getDraftAttachments(id: string): readonly ChatAttachment[] {
  return draftAttachments[id] ?? [];
}
export function setDraftAttachments(id: string, attachments: readonly ChatAttachment[]) {
  if (attachments.length) draftAttachments[id] = [...attachments];
  else delete draftAttachments[id];
}
let nextMessageId = 0;

export function getTabs() { return windows.tabs; }
export function getSelectedChat() { return windows.selected; }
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

function request(action: string, chatId?: string, fields: Record<string, unknown> = {}) {
  send({ topic: "chats", action, chatId, ...fields });
}

function thread(id: string): Thread {
  if (!threads[id]) threads[id] = {
    sentinel: false, sentinelMessages: [], messages: [], tools: [], partial: "", running: false, pending: false, queue: [], pendingInputs: chatPromptQueue(id), queueGeneration: 0, waitingForModel: false, loaded: false,
    provider: "", model: "", taint: "PUBLIC", jailed: false, jailEntries: [],
  };
  return threads[id];
}

/** Show an opened chat from this connection, or request it from the gateway. */
function materializeChat(id: string, { reopening }: { readonly reopening: boolean }) {
  problem = "";
  if (id === OWNER_CHAT) return;
  const chat = thread(id);
  selectConversation<Thread>("chat", { chatId: id }, () => {
    if (reopening) refreshPending(id, chat);
  }, () => requestConversationOpen("chat", { chatId: id }));
}

export function openChat(id: string) { windows.open(id); }
export function closeChat(id: string) { windows.close(id); }

export function createChat() {
  if (!isConnected() || creating) return;
  creating = true;
  problem = "";
  request("create");
}

/**
 * Draft key of the composer shown while no chat is open. It never names a saved
 * chat and holds only typed text: a first submission, paste or file selection
 * creates the named chat, which receives that text and all classified input.
 */
export const CHAT_STARTER = "starter";

interface StarterCreation {
  /** The first submission created the chat; its moved draft is sent once the chat loads. */
  readonly submit: boolean;
  /** Paste and file intake waiting for the created chat to be open for classification. */
  readonly waiters: { resolve: (id: string) => void; reject: (error: Error) => void }[];
  id?: string;
}
// The pending create requested by the starter, until its chat is open.
let starterCreation: StarterCreation | undefined;
// Created chats whose moved starter draft is sent once the thread loads.
const firstSubmissions = new Set<string>();

/** Create a named chat that receives the starter draft as its first submission. */
export function startChatFromStarter() {
  if (starterCreation || !isConnected() || creating) return;
  createChat();
  starterCreation = { submit: true, waiters: [] };
}

/** True while the starter's first submission is creating its chat. */
export function isStarterSubmitting() { return starterCreation?.submit === true; }

/**
 * Resolve the named chat that starter paste and file intake is classified for,
 * creating it (with the typed draft, never sent) on first use and waiting until
 * the gateway has opened it. Concurrent intake shares the one created chat.
 */
export function openStarterChat(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (!starterCreation) {
      if (!isConnected()) return reject(Error("Reconnect before adding chat input."));
      if (creating) return reject(Error("Chat creation is in progress; try again when it opens."));
      createChat();
      starterCreation = { submit: false, waiters: [] };
    } else if (starterCreation.submit) {
      return reject(Error("Chat creation is sending the first message; add input once it opens."));
    }
    starterCreation.waiters.push({ resolve, reject });
  });
}

/** True once for a chat whose first submission is the moved starter draft. */
export function claimFirstSubmission(id: string) { return firstSubmissions.delete(id); }

/** Show a Chat problem raised after the composer that caused it was replaced. */
export function showChatProblem(message: string) { problem = message; }

/** The starter's chat exists: move the typed draft into it and open it for intake or the first send. */
function adoptStarterChat(creation: StarterCreation, id: string) {
  creation.id = id;
  setDraft(id, getDraft(CHAT_STARTER));
  drafts.delete(CHAT_STARTER);
  pastedDrafts.delete(CHAT_STARTER);
  if (creation.submit) {
    starterCreation = undefined;
    firstSubmissions.add(id);
    openChat(id);
  } else if (windows.selected === undefined) openChat(id);
  // Another chat was opened meanwhile: keep it active and only open the new chat for intake.
  else requestConversationOpen("chat", { chatId: id });
}

function settleStarterCreation(id: string) {
  const creation = starterCreation;
  if (!creation || creation.id !== id) return;
  starterCreation = undefined;
  for (const waiter of creation.waiters) waiter.resolve(id);
}

function abandonStarterCreation(message: string) {
  const creation = starterCreation;
  starterCreation = undefined;
  for (const waiter of creation?.waiters ?? []) waiter.reject(Error(message));
}

/** Fail the starter's chat creation for `id`, or while it awaits `created` when `id` is absent. */
function failStarterCreation(message: string, id?: string) {
  if (starterCreation && starterCreation.id === id) abandonStarterCreation(message);
}

function endChatCreation(message: string) {
  creating = false;
  failStarterCreation(message);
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

export function restoreChatDraft(id: string, content: MessageContent) {
  const previous = getDraft(id);
  const text = extractText(content);
  if (typeof content !== "string") {
    const protectedText = content.find(block => block.type === "text" && block.origin === "clipboard");
    if (protectedText?.type === "text") {
      pastedDrafts.set(id, previous ? undefined : protectedText.clipboardTicket);
    } else if (text && pastedDrafts.has(id)) {
      // A ticket for the older draft cannot authorize a newly combined draft.
      pastedDrafts.set(id, undefined);
    }
    const files = content.filter(block => block.type !== "text");
    if (id === OWNER_CHAT) setPendingAttachments([...files, ...getPendingAttachments()]);
    else restoreAttachments(id, files);
  } else if (text && pastedDrafts.has(id)) pastedDrafts.set(id, undefined);
  if (text) setDraft(id, [text, previous].filter(Boolean).join("\n"));
}

function restoreQueueFiles(id: string, inputs: readonly { content: MessageContent }[]) {
  const files = inputs.flatMap(({ content }) => typeof content === "string" ? [] : content.filter(block => block.type !== "text"));
  restoreAttachments(id, files);
}

function restoreTransientQueue(id: string, chat: Thread) {
  restoreQueueFiles(id, chat.queue);
  chat.queue = [];
}

function showQueueError(error: unknown) {
  problem = error instanceof Error ? error.message : "The prompt queue could not be updated.";
}

function usesSavedQueue(chat: Thread) {
  return chat.pendingInputs.supported && !chat.sentinel && !chat.jailed;
}

export function threadQueueLength(id: string) {
  const chat = getThread(id);
  return chat ? chat.queue.length + (usesSavedQueue(chat)
    ? chat.pendingInputs.items.filter(item => item.id !== chat.queueDispatch).length
    : 0) : 0;
}

export function threadPromptQueue(id: string) {
  const chat = getThread(id);
  if (!chat) return;
  return {
    binding: chat.queueGeneration,
    items: [...(usesSavedQueue(chat) ? chat.pendingInputs.items.filter(item => item.id !== chat.queueDispatch) : []), ...listTransientPrompts(chat.queue)],
    async edit(item: QueuedPrompt<QueuedChatInput>, change: PromptEdit) {
      if (chat.queue.some(({ id }) => id === item.id)) {
        editTransientPrompt(chat.queue, item, change, (existing, content) => ({ ...existing, content }));
      } else await chat.pendingInputs.edit(item, change);
    },
    async sendNow(item: QueuedPrompt<QueuedChatInput>) {
      if (!isConnected() || chat.contextChange) throw Error("Reconnect to send queued prompts.");
      const generation = chat.queueGeneration;
      const expectedTurn = chat.requestInFlight;
      try {
        const transient = promoteTransientPrompt(chat.queue, item.id);
        if (!transient && !usesSavedQueue(chat)) throw Error("The queued prompt is no longer available.");
        const expectedPrompt = transient ? undefined : await chat.pendingInputs.promote(item);
        if (transient) chat.prioritizedTransient = item.id;
        if (getThread(id) !== chat || chat.queueGeneration !== generation || !isConnected()) return;
        if (expectedTurn && (chat.running || chat.pending) && chat.requestInFlight === expectedTurn && !chat.stopping) {
          request("cancel", id, { expectedTurn, expectedPrompt });
        }
      } finally {
        if (getThread(id) === chat && chat.queueGeneration === generation) sendNext(chat, id);
      }
    },
    setEditing(value: boolean) {
      chat.pendingInputs.setEditing(value);
      if (!value && getThread(id) === chat) sendNext(chat, id);
    },
  };
}

function transmitThread(chat: Thread, id: string, content: MessageContent, selectedOutput: string, queueId?: string) {
  chat.pending = true;
  chat.queueDispatch = queueId;
  if (chat.sentinel || (typeof content === "string" && /^\/sentinel(?:\s|$)/.test(content.trim()))) {
    if (chat.sentinel) {
      chat.sentinelMessages.push({ id: `thread-${++nextMessageId}`, role: "user", text: extractText(content), attachments: chatAttachments(content), timestamp: Date.now(), taint: "INTERNAL" });
    }
    request("sentinel", id, { content });
  } else {
    const requestId = queueId ?? crypto.randomUUID();
    chat.requestInFlight = requestId;
    if (!queueId) chat.activeInput = { id: requestId, content };
    request("message", id, { content, selectedOutput, requestId, queueId });
  }
}

export function sendThreadMessage(id: string, content: MessageContent, selectedOutput = chatCanvas(id).activeId) {
  const chat = thread(id);
  if (!chat.loaded || !isConnected() || chat.contextChange) return false;
  const entry = { content, selectedOutput };
  const retryWrite = chat.pendingInputs.hasFailedWrite(entry);
  const busy = chat.running || chat.pending || chat.stopping || chat.pendingInputs.busy ||
    threadQueueLength(id) > 0 || retryWrite;
  if (!chat.running && !chat.pending && !chat.stopping) chat.pendingInputs.resume();
  if (!busy) {
    transmitThread(chat, id, content, selectedOutput);
    return true;
  }
  const transient = typeof content === "string" && /^\/sentinel(?:\s|$)/.test(content.trim());
  if (!usesSavedQueue(chat) || transient || chat.queue.length) {
    chat.queue.push({ content, selectedOutput, id: crypto.randomUUID() });
    sendNext(chat, id);
    return true;
  }
  const generation = chat.queueGeneration;
  void chat.pendingInputs.add(entry).catch(error => {
    if (getThread(id) === chat && chat.queueGeneration === generation) {
      showQueueError(error);
      restoreChatDraft(id, content);
    }
  }).finally(() => {
    if (getThread(id) === chat) sendNext(chat, id);
  });
  return true;
}

export function changeThreadContext(id: string, action: "clear" | "compact" | "bumpers" | "jail") {
  const chat = getThread(id);
  if (chat && (action === "clear" || action === "jail")) {
    if (chat.contextChange) return;
    const requestId = crypto.randomUUID();
    chat.contextChange = { action, requestId };
    request(action, id, { requestId });
    return;
  }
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
  const chat = getThread(id);
  if (chat) {
    chat.stopping = true;
    chat.running = false;
    chat.pending = false;
    chat.partial = "";
    chat.waitingForModel = false;
    restoreTransientQueue(id, chat);
    if (usesSavedQueue(chat) && !chat.pendingInputs.clearing) {
      const inFlight = chat.queueDispatch;
      void chat.pendingInputs.clear().then(removed => {
        if (getThread(id) === chat) restoreQueueFiles(id, removed.filter(item => item.id !== inFlight).map(item => item.value));
      }).catch(error => {
        if (getThread(id) === chat) {
          chat.pendingInputs.pause();
          showQueueError(error);
        }
      }).finally(() => {
        if (getThread(id) === chat) sendNext(chat, id);
      });
    }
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
  if (!isConnected() || !chat.loaded || chat.running || chat.pending || chat.stopping || chat.contextChange ||
    chat.pendingInputs.busy || chat.queueDispatch) return;
  if (chat.prioritizedTransient) {
    const selected = chat.queue[0]?.id === chat.prioritizedTransient && chat.queue.shift();
    chat.prioritizedTransient = undefined;
    if (selected) {
      transmitThread(chat, id, selected.content, selected.selectedOutput);
      return;
    }
  }
  const saved = usesSavedQueue(chat) ? chat.pendingInputs.items[0] : undefined;
  if (saved) {
    const next = chat.pendingInputs.next;
    if (next) transmitThread(chat, id, next.value.content, next.value.selectedOutput, next.id);
    return;
  }
  const next = chat.queue.shift();
  if (next) transmitThread(chat, id, next.content, next.selectedOutput);
}

function refreshPending(id: string, chat: Thread, attempted?: string) {
  if (!usesSavedQueue(chat)) { sendNext(chat, id); return; }
  void chat.pendingInputs.refresh(attempted).catch(error => {
    if (getThread(id) === chat && isConnected()) showQueueError(error);
  }).finally(() => {
    if (getThread(id) === chat) sendNext(chat, id);
  });
}

function rotateQueue(chat: Thread, rotated = true) {
  chat.pendingInputs.invalidate(rotated);
  chat.queueDispatch = undefined;
  chat.contextChange = undefined;
}

function applyModel(chat: Thread, message: Record<string, unknown>) {
  if (typeof message.provider === "string") chat.provider = message.provider;
  if (typeof message.model === "string") chat.model = message.model;
  if (typeof message.taint === "string") chat.taint = message.taint as ClassificationLevel;
}

function applyEvent(chat: Thread, event: Record<string, unknown>, messages = chat.messages) {
  const ordinary = messages === chat.messages;
  const handled = applyChatProgress(chat, event, messages, entry => {
    const id = entry.messageId ?? `thread-${++nextMessageId}`;
    messages.push({
      ...entry, id,
      sequence: !ordinary || chat.nextSequence === undefined ? undefined : entry.sequence ?? chat.nextSequence,
    });
    if (ordinary && chat.nextSequence !== undefined && entry.sequence !== undefined) chat.nextSequence = entry.sequence + 1;
  });
  if (handled && event.type === "reviewed_draft") {
    const id = (event.entry as ChatHistoryWireEntry).messageId;
    const last = messages.at(-1);
    if (last && last.messageId === id) chat.reviewedDraftId = last.id;
  }
}

function openAvailableChatTabs(listed: readonly ChatSummary[]) {
  const available = new Set(listed.filter(record => !record.archived).map(({ id }) => id));
  windows.reconcile(id => available.has(id));
}

onTopic("chats", (message) => {
  if (message.kind === "code") return;
  if (message.type === "history_changed") {
    chatHistory.refresh();
    return;
  }
  if ((message.type === "record" || message.type === "created") && message.record) {
    const record = message.record as ChatSummary;
    if (record.archived || record.deleted) {
      closeChat(record.id);
      forgetOpenedConversation("chat", { chatId: record.id });
      firstSubmissions.delete(record.id);
      failStarterCreation("The new chat was closed before it opened.", record.id);
      delete threads[record.id];
      chatCanvas(record.id).receive({ type: "canvas_clear" });
      if (record.deleted) {
        pastedDrafts.delete(record.id);
        drafts.delete(record.id);
        delete draftAttachments[record.id];
      }
    }
    const others = records.filter(item => item.id !== record.id);
    chatHistory.replace(record.deleted ? others : [record, ...others].sort((a, b) =>
      (b.pinnedAt ?? "").localeCompare(a.pinnedAt ?? "") || b.updatedAt.localeCompare(a.updatedAt)));
    chatHistory.refresh();
    if (message.type === "created") {
      creating = false;
      if (message.jailed === true) thread(record.id).jailed = true;
      const creation = starterCreation;
      if (creation && creation.id === undefined) adoptStarterChat(creation, record.id);
      else openChat(record.id);
    }
    return;
  }
  if (message.type === "record_error") {
    endChatCreation(String(message.message));
    problem = String(message.message);
    return;
  }
  const id = message.chatId;
  if (message.type === "history_edited") {
    if (id === OWNER_CHAT && Array.isArray(message.messages)) replaceOwnerTranscript(message.messages);
    else if (typeof id === "string" && isNamedChatId(id)) {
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
  if (typeof id !== "string" || !isNamedChatId(id)) {
    if (message.type === "error") {
      endChatCreation(String(message.message));
      problem = String(message.message);
    }
    return;
  }
  const chat = thread(id);
  switch (message.type) {
    case "sentinel_event": {
      const event = message.event as ChatEvent;
      if (event.type === "sentinel_mode") {
        if (chat.sentinel && !event.active) restoreTransientQueue(id, chat);
        chat.sentinel = event.active;
        rotateQueue(chat, false);
        if (!chat.sentinel) refreshPending(id, chat);
        chat.sentinelMessages = [];
        chat.tools = [];
      } else if (event.type === "response" || event.type === "error" || event.type === "cancelled") {
        const messages = chat.sentinel ? chat.sentinelMessages : chat.messages;
        messages.push({ id: `thread-${++nextMessageId}`, role: event.type === "error" ? "error" : "assistant",
          text: event.type === "response" ? event.text : event.type === "error" ? event.message : "Generation cancelled.",
          timestamp: Date.now(), taint: event.taint ?? "INTERNAL", toolCalls: [...chat.tools] });
        chat.partial = "";
        chat.tools = [];
      } else applyEvent(chat, event, chat.sentinel ? chat.sentinelMessages : chat.messages);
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
      rememberOpenedConversation("chat", { chatId: id }, chat);
      chat.running = message.running === true;
      chat.requestInFlight = typeof message.activeRequestId === "string" ? message.activeRequestId : undefined;
      chat.turnStart = chat.running ? chat.messages.length : undefined;
      chat.partial = typeof message.preview === "string" ? message.preview : "";
      chat.jailed = message.jailed === true;
      chat.pendingInputs.advertise(message.promptQueue === true);
      windows.persist();
      if (chat.jailed) requestJailEntries(id);
      applyModel(chat, message);
      refreshPending(id, chat);
      settleStarterCreation(id);
      break;
    case "input_saved":
      if (chat.activeInput?.id === message.requestId) delete chat.activeInput;
      break;
    case "started":
      chat.requestInFlight = typeof message.requestId === "string" ? message.requestId : undefined;
      if (chat.activeInput && (chat.activeInput.id === message.requestId || message.requestId === undefined)) {
        chat.activeInput.started = true;
      }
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
      applyEvent(chat, { type: "response_chunk", text: message.text });
      break;
    case "event":
      if (message.event && typeof message.event === "object") applyEvent(chat, message.event as Record<string, unknown>);
      break;
    case "queued_interrupt":
      if ((chat.running || chat.pending) && message.requestId === chat.requestInFlight) chat.stopping = true;
      break;
    case "finished": {
      if (chat.activeInput && (chat.activeInput.id === message.requestId || message.requestId === undefined)) {
        const active = chat.activeInput;
        const text = extractText(active.content);
        const saved = Array.isArray(message.messages) && message.messages.some(row => row.role === "user" && row.text === text);
        if (!saved && (message.cancelled || chat.turnErrorId || !active.started)) restoreChatDraft(id, active.content);
        delete chat.activeInput;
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
      chat.requestInFlight = undefined;
      chat.partial = "";
      chat.tools = [];
      applyModel(chat, message);
      chat.waitingForModel = false;
      if (chat.jailed) requestJailEntries(id);
      if (message.cancelled && !chat.stopping && !usesSavedQueue(chat)) restoreTransientQueue(id, chat);
      chat.stopping = false;
      const attempted = chat.queueDispatch;
      chat.queueDispatch = undefined;
      if (attempted || message.cancelled) refreshPending(id, chat, attempted);
      else sendNext(chat, id);
      break;
    }
    case "cancel_idle": {
      chat.stopping = false;
      const attempted = chat.queueDispatch;
      chat.queueDispatch = undefined;
      if (attempted) refreshPending(id, chat, attempted);
      else sendNext(chat, id);
      break;
    }
    case "jail_entries":
      chat.jailed = message.jailed === true;
      chat.jailEntries = Array.isArray(message.entries)
        ? message.entries as JailEntry[]
        : [];
      break;
    case "cleared":
      chat.queueGeneration++;
      rotateQueue(chat);
      refreshPending(id, chat);
      chat.messages = [];
      chat.partial = "";
      chat.tools = [];
      applyModel(chat, message);
      break;
    case "notice":
      if (typeof message.jailed === "boolean") {
        chat.jailed = message.jailed;
        rotateQueue(chat);
        refreshPending(id, chat);
        windows.persist();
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
      // Before `opened`, an error for the starter's created chat is its open failing.
      failStarterCreation(String(message.message), id);
      if (chat.activeInput && message.requestId === chat.activeInput.id) {
        restoreChatDraft(id, chat.activeInput.content);
        delete chat.activeInput;
      }
      if (chat.contextChange && chat.contextChange.requestId === message.requestId) {
        chat.contextChange = undefined;
        if (!chat.running && !chat.pending) sendNext(chat, id);
      }
      if (chat.queueDispatch && message.requestId === chat.queueDispatch) {
        const attempted = chat.queueDispatch;
        chat.queueDispatch = undefined;
        chat.pending = false;
        refreshPending(id, chat, attempted);
      } else if (!chat.running && !chat.queueDispatch) chat.pending = false;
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
    for (const id of windows.tabs) if (id !== OWNER_CHAT) request("model_status", id);
  }
});

onTopic("shell", (message) => {
  if (message.type === "ws_disconnected") {
    creating = false;
    abandonStarterCreation("Connection lost before the new chat opened.");
    // A moved starter draft stays in its chat's composer instead of sending on reconnect.
    firstSubmissions.clear();
    for (const [id, chat] of Object.entries(threads)) {
      if (chat.jailed) {
        closeChat(id);
        chatHistory.replace(records.filter(record => record.id !== id));
        delete threads[id];
        pastedDrafts.delete(id);
        drafts.delete(id);
        delete draftAttachments[id];
        chatCanvas(id).receive({ type: "canvas_clear" });
        continue;
      }
      if (chat.activeInput) restoreChatDraft(id, chat.activeInput.content);
      delete chat.activeInput;
      chat.pendingInputs.invalidate();
      chat.contextChange = undefined;
      chat.pending = false;
      chat.loaded = false;
      chat.running = false;
      chat.queueDispatch = undefined;
      chat.stopping = false;
      chat.turnStart = undefined;
      const wasSentinel = chat.sentinel;
      chat.sentinel = false;
      chat.sentinelMessages = [];
      chat.waitingForModel = false;
      const unsent = chat.queue.splice(0);
      for (const {content} of wasSentinel ? [] : unsent.reverse()) {
        restoreChatDraft(id, content);
        chat.messages.push({ id: `thread-${++nextMessageId}`, role: "error", text: "Disconnected before sending: " + extractText(content), timestamp: Date.now() });
      }
    }
  }
});
