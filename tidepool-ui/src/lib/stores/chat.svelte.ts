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
import { onTopic, send } from "./websocket.svelte.js";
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
let _toolCalls: ToolCall[] = $state([]);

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
let _partialText: string = $state("");

/** Pending file and image attachments. */
let _pendingAttachments: ChatAttachment[] = $state([]);

/** Current todo list items. */
let _todoItems: TodoItem[] = $state([]);

/** Whether a vision request is in progress. */
let _visionActive: boolean = $state(false);

/** Whether the user just toggled bumpers (suppresses initial status message). */
let _bumpersTogglePending = false;

const WEB_TOOLS = new Set([
  "web_search",
  "web_fetch",
  "brave_search",
  "google_search",
]);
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
  return _toolCalls;
}

/** Get whether the LLM is currently generating. */
export function getThinking(): boolean {
  return _thinking;
}

/** Get current partial assistant text being streamed. */
export function getPartialText(): string {
  return _partialText;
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
let waitingForModel = $state(false);
const queue: OwnerTurn[] = $state([]);
export function getOwnerQueueLength() { return queue.length; }
export function getWaitingForModel() { return waitingForModel; }

function dispatchNextTurn(): void {
  if (turnInFlight) return;
  const turn = queue.shift();
  if (!turn) return;
  turnInFlight = true;
  _thinking = true;
  activeUserId = genId();
  _messages.push({ id: activeUserId, role: "user", text: turn.text, attachments: chatAttachments(turn.content), timestamp: Date.now() });
  send({ type: "message", content: turn.content, supportsOwnerQuestions: true, streamReplies: true, selectedOutput:turn.selectedOutput });
}

/** Send a user message. */
export function sendMessage(text: string,pasted=false,clipboardTicket?:string): void {
  if(pasted){const content=markClipboardText(buildChatContent(text,_pendingAttachments),clipboardTicket);_pendingAttachments=[];queue.push({content,selectedOutput:chatCanvas("owner").activeId,text:extractText(content)});dispatchNextTurn();return;}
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
    clearChat();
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
  queue.push({ content, selectedOutput:chatCanvas("owner").activeId, text: extractText(content) });
  dispatchNextTurn();
}

/** Cancel the current generation. */
export function cancelGeneration(): void {
  send({ type: "cancel" });
}

/** Clear all chat state. */
export function clearChat(keepQueuedMessages = false): void {
  if (!keepQueuedMessages) queue.length = 0;
  waitingForModel = false;
  _ownerQuestion = null;
  _sideEntries = [];
  _sideStatus = "";
  _sideVisible = false;
  _sideRunning = false;
  _sentinelMode = false;
  _pendingAttachments = [];
  _messages = [];
  _toolCalls = [];
  _thinking = false;
  _partialText = "";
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

  switch (type) {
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
      clearChat(true);
      _sentinelMode = msg.active === true;
      break;

    case "tool_progress":
    case "reviewed_draft": {
      const entry = msg.entry as ChatHistoryWireEntry;
      if (type === "tool_progress") {
        _partialText = "";
        if (_messages.some((message) => message.messageId === entry.messageId)) break;
      }
      _messages.push({
        ...entry,
        id: entry.messageId ?? genId(),
        toolCalls: _toolCalls,
      });
      _toolCalls = [];
      break;
    }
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

    case "llm_start":
      waitingForModel = true;
      _thinking = true;
      _partialText = "";
      break;
    case "response_chunk":
      if (_thinking && typeof msg.text === "string") _partialText += msg.text;
      break;
    case "llm_complete":
      waitingForModel = false;
      break;
    case "turn_end":
      activeUserId = undefined;
      turnInFlight = false;
      waitingForModel = false;
      _thinking = false;
      _partialText = "";
      dispatchNextTurn();
      break;

    case "tool_call": {
      _partialText = "";
      const name = msg.name as string;
      const args =
        typeof msg.args === "string"
          ? msg.args
          : JSON.stringify(msg.args ?? {});
      _toolCalls.push({
        id: genId(),
        name,
        args,
        state: "running",
        isWeb: WEB_TOOLS.has(name),
      });
      break;
    }

    case "tool_result": {
      const name = msg.name as string;
      const result = msg.result as string;
      const idx = _toolCalls.findLastIndex(
        (t) => t.name === name && t.state === "running",
      );
      if (idx >= 0) {
        _toolCalls[idx].state = msg.blocked === true ? "error" : "done";
        _toolCalls[idx].result = result;
      }

      if (TODO_TOOLS.has(name)) {
        const todos = extractTodos(name, "", result);
        if (todos.length > 0) {
          _todoItems = todos;
        }
      }
      break;
    }

    case "chat_message_saved": {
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
      _partialText = "";
      // Preserve tool calls from this turn on the message
      const turnTools = _toolCalls.length > 0 ? [..._toolCalls] : undefined;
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
      _toolCalls = [];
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
      _partialText = "";
      // Fold pending tool calls into a status message so they don't linger
      if (_toolCalls.length > 0) {
        _messages.push({
          id: genId(),
          role: "assistant",
          text: "Generation cancelled.",
          timestamp: Date.now(),
          toolCalls: [..._toolCalls],
        });
        _toolCalls = [];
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
      _thinking = false;
      _bumpersTogglePending = false;
      _partialText = "";
      const errorTools = _toolCalls.length > 0 ? [..._toolCalls] : undefined;
      _messages.push({
        id: genId(),
        role: "error",
        text: msg.message as string,
        timestamp: Date.now(),
        toolCalls: errorTools,
      });
      _toolCalls = [];
      break;
    }
  }
}

onTopic("chat", handleMessage);

/** Reset thinking and pending flags when the WebSocket disconnects. */
function handleShellMessage(msg: Record<string, unknown>): void {
  if (msg.type === "ws_disconnected") {
    activeUserId = undefined;
    turnInFlight = false;
    waitingForModel = false;
    const unsent = queue.splice(0);
    if (unsent.length && !_sentinelMode) {
      _messages.push({ id: genId(), role: "error", text: "Connection lost. Queued messages were not sent.", timestamp: Date.now() });
      for (const turn of unsent) _messages.push({ id: genId(), role: "user", text: turn.text, attachments: chatAttachments(turn.content), timestamp: Date.now() });
    }
    _ownerQuestion = null;
    if (_sentinelMode) clearChat();
    _thinking = false;
    _partialText = "";
    _bumpersTogglePending = false;
  }
}

onTopic("shell", handleShellMessage);
