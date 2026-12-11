/**
 * Message submission and enter key dispatch for the CLI chat REPL.
 *
 * Handles building multimodal message content, clipboard image paste,
 * echo/history recording, and slash command dispatch on enter.
 *
 * @module
 */

import type { QueuedPrompt } from "../../core/conversation/prompt_queue.ts";
import { chatCommandName } from "../../core/chat_command.ts";
import type { Logger } from "../../core/logger/logger.ts";
import type { TriggerFishConfig } from "../../core/config.ts";
import type { ToolDisplayMode } from "../../cli/chat/chat_ui.ts";
import { formatError } from "../../cli/chat/chat_ui.ts";
import type { ScreenManager } from "../../cli/terminal/screen.ts";
import { taintColor } from "../../cli/terminal/screen.ts";
import { attachmentBytes, buildChatContent, chatMessageText, editChatText, imageBlock, parseChatContent, MAX_CHAT_ATTACHMENTS, MAX_IMAGE_BYTES } from "../../core/image/content.ts";
import type {
  ImageContentBlock,
  MessageContent,
} from "../../core/image/content.ts";
import { readClipboardImage } from "../../tools/image/clipboard.ts";
import type { ClipboardImage } from "../../tools/image/clipboard.ts";
import { saveInputHistory } from "../../cli/chat/history.ts";
import type { ChatReplDeps } from "./chat_ws_types.ts";
import {
  dispatchSlashCommand,
  isApprovalInboxCommand,
} from "./chat_commands.ts";
import type { LineEditor } from "../../cli/terminal/terminal.ts";
import type { CliCodeSkillSelection } from "./code_session.ts";
import type { PromptSkillReference } from "../../core/conversation/skill_activation.ts";

/** Mutable state for the interactive chat REPL keypress loop. */
export interface ChatReplState {
  editor: LineEditor;
  displayMode: ToolDisplayMode;
  stashedInput: string;
  stashedPastedText?: boolean;
  pendingImages: ImageContentBlock[];
  lastCtrlCTime: number;
  isPasting: boolean;
  pasteBuffer?: string;
  clipboardTicket?: string;
  pastedText?: boolean;
  inputHistory: import("../../cli/chat/history.ts").InputHistory;
  /** Pending `@` completion in a Code conversation. */
  codeMention?: CodeMentionCompletion;
  codeSkills?: CliCodeSkillSelection;
}

/** One debounced `@` completion, bound to the scope, text, and caret it read. */
export type CodeMentionChoice =
  | { readonly kind: "file"; readonly text: string }
  | { readonly kind: "agent"; readonly text: string }
  | { readonly kind: "skill"; readonly text: string; readonly reference: PromptSkillReference };

export interface CodeMentionCompletion {
  readonly key: string;
  readonly controller: AbortController;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Ghost suffix this completion placed in the editor, once applied. */
  suggestion?: string;
  choices?: readonly CodeMentionChoice[];
  index?: number;
  selecting?: boolean;
  status?: boolean;
}

/** Options for handling the enter keypress. */
export interface EnterKeypressOpts {
  readonly config: TriggerFishConfig;
  readonly messageQueue: QueuedPrompt<MessageContent>[];
  readonly historyFilePath: string;
}

/** Send the prepared message to the daemon. */
export function submitChatMessage(
  content: MessageContent,
  deps: ChatReplDeps,
): boolean {
  const { ws, screen, state, log } = deps;
  try {
    if (ws.readyState !== WebSocket.OPEN) throw new Error("Socket closed");
    ws.send(JSON.stringify({ type: "message", content, supportsOwnerQuestions: true }));
    state.isProcessing = true;
    return true;
  } catch (err: unknown) {
    log.debug("WebSocket send failed: connection closed", { error: err });
    screen.writeOutput(formatError("Lost connection to daemon"));
    state.isProcessing = false;
    screen.writeOutput("");
    screen.redrawInput(deps.getEditor());
    return false;
  }
}

/**
 * Handle Ctrl+V clipboard image paste.
 *
 * Reads an image from the OS clipboard and appends it to the pending
 * images list. Shows a status message indicating success or failure.
 */
export async function applyClipboardPaste(
  pendingImages: ImageContentBlock[],
  screen: ScreenManager,
  log: Logger,
): Promise<ImageContentBlock[]> {
  const clipResult = await readClipboardImage();
  if (clipResult.ok) {
    return appendClipboardImage(pendingImages, clipResult.value, {
      screen,
      log,
    });
  }
  log.warn("Clipboard image read failed", {
    operation: "applyClipboardPaste",
    error: clipResult.error,
  });
  flashClipboardStatus(screen, clipResult.error);
  return pendingImages;
}

/** Screen and logger used to report clipboard paste outcomes. */
interface ClipboardPasteReporter {
  readonly screen: ScreenManager;
  readonly log: Logger;
}

/** Show a clipboard paste status message that clears after three seconds. */
function flashClipboardStatus(screen: ScreenManager, message: string): void {
  screen.setStatus(message);
  setTimeout(() => screen.clearStatus(), 3000);
}

/** Whether adding the clipboard bytes would exceed per-message attachment limits. */
function exceedsAttachmentLimits(
  pendingImages: readonly ImageContentBlock[],
  byteLength: number,
): boolean {
  return pendingImages.length >= MAX_CHAT_ATTACHMENTS ||
    pendingImages.reduce(
        (total, image) => total + attachmentBytes(image),
        byteLength,
      ) > MAX_IMAGE_BYTES;
}

/** Validate a clipboard image and append it to the pending images. */
function appendClipboardImage(
  pendingImages: ImageContentBlock[],
  image: ClipboardImage,
  { screen, log }: ClipboardPasteReporter,
): ImageContentBlock[] {
  if (exceedsAttachmentLimits(pendingImages, image.data.length)) {
    flashClipboardStatus(
      screen,
      "Attach up to 16 files totaling 10 MB per message.",
    );
    return pendingImages;
  }
  const imgResult = imageBlock(image.data, image.mimeType);
  if (!imgResult.ok) {
    log.warn("Clipboard image rejected: exceeds size limit", {
      operation: "applyClipboardPaste",
      byteLength: image.data.length,
      limitBytes: MAX_IMAGE_BYTES,
    });
    flashClipboardStatus(screen, imgResult.error);
    return pendingImages;
  }
  const sizeKb = (image.data.length / 1024).toFixed(1);
  flashClipboardStatus(
    screen,
    "Image pasted (" + image.mimeType + ", " + sizeKb +
      "KB) \u2014 will send with next message",
  );
  return [...pendingImages, { ...imgResult.value, origin: "clipboard" }];
}

/** Echo the submitted text into the output region with taint coloring. */
export function echoSubmittedText(
  text: string,
  screen: ScreenManager,
): void {
  const displayText = text.includes("\n")
    ? text.split("\n").join("\n  \x1b[2m\xb7\x1b[0m ")
    : text;
  screen.writeOutput(
    "  " + taintColor(screen.getTaint()) + "\x1b[1m\u276f\x1b[0m " +
      displayText,
  );
  screen.writeOutput("");
}

/** Record text in input history and persist to disk. */
export function recordInputHistory(
  rs: ChatReplState,
  text: string,
  historyFilePath: string,
  log: Logger,
): void {
  rs.inputHistory = rs.inputHistory.push(text);
  rs.inputHistory = rs.inputHistory.resetNavigation();
  saveInputHistory(historyFilePath, rs.inputHistory).catch(
    (err: unknown) => {
      log.debug("Input history save failed", { error: err });
    },
  );
}

/** Result of handling the enter keypress. */
export interface EnterKeypressResult {
  readonly shouldExit: boolean;
}

/** Handle the enter keypress: echo, history, slash commands, or send message. */
export function respondToEnterKeypress(
  rs: ChatReplState,
  deps: ChatReplDeps,
  opts: EnterKeypressOpts,
  content?: MessageContent,
): EnterKeypressResult {
  const text = rs.editor.text.trim();
  if (!text && !rs.pendingImages.length) return { shouldExit: false };
  if (deps.state.intakeNonce) {
    return sendIntakeDecision(rs, text, deps);
  }
  if ((typeof content === "string" || (content === undefined && !rs.pendingImages.length)) && /^\/answer(?:\s|$)/.test(text)) {
    const answer = text.slice(7).trim();
    const nonce = deps.state.ownerQuestionNonce;
    if (nonce && answer) {
      deps.ws.send(
        JSON.stringify({ type: "owner_question_reply", nonce, answer }),
      );
    } else {deps.screen.writeOutput(
        nonce ? "Use /answer REPLY." : "There is no pending agent question.",
      );}
    rs.editor = rs.editor.clear();
    deps.screen.redrawInput(rs.editor);
    return { shouldExit: false };
  }

  if (/^\/queue(?:\s|$)/.test(text) && !rs.pendingImages.length) {
    if (editQueuedMessage(text.slice(6).trim(), opts.messageQueue, deps.screen, content)) {
      rs.editor = rs.editor.clear();
      deps.screen.redrawInput(rs.editor);
    }
    return { shouldExit: false };
  }
  const message = content ?? buildChatContent(text, rs.pendingImages);
  echoSubmittedText(chatMessageText(message), deps.screen);
  if (text && typeof message === "string") recordInputHistory(rs, text, opts.historyFilePath, deps.log);

  rs.editor = rs.editor.clear();
  deps.screen.redrawInput(rs.editor);
  rs.stashedInput = "";

  if (
    !deps.state.isProcessing || /^\/btw(?:\s|$)/.test(text) ||
    isApprovalInboxCommand(text)
  ) {
    return dispatchEnterIdleMode(rs, text, deps, opts.config, message);
  }
  opts.messageQueue.push({ id: crypto.randomUUID(), value: message });
  rs.pendingImages = [];
  deps.screen.writeOutput(
    "  \x1b[2m(queued \u2014 will send after current response)\x1b[0m",
  );
  return { shouldExit: false };
}

function editQueuedMessage(
  args: string,
  queue: QueuedPrompt<MessageContent>[],
  screen: ScreenManager,
  content?: MessageContent,
): boolean {
  if (!args) {
    if (!queue.length) screen.writeOutput("The prompt queue is empty.");
    for (const { id, value } of queue) {
      const summary = chatMessageText(value).split("\n", 1)[0].replace(/[\p{Cc}\p{Cf}]/gu, "");
      screen.writeOutput(id + "  " + summary);
    }
    return true;
  }
  const match = /^(\S+)[ \t]+([\s\S]+)$/.exec(args);
  const index = queue.findIndex(({ id }) => id === match?.[1]);
  if (!match || index < 0 || chatCommandName(match[2])) {
    screen.writeOutput("Use /queue ID followed by the replacement message.");
    return false;
  }
  const item = queue[index];
  const clipboard = Array.isArray(content) && content.some((block) =>
    block.type === "text" && block.origin === "clipboard"
  );
  const value = parseChatContent(editChatText(item.value, match[2], clipboard));
  if (!value) {
    screen.writeOutput("Enter a valid queued message.");
    return false;
  }
  queue[index] = { ...item, value };
  screen.writeOutput("Queued message updated.");
  return true;
}

/** Reply to a pending input-classification prompt with the typed decision. */
function sendIntakeDecision(
  rs: ChatReplState,
  text: string,
  deps: ChatReplDeps,
): EnterKeypressResult {
  const match = /^(ok|cancel|ignore classification)( remember)?$/i.exec(text);
  if (!match) {
    deps.screen.writeOutput("Enter OK, Cancel, or Ignore Classification.");
    return { shouldExit: false };
  }
  deps.ws.send(JSON.stringify({
    type: "input_decision",
    nonce: deps.state.intakeNonce,
    choice: match[1].toLowerCase().split(" ")[0],
    remember: !!match[2],
  }));
  delete deps.state.intakeNonce;
  rs.editor = rs.editor.clear();
  deps.screen.redrawInput(rs.editor);
  return { shouldExit: false };
}

/** Dispatch slash commands or send a chat message in idle mode. */
export function dispatchEnterIdleMode(
  rs: ChatReplState,
  text: string,
  deps: ChatReplDeps,
  config: TriggerFishConfig,
  content: MessageContent,
): EnterKeypressResult {
  const cmd = dispatchSlashCommand(typeof content === "string" ? text : "", deps, {
    config,
    displayMode: rs.displayMode,
  });
  if (cmd.shouldExit) {
    deps.screen.writeOutput("  Goodbye.");
    return { shouldExit: true };
  }
  if (cmd.newDisplayMode !== undefined) {
    rs.displayMode = cmd.newDisplayMode;
  }
  if (!cmd.handled && submitChatMessage(content, deps)) {
    if (typeof content !== "string") rs.pendingImages = [];
  }
  return { shouldExit: false };
}

/** @deprecated Use applyClipboardPaste instead */
export const handleClipboardPaste = applyClipboardPaste;

/** @deprecated Use respondToEnterKeypress instead */
export const handleEnterKeypress = respondToEnterKeypress;
