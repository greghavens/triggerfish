import { applyChatProgress, emptyChatProgress } from "./chat_progress.js";
import {chatCanvas} from "./canvas.svelte.js";
/**
 * Chat store — messages, tool calls, thinking state, images.
 */

import {markClipboardText} from "../../../../src/core/image/content.ts";
import type { ChatHistoryWireEntry } from "../../../../src/core/types/chat_event.ts";
import type {
  ChatMessage,
  ClassificationLevel,
  TodoItem,
  ToolCall,
} from "../types.js";
import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
import type { PromptEdit } from "./prompt_queue.svelte.js";
import { chatPromptQueue, editTransientPrompt, listTransientPrompts, promoteTransientPrompt, type QueuedChatInput } from "./chat_prompt_queue.svelte.js";
import { OWNER_CHAT, restoreChatDraft } from "./chats.svelte.js";
import { isConnected, onTopic, send } from "./websocket.svelte.js";
import { chatAction, chatDestination, type ChatAction } from "../chat_actions.js";
import { navigateTo } from "./nav.svelte.js";
import { chatAttachments, extractText, type ChatAttachment, type MessageContent } from "../../../../src/core/image/content.ts";
import { buildChatContent } from "../chat_content.js";

const startupConnection = /^#connect(?:\/([a-z0-9][a-z0-9_.-]{0,63}))?$/.exec(location.hash);
let _chatAction = $state<ChatAction | undefined>(startupConnection ? { view: "connect", value: startupConnection[1] } : undefined);
export function getChatAction() { return _chatAction; }
export function showChatAction(action?: ChatAction) { _chatAction = action; }

let nextId = 0;
function genId(): string {
  return `msg-${++nextId}`;
}

/** All chat messages. */
let _messages: ChatMessage[] = $state([]);

/** Active tool calls. */
const live = $state(emptyChatProgress());

/** Whether this chat connection is in Sentinel mode. */
let _sentinelMode = $state(false);
interface SideEntry {
  question: string;
  answer: string;
}
let _sideEntries: SideEntry[] = $state([]);
let _sideStatus = $state("");
let _sideVisible = $state(false);
let _sideRunning = $state(false);
let _ownerQuestion = $state<{nonce: string; message: string; error?: string; annotation?: {png: string; width: number; height: number}} | null>(null);

export function getOwnerQuestion() {
  return _ownerQuestion;
}

export function replyToOwnerQuestion(answer: string | null) {
  if (_ownerQuestion) send({type: "owner_question_reply", nonce: _ownerQuestion.nonce, answer});
}

export function getSideQuestions() {
  return {
    entries: _sideEntries,
    status: _sideStatus,
    visible: _sideVisible,
    running: _sideRunning,
  };
}

export function closeSideQuestions() {
  _sideVisible = false;
}

/** Whether the LLM is currently generating. */
let _thinking: boolean = $state(false);

/** Current partial assistant text being streamed. */


/** Pending file and image attachments. */
let _pendingAttachments: ChatAttachment[] = $state([]);

/** Current todo list items. */
let _todoItems: TodoItem[] = $state([]);

/** Whether a vision request is in progress. */
let _visionActive: boolean = $state(false);

/** Whether the user just toggled bumpers (suppresses initial status message). */
let _bumpersTogglePending = false;

const TODO_TOOLS = new Set(["todo", "todo_list", "todo_update"]);

/** Get all chat messages. */
export function getMessages(): ChatMessage[] {
  return _messages;
}

export function getSentinelMode(): boolean {
  return _sentinelMode;
}

/** Get active tool calls. */
export function getToolCalls(): ToolCall[] {
  return live.tools;
}

/** Get whether the LLM is currently generating. */
export function getThinking(): boolean {
  return _thinking;
}

/** Get current partial assistant text being streamed. */
export function getPartialText(): string {
  return live.partial;
}

/** Get pending attachments. */
export function getPendingAttachments(): ChatAttachment[] {
  return _pendingAttachments;
}

/** Get current todo list items. */
export function getTodoItems(): TodoItem[] {
  return _todoItems;
}

/** Get whether a vision request is in progress. */
export function getVisionActive(): boolean {
  return _visionActive;
}

interface OwnerTurn {
  selectedOutput:string;
  content: MessageContent;
  text: string;
}

let turnInFlight = false;
let activeUserId: string | undefined;
let activeTurn: OwnerTurn | undefined;
let activeFailure = false;
let stopping = false;
let clearing = false;

const transientQueue: (OwnerTurn & { id: string })[] = $state([]);
const pendingInputs = chatPromptQueue("owner");
let queueDispatch = $state<string>();
let requestInFlight: string | undefined;
let prioritizedTransient: string | undefined;
let queueGeneration = $state(0);
export function getOwnerQueueLength() {
  return transientQueue.length + (_sentinelMode ? 0 : pendingInputs.items.filter(item => item.id !== queueDispatch).length);
}
export function ownerPromptQueue() {
  return {
    binding: queueGeneration,
    items: [...(_sentinelMode ? [] : pendingInputs.items.filter((item) => item.id !== queueDispatch)), ...listTransientPrompts(transientQueue)],
    async edit(item: QueuedPrompt<QueuedChatInput>, change: PromptEdit) {
      if (transientQueue.some(({ id }) => id === item.id)) {
        editTransientPrompt(transientQueue, item, change, (existing, content) => ({
          ...existing, content, text: extractText(content),
        }));
      } else await pendingInputs.edit(item, change);
    },
    async sendNow(item: QueuedPrompt<QueuedChatInput>) {
      if (!isConnected() || clearing) throw Error("Reconnect to send queued prompts.");
      const generation = queueGeneration;
      const expectedTurn = requestInFlight;
      try {
        const transient = promoteTransientPrompt(transientQueue, item.id);
        const expectedPrompt = transient ? undefined : await pendingInputs.promote(item);
        if (transient) prioritizedTransient = item.id;
        if (generation !== queueGeneration || !isConnected()) return;
        if (expectedTurn && turnInFlight && requestInFlight === expectedTurn && !stopping) {
          send({ type: "cancel", expectedTurn, expectedPrompt });
        }
      } finally {
        if (generation === queueGeneration) dispatchNextTurn();
      }
    },
    setEditing(value: boolean) {
      pendingInputs.setEditing(value);
      if (!value) dispatchNextTurn();
    },
  };
}
export function getWaitingForModel() { return live.waitingForModel; }

function transmitTurn(turn: OwnerTurn, queueId?: string) {
  turnInFlight = true;
  requestInFlight = crypto.randomUUID();
  queueDispatch = queueId;
  activeTurn = queueId || _sentinelMode || /^\/sentinel(?:\s|$)/.test(turn.text.trim()) ? undefined : turn;
  activeFailure = false;
  _thinking = true;
  activeUserId = genId();
  _messages.push({ id: activeUserId, role: "user", text: turn.text, attachments: chatAttachments(turn.content), timestamp: Date.now() });
  send({ type: "message", content: turn.content, supportsOwnerQuestions: true, streamReplies: true, selectedOutput:turn.selectedOutput, queueId, requestId: requestInFlight });
}

function dispatchNextTurn() {
  if (!isConnected() || turnInFlight || queueDispatch || stopping || clearing || pendingInputs.busy) return;
  if (prioritizedTransient) {
    const selected = transientQueue[0]?.id === prioritizedTransient && transientQueue.shift();
    prioritizedTransient = undefined;
    if (selected) {
      transmitTurn(selected);
      return;
    }
  }
  const saved = !_sentinelMode ? pendingInputs.items[0] : undefined;
  if (saved) {
    const next = pendingInputs.next;
    if (next) transmitTurn({ ...next.value, text: extractText(next.value.content) }, next.id);
    return;
  }
  const transient = transientQueue.shift();
  if (transient) transmitTurn(transient);
}

function submitInput(content: MessageContent) {
  const turn = { content, selectedOutput: chatCanvas("owner").activeId, text: extractText(content) };
  const command = /^\/sentinel(?:\s|$)/.test(turn.text.trim());
  const value = { content, selectedOutput: turn.selectedOutput };
  const retryWrite = pendingInputs.hasFailedWrite(value);
  const busy = turnInFlight || stopping || clearing || pendingInputs.busy || getOwnerQueueLength() || retryWrite;
  if (!turnInFlight && !stopping && !clearing) pendingInputs.resume();
  if (!busy) { transmitTurn(turn); return; }
  if (clearing || _sentinelMode || command || !pendingInputs.supported || transientQueue.length) {
    transientQueue.push({ ...turn, id: crypto.randomUUID() });
    dispatchNextTurn();
    return;
  }
  const generation = queueGeneration;
  void pendingInputs.add(value).catch(error => {
    if (generation === queueGeneration) {
      _messages.push({ id: genId(), role: "error", text: String(error), timestamp: Date.now() });
      restoreChatDraft(OWNER_CHAT, content);
    }
  }).finally(dispatchNextTurn);
}

function refreshOwnerQueue(attempted?: string, userId?: string, reportRetained = false) {
  if (!pendingInputs.supported || _sentinelMode) { dispatchNextTurn(); return; }
  void pendingInputs.refresh(attempted).then(retained => {
    if (retained && userId) _messages = _messages.filter(message => message.id !== userId || !!message.messageId);
    if (retained && reportRetained) _messages.push({
      id: genId(), role: "error", text: "The queued message could not be sent.", timestamp: Date.now(),
    });
  }).catch(error => {
    if (isConnected() && !clearing && !_sentinelMode) {
      _messages.push({ id: genId(), role: "error", text: String(error), timestamp: Date.now() });
    }
  }).finally(dispatchNextTurn);
}

/** Send a user message. */
export function sendMessage(text: string,pasted=false,clipboardTicket?:string): void {
  if(pasted){const content=markClipboardText(buildChatContent(text,_pendingAttachments),clipboardTicket);_pendingAttachments=[];submitInput(content);return;}
  if (!text.trim() && _pendingAttachments.length === 0) return;

  const trimmed = text.trim();
  const action = chatAction(trimmed);
  if (action) { showChatAction(action); return; }
  const destination = chatDestination(trimmed);
  if (destination) { navigateTo(destination); return; }
  if (/^\/btw(?:\s|$)/.test(trimmed)) {
    if (!_sideRunning && /^\/btw\s+--(?:worker|session)(?:\s|$)/.test(trimmed)) _sideEntries = [];
    _sideVisible = true;
    if (trimmed === "/btw cancel") send({ type: "side_cancel" });
    else send({ type: "message", content: trimmed });
    return;
  }
  if (/^\/sentinel\s+case\s+\S/.test(trimmed)) {
    _sideEntries = [];
    _sideStatus = "";
    _sideVisible = false;
    _sideRunning = false;
  }

  if (trimmed === "/clear" || trimmed === "/reset") {
    if (clearing) return;
    if (pendingInputs.supported) {
      clearing = true;
      transientQueue.length = 0;
    } else clearChat();
    send({ type: "clear" });
    return;
  }

  if (_sentinelMode && (trimmed === "/bumpers" || trimmed === "/compact")) {
    _messages.push({
      id: genId(),
      role: "error",
      text: "Exit Sentinel mode to use normal chat controls.",
      timestamp: Date.now(),
    });
    return;
  }

  if (trimmed === "/bumpers") {
    _bumpersTogglePending = true;
    send({ type: "bumpers" });
    return;
  }

  if (trimmed === "/compact") {
    send({ type: "compact" });
    return;
  }

  const content = buildChatContent(text, /^\/sentinel(?:\s|$)/.test(trimmed) ? [] : _pendingAttachments);
  if (typeof content !== "string") _pendingAttachments = [];
  submitInput(content);
}

/** Cancel the current generation. */
export function cancelGeneration(): void {
  if (turnInFlight) stopping = true;
  send({ type: "cancel" });
}

/** Clear all chat state. */
export function clearChat(keepQueuedMessages = false): void {
  if (!keepQueuedMessages) {
    transientQueue.length = 0;
  }
  live.waitingForModel = false;
  _ownerQuestion = null;
  _sideEntries = [];
  _sideStatus = "";
  _sideVisible = false;
  _sideRunning = false;
  _sentinelMode = false;
  _pendingAttachments = [];
  _messages = [];
  live.tools = [];
  _thinking = false;
  live.partial = "";
  _todoItems = [];
  _visionActive = false;
  _bumpersTogglePending = false;
}

/** Replace the draft attachments. */
export function setPendingAttachments(attachments: readonly ChatAttachment[]): void {
  _pendingAttachments = [...attachments];
}

/** Extract todo items from tool args/result. */
function extractTodos(
  name: string,
  args: string,
  result?: string,
): TodoItem[] {
  const source = result ?? args;
  try {
    const parsed = JSON.parse(source);
    if (Array.isArray(parsed)) {
      return parsed.map((item: { text?: string; status?: string }) => ({
        text: item.text ?? String(item),
        status: (item.status as TodoItem["status"]) ?? "pending",
      }));
    }
    if (parsed.items && Array.isArray(parsed.items)) {
      return parsed.items.map((item: { text?: string; status?: string }) => ({
        text: item.text ?? String(item),
        status: (item.status as TodoItem["status"]) ?? "pending",
      }));
    }
  } catch {
    // Not JSON, ignore
  }
  void name;
  return [];
}

export function replaceOwnerTranscript(entries: readonly ChatHistoryWireEntry[]) {
  if (_sentinelMode) return;
  const prior = new Map(_messages.filter(m => m.messageId).map(m => [m.messageId, m]));
  _messages = entries.map(entry => ({
    ...entry, id: prior.get(entry.messageId)?.id ?? entry.messageId ?? genId(),
    toolCalls: prior.get(entry.messageId)?.toolCalls,
  }));
  _todoItems = [];
}

/** Hydrate messages from server-sent chat history on reconnect. */
function hydrateChatHistory(
  messages: readonly ChatHistoryWireEntry[],
): void {
  // Only hydrate if the client has no messages (fresh page load)
  const populated = _messages.length > 0;
  for (const entry of messages) {
    if (populated && (!entry.triggerSource || _messages.some(message => message.id === entry.messageId))) continue;
    const role = entry.role as ChatMessage["role"];
    if (role !== "user" && role !== "assistant") continue;
    _messages.push({
      id: entry.messageId ?? genId(),
      messageId: entry.messageId,
      feedbackId: entry.feedbackId,
      triggerSource: entry.triggerSource,
      toolProgress: entry.toolProgress,
      role,
      text: entry.text,
      generatedImageId: entry.generatedImageId,
      attachments: entry.attachments,
      fileChanges: entry.fileChanges,
      taint: entry.taint as ClassificationLevel | undefined,
      timestamp: entry.timestamp,
    });
  }
}

/** Handle inbound chat events. */
function handleMessage(msg: Record<string, unknown>): void {
  const type = msg.type as string;

  const handled = applyChatProgress(live, msg, _messages, entry => {
    _messages.push({ ...entry, id: entry.messageId ?? genId() });
  }, { stream: _thinking });
  if (handled) {
    if (type === "llm_start") _thinking = true;
    if (type === "tool_result" && typeof msg.name === "string" && TODO_TOOLS.has(msg.name)) {
      const todos = extractTodos(msg.name, "", msg.result as string);
      if (todos.length) _todoItems = todos;
    }
    return;
  }

  switch (type) {
    case "connected":
      pendingInputs.advertise(msg.promptQueue === true);
      refreshOwnerQueue();
      break;
    case "cleared": {
      const attachments = _pendingAttachments;
      pendingInputs.invalidate(true);
      queueGeneration++;
      queueDispatch = undefined;
      clearing = false;
      clearChat(true);
      _pendingAttachments = attachments;
      refreshOwnerQueue();
      break;
    }
    case "clear_error":
      clearing = false;
      _messages.push({ id: genId(), role: "error", text: String(msg.message), timestamp: Date.now() });
      refreshOwnerQueue();
      break;
    case "compact_complete": {
      const before = Number(msg.messagesBefore);
      const after = Number(msg.messagesAfter);
      _messages.push({
        id: genId(), role: "assistant", timestamp: Date.now(),
        text: before > after ? `Compacted ${before} messages into ${after}.` : "The conversation is already compact.",
      });
      break;
    }
    case "connection_setup":
      _thinking = false;
      showChatAction({ view: "connect", value: typeof msg.provider === "string" ? msg.provider : undefined });
      break;
    case "owner_question":
      _ownerQuestion = {nonce: String(msg.nonce), message: String(msg.message),
        annotation: msg.annotation as {png:string; width:number; height:number} | undefined};
      break;
    case "owner_question_invalid":
      if (_ownerQuestion && _ownerQuestion.nonce === msg.nonce) _ownerQuestion.error = String(msg.message);
      break;
    case "owner_question_closed":
      if (_ownerQuestion?.nonce === msg.nonce) _ownerQuestion = null;
      break;
    case "side_started":
      _sideVisible = true;
      _sideRunning = true;
      _sideStatus = "Side question running…";
      break;
    case "side_answer":
      _sideVisible = true;
      _sideEntries = [..._sideEntries, msg.entry as SideEntry].slice(-30);
      _sideRunning = false;
      _sideStatus = "";
      break;
    case "side_history":
      _sideVisible = true;
      _sideEntries = (msg.entries as SideEntry[]).slice(-30);
      _sideStatus = _sideEntries.length ? "" : "No side questions in this session.";
      break;
    case "side_error":
    case "side_cancelled":
      _sideVisible = true;
      _sideRunning = false;
      _sideStatus = type === "side_cancelled" ? "Side question cancelled." : String(msg.message);
      break;
    case "sentinel_mode":
      if (_sentinelMode && msg.active !== true) transientQueue.length = 0;
      clearChat(true);
      _sentinelMode = msg.active === true;
      pendingInputs.invalidate();
      if (!_sentinelMode) refreshOwnerQueue();
      break;

    case "trigger_context_added": {
      const entry = msg.entry as ChatHistoryWireEntry;
      if (entry.triggerSource) hydrateChatHistory([entry]);
      break;
    }
    case "chat_history": {
      const messages = (msg.messages ?? msg.entries) as ChatHistoryWireEntry[];
      if (Array.isArray(messages)) {
        if (!turnInFlight && _messages.some(message => message.messageId)) replaceOwnerTranscript(messages);
        else hydrateChatHistory(messages);
      }
      break;
    }

    case "queued_interrupt":
      if (turnInFlight && msg.requestId === requestInFlight) stopping = true;
      break;

    case "turn_end": {
      const attempted = queueDispatch;
      const userId = activeUserId;
      const reportRetained = !activeFailure && !stopping;
      if (activeTurn && activeFailure && !clearing) {
        restoreChatDraft(OWNER_CHAT, activeTurn.content);
        _messages = _messages.filter(message => message.id !== userId);
      }
      activeTurn = undefined;
      activeUserId = undefined;
      queueDispatch = undefined;
      requestInFlight = undefined;
      turnInFlight = false;
      stopping = false;
      live.waitingForModel = false;
      _thinking = false;
      live.partial = "";
      if (attempted && !clearing) refreshOwnerQueue(attempted, userId, reportRetained);
      else dispatchNextTurn();
      break;
    }

    case "chat_message_saved": {
      if (msg.role === "user") activeTurn = undefined;
      const message = msg.role === "user" ? _messages.find(item => item.id === activeUserId) : _messages.at(-1);
      if (message && message.role === msg.role && !message.messageId && typeof msg.messageId === "string") {
        message.messageId = msg.messageId;
        if (typeof msg.feedbackId === "string") message.feedbackId = msg.feedbackId;
      }
      break;
    }
    case "response": {
      const text = msg.text as string;
      _thinking = false;
      live.partial = "";
      // Preserve tool calls from this turn on the message
      const turnTools = live.tools.length > 0 ? [...live.tools] : undefined;
      _messages.push({
        id: genId(),
        role: "assistant",
        messageId: typeof msg.messageId === "string" ? msg.messageId : undefined,
        feedbackId: typeof msg.feedbackId === "string" ? msg.feedbackId : undefined,
        text,
        taint: msg.taint as ClassificationLevel | undefined,
        timestamp: Date.now(),
        toolCalls: turnTools,
        generatedImageId: typeof msg.generatedImageId === "string" ? msg.generatedImageId : undefined,
      });
      // Reset tool calls for next turn
      live.tools = [];
      break;
    }

    case "vision_start":
      _visionActive = true;
      break;

    case "vision_complete":
      _visionActive = false;
      break;

    case "cancelled": {
      _thinking = false;
      live.partial = "";
      // Fold pending tool calls into a status message so they don't linger
      if (live.tools.length > 0) {
        _messages.push({
          id: genId(),
          role: "assistant",
          text: "Generation cancelled.",
          timestamp: Date.now(),
          toolCalls: [...live.tools],
        });
        live.tools = [];
      }
      break;
    }

    case "bumpers_status": {
      if (!_bumpersTogglePending) break;
      _bumpersTogglePending = false;
      const enabled = msg.enabled as boolean;
      _messages.push({
        id: genId(),
        role: "assistant",
        text: enabled
          ? "Bumpers **enabled** — tool calls that would escalate taint will be blocked."
          : "Bumpers **disabled** — taint will escalate freely.",
        timestamp: Date.now(),
      });
      break;
    }

    case "error": {
      if (turnInFlight) activeFailure = true;
      _thinking = false;
      _bumpersTogglePending = false;
      live.partial = "";
      const errorTools = live.tools.length > 0 ? [...live.tools] : undefined;
      _messages.push({
        id: genId(),
        role: "error",
        text: msg.message as string,
        timestamp: Date.now(),
        toolCalls: errorTools,
      });
      live.tools = [];
      break;
    }
  }
}

onTopic("chat", handleMessage);

/** Reset thinking and pending flags when the WebSocket disconnects. */
function handleShellMessage(msg: Record<string, unknown>): void {
  if (msg.type === "ws_disconnected") {
    pendingInputs.advertise(false);
    clearing = false;
    stopping = false;
    if (activeTurn && !_sentinelMode) restoreChatDraft(OWNER_CHAT, activeTurn.content);
    activeTurn = undefined;
    queueDispatch = undefined;
    activeUserId = undefined;
    turnInFlight = false;
    live.waitingForModel = false;
    const unsent = transientQueue.splice(0);
    if (unsent.length && !_sentinelMode) {
      _messages.push({ id: genId(), role: "error", text: "Connection lost. Queued messages were not sent.", timestamp: Date.now() });
      for (const turn of unsent.toReversed()) restoreChatDraft(OWNER_CHAT, turn.content);
    }
    _ownerQuestion = null;
    if (_sentinelMode) clearChat();
    _thinking = false;
    live.partial = "";
    _bumpersTogglePending = false;
  }
}

onTopic("shell", handleShellMessage);
