/**
 * Keypress routing and interrupt handling for the CLI chat REPL.
 *
 * Routes individual keypresses to the appropriate handler (editing,
 * history, clipboard, mode toggle, etc.) and manages interrupt signals
 * (ESC, Ctrl+C, SIGINT, SIGWINCH).
 *
 * @module
 */

import type { QueuedPrompt } from "../../core/conversation/prompt_queue.ts";
import { chatCommandName } from "../../core/chat_command.ts";
import { markClipboardText } from "../../core/image/content.ts";
import type {
  ImageContentBlock,
  MessageContent,
} from "../../core/image/content.ts";
import { droppedChatReferences, resolveCliChatContent } from "./chat_files.ts";
import type { Logger } from "../../core/logger/logger.ts";
import type { TriggerFishConfig } from "../../core/config.ts";
import { createSuggestionEngine } from "../../cli/terminal/terminal.ts";
import type { LineEditor } from "../../cli/terminal/terminal.ts";
import type { ScreenManager } from "../../cli/terminal/screen.ts";
import type { ChatReplDeps, WsRouterState } from "./chat_ws_types.ts";
import type { ChatReplState } from "./chat_input.ts";
import { isCliCodeSkillMention } from "./code_session.ts";
import { applyClipboardPaste, respondToEnterKeypress } from "./chat_input.ts";
import {
  cancelCodeMention,
  chooseCodeMention,
  deleteWordBackward,
  navigateHistoryDown,
  navigateHistoryUp,
  refreshAutocompleteSuggestion,
  refreshCodeMentionSuggestion,
  trackCodeSkillEdit,
} from "./chat_commands.ts";

/** Loop-level context for the keypress router. */
export interface KeypressLoopOpts {
  readonly config: TriggerFishConfig;
  readonly messageQueue: QueuedPrompt<MessageContent>[];
  readonly historyFilePath: string;
  readonly suggestionEngine: ReturnType<typeof createSuggestionEngine>;
  readonly cleanup: () => void;
}

/** A single decoded keypress from the terminal reader. */
interface ChatKeypress {
  readonly key: string;
  readonly char: string | null;
}

/** Everything a keypress handler may read or mutate. */
interface KeypressTarget {
  readonly rs: ChatReplState;
  readonly deps: ChatReplDeps;
  readonly loopOpts: KeypressLoopOpts;
}

/** Outcome of a keypress handler: "exit" leaves the loop, void continues. */
type KeypressOutcome = "exit" | void;

/** Handler for a keypress that needs no async work. */
type EditingKeyHandler = (target: KeypressTarget) => KeypressOutcome;

/** Inserts approved clipboard data after the editor has been restored. */
type ClipboardInsert = (ticket?: string) => void;

const INTERRUPTED_NOTICE = "  \x1b[33m⚠ Interrupted\x1b[0m";
const CTRL_C_INTERRUPTED_NOTICE =
  "  \x1b[33m⚠ Interrupted (Ctrl+C again to exit)\x1b[0m";
const CTRL_C_EXIT_WINDOW_MS = 1000;
const DISPLAY_MODE_STATUS_MS = 1500;
const CLIPBOARD_APPROVAL_TIMEOUT_MS = 125_000;
const CLIPBOARD_RECONNECT_NOTICE = "Reconnect before pasting.";
const CLIPBOARD_EXPIRED_NOTICE = "Clipboard approval expired. Paste again.";
const CLIPBOARD_CANCELLED_ERROR = "Input cancelled.";
const ATTACHMENT_FAILURE_NOTICE = "Could not attach the file.";

/** Send a cancel message to the daemon WebSocket. */
export function sendCancelMessage(ws: WebSocket, log: Logger): void {
  try {
    ws.send(JSON.stringify({ type: "cancel" }));
  } catch (err: unknown) {
    log.debug("WebSocket cancel message send failed", { err });
  }
}

/** Handle the ESC key during active processing (interrupt). */
export function respondToEscInterrupt(
  ws: WebSocket,
  screen: ScreenManager,
  log: Logger,
): void {
  sendCancelMessage(ws, log);
  screen.writeOutput(INTERRUPTED_NOTICE);
}

/** Handle Ctrl+C: cancel or exit depending on processing state. */
export function respondToCtrlCKeypress(
  rs: ChatReplState,
  deps: ChatReplDeps,
  cleanup: () => void,
): "exit" | "continue" {
  rs.isPasting = false;
  if (!deps.state.isProcessing) {
    cleanup();
    return "exit";
  }
  const now = Date.now();
  if (now - rs.lastCtrlCTime < CTRL_C_EXIT_WINDOW_MS) {
    cleanup();
    return "exit";
  }
  rs.lastCtrlCTime = now;
  sendCancelMessage(deps.ws, deps.log);
  deps.screen.writeOutput(CTRL_C_INTERRUPTED_NOTICE);
  return "continue";
}

/** @deprecated Use respondToEscInterrupt instead */
export const handleEscInterrupt = respondToEscInterrupt;

/** @deprecated Use respondToCtrlCKeypress instead */
export const handleCtrlCKeypress = respondToCtrlCKeypress;

/** Install SIGINT and SIGWINCH signal handlers for TTY mode. */
export function installChatSignalHandlers(
  deps: ChatReplDeps,
  cleanup: () => void,
): void {
  installSigintHandler(deps, cleanup);
  installSigwinchHandler(deps);
}

/** Install a SIGINT handler that cancels or exits. */
function installSigintHandler(
  deps: ChatReplDeps,
  cleanup: () => void,
): void {
  const { state, ws, screen, log } = deps;
  try {
    Deno.addSignalListener("SIGINT", () => {
      if (state.isProcessing) {
        respondToEscInterrupt(ws, screen, log);
      } else {
        cleanup();
        const release = deps.code?.releaseTerminal();
        if (release) void release.finally(() => Deno.exit(0));
        else Deno.exit(0);
      }
    });
  } catch (_err: unknown) {
    log.debug("Signal listener not supported", { signal: "SIGINT" });
  }
}

/** Install a SIGWINCH handler for terminal resize. */
function installSigwinchHandler(deps: ChatReplDeps): void {
  const { screen, log } = deps;
  const resizeHandler = () => {
    screen.handleResize();
    screen.redrawInput(deps.getEditor());
  };
  try {
    Deno.addSignalListener("SIGWINCH", resizeHandler);
  } catch (_err: unknown) {
    log.debug("Signal listener not supported", { signal: "SIGWINCH" });
    screen.startResizePolling(resizeHandler);
  }
}

/**
 * Route an input keypress to the appropriate handler.
 *
 * Returns "exit" to leave the loop, or void to continue.
 */
export async function routeInputKeypress(
  keypress: { readonly key: string; readonly char: string | null },
  rs: ChatReplState,
  deps: ChatReplDeps,
  loopOpts: KeypressLoopOpts,
): Promise<"exit" | void> {
  if (isHeldForClipboardApproval(keypress.key, deps.state)) return;
  if (rs.isPasting && keypress.key !== "paste_end") {
    bufferPastedKeypress(rs, keypress);
    return;
  }
  const target: KeypressTarget = { rs, deps, loopOpts };
  const before = rs.editor;
  const scope = deps.code?.mentionScope();
  trackCodeSkillEdit(rs, before, scope);
  if (chooseCodeMention(rs, deps, keypress.key)) return;
  if (keypress.key === "paste_end" || keypress.key === "enter") {
    cancelCodeMention(rs, deps.screen);
  }
  switch (keypress.key) {
    case "paste_end": {
      const text = takePasteBuffer(rs);
      if (!text) return;
      if (deps.code?.active) {
        rs.editor = rs.editor.insert(text);
        trackCodeSkillEdit(rs, before, scope);
        rs.pastedText = true;
        deps.screen.redrawInput(rs.editor);
        return;
      }
      const references = await droppedChatReferences(text);
      insertPastedText(target, text, references);
      return;
    }
    case "enter": {
      const line = rs.editor.text.trim();
      if (!deps.state.intakeNonce && deps.code?.accepts(line) && !["/quit", "/exit", "/q"].includes(line)) {
        if (deps.code.pendingQuestionNotice && (rs.pastedText || !/^\/code permission(?:\s|$)/.test(line))) {
          deps.screen.writeOutput(deps.code.pendingQuestionNotice);
          return;
        }
        if (deps.state.isProcessing) {
          deps.screen.writeOutput("Finish the chat turn before opening Code.");
          return;
        }
        if (rs.pendingImages.length) {
          deps.screen.writeOutput("Use typed input or refer to a file in the selected repository.");
          return;
        }
        if (line) {
          const trim = rs.editor.text.length - rs.editor.text.trimStart().length;
          const selected = rs.codeSkills;
          rs.codeSkills = undefined;
          const skills = !chatCommandName(line) && selected
            ? selected.skills
              .map((mark) => ({ ...mark, start: mark.start - trim, end: mark.end - trim }))
              .filter((mark) => isCliCodeSkillMention(line, mark))
            : [];
          const selection = selected && skills.length ? { scope: selected.scope, skills } : undefined;
          rs.editor = rs.editor.clear();
          deps.screen.writeOutput(line);
          deps.screen.redrawInput(rs.editor);
          const pasted = rs.pastedText === true;
          rs.pastedText = false;
          rs.stashedPastedText = undefined;
          rs.clipboardTicket = undefined;
          void deps.code.submit(line, pasted, selection);
        }
        return;
      }
      rs.codeSkills = undefined;
      let content: MessageContent;
      try {
        content = await resolveCliChatContent(
          rs.editor.text.trim(),
          rs.pendingImages,
        );
      } catch (error) {
        reportAttachmentFailure(error, rs, deps.screen);
        return;
      }
      return submitEditorContent(target, content);
    }
    case "ctrl+v": {
      if (deps.code?.active) {
        deps.screen.writeOutput("Refer to a file in the selected repository.");
        return;
      }
      const images = await applyClipboardPaste(
        rs.pendingImages,
        deps.screen,
        deps.log,
      );
      requestClipboardImageApproval(target, images);
      return;
    }
    default: {
      const historyIndex = rs.inputHistory.index;
      const outcome = applyEditingKeypress(target, keypress);
      const historyKey = keypress.key === "up" || keypress.key === "down";
      if (historyKey && rs.inputHistory.index === historyIndex) return outcome;
      if (historyKey || keypress.key === "ctrl+u") rs.codeSkills = undefined;
      else trackCodeSkillEdit(rs, before, scope);
      if (deps.code?.active && rs.editor !== before) {
        if (keypress.key === "up" && rs.inputHistory.index !== -1) {
          if (historyIndex === -1) rs.stashedPastedText = before.text ? rs.pastedText : undefined;
          rs.pastedText = false;
        } else if (keypress.key === "down") {
          const restored = rs.inputHistory.index === -1;
          rs.pastedText = restored && !!rs.editor.text && rs.stashedPastedText === true;
          if (restored) rs.stashedPastedText = undefined;
        } else if (!rs.editor.text) {
          rs.pastedText = false;
        }
      }
      updateCodeMention(target, keypress.key);
      return outcome;
    }
  }
}

/**
 * Keep `@` checkout-file completion in step with the editor. History recall
 * and bracketed paste never start a search; every other edit or caret move
 * supersedes any pending one.
 */
function updateCodeMention({ rs, deps }: KeypressTarget, key: string): void {
  if (key === "up" || key === "down" || key === "esc" || rs.isPasting) {
    if (cancelCodeMention(rs, deps.screen)) deps.screen.redrawInput(rs.editor);
    return;
  }
  refreshCodeMentionSuggestion(rs, deps);
}

/** While a clipboard approval is pending, only Ctrl+C or an intake reply may type. */
function isHeldForClipboardApproval(
  key: string,
  state: WsRouterState,
): boolean {
  return !!state.clipboardRequest && !state.intakeNonce && key !== "ctrl+c";
}

/** Accumulate a bracketed-paste keypress; Enter variants become newlines. */
function bufferPastedKeypress(
  rs: ChatReplState,
  keypress: ChatKeypress,
): void {
  const isNewline = keypress.key === "enter" || keypress.key === "shift+enter";
  const pasted = isNewline ? "\n" : keypress.char ?? "";
  rs.pasteBuffer = (rs.pasteBuffer ?? "") + pasted;
}

/** End bracketed paste mode and return the buffered text. */
function takePasteBuffer(rs: ChatReplState): string | undefined {
  const text = rs.pasteBuffer;
  rs.pasteBuffer = undefined;
  rs.isPasting = false;
  return text;
}

/** Insert dropped file references directly, or hold pasted text for approval. */
function insertPastedText(
  target: KeypressTarget,
  text: string,
  references: string | undefined,
): void {
  const { rs, deps } = target;
  if (references) {
    insertDroppedReferences(rs, deps.screen, references);
    return;
  }
  requestClipboardApproval(rs, deps, (ticket) => {
    rs.editor = rs.editor.insert(text);
    rs.pastedText = true;
    rs.clipboardTicket = ticket;
  });
}

/** Insert dropped file references, separated from any preceding word. */
function insertDroppedReferences(
  rs: ChatReplState,
  screen: ScreenManager,
  references: string,
): void {
  const { editor } = rs;
  const prefix = editor.cursor && !/\s/.test(editor.text[editor.cursor - 1])
    ? " "
    : "";
  rs.editor = editor.insert(prefix + references + " ");
  screen.redrawInput(rs.editor);
}

/** Show why the editor's file attachments could not be resolved. */
function reportAttachmentFailure(
  error: unknown,
  rs: ChatReplState,
  screen: ScreenManager,
): void {
  screen.writeOutput(
    error instanceof Error ? error.message : ATTACHMENT_FAILURE_NOTICE,
  );
  screen.redrawInput(rs.editor);
}

/** Submit resolved editor content, exiting the loop if a command asks to. */
function submitEditorContent(
  target: KeypressTarget,
  content: MessageContent,
): KeypressOutcome {
  const { rs, deps, loopOpts } = target;
  const message = markPastedClipboardText(rs, deps.state, content);
  const result = respondToEnterKeypress(rs, deps, {
    config: loopOpts.config,
    messageQueue: loopOpts.messageQueue,
    historyFilePath: loopOpts.historyFilePath,
  }, message);
  if (result.shouldExit) {
    loopOpts.cleanup();
    return "exit";
  }
}

/** Tag approved pasted text with its clipboard ticket, consuming the ticket. */
function markPastedClipboardText(
  rs: ChatReplState,
  state: WsRouterState,
  content: MessageContent,
): MessageContent {
  if (state.intakeNonce || !rs.pastedText) return content;
  const marked = markClipboardText(content, rs.clipboardTicket);
  rs.pastedText = false;
  rs.clipboardTicket = undefined;
  return marked;
}

/** Hold a newly read clipboard image until the gateway approves it. */
function requestClipboardImageApproval(
  target: KeypressTarget,
  images: readonly ImageContentBlock[],
): void {
  const { rs, deps } = target;
  if (images.length <= rs.pendingImages.length) return;
  const image = images[images.length - 1];
  requestClipboardApproval(rs, deps, (clipboardTicket) => {
    rs.pendingImages.push({ ...image, clipboardTicket });
  });
}

/** Keep pasted data outside the editor until the gateway accepts its source. */
function requestClipboardApproval(
  rs: ChatReplState,
  deps: ChatReplDeps,
  insert: ClipboardInsert,
): void {
  if (deps.ws.readyState !== WebSocket.OPEN) {
    deps.screen.writeOutput(CLIPBOARD_RECONNECT_NOTICE);
    return;
  }
  const previous = rs.editor;
  const id = crypto.randomUUID();
  rs.editor = rs.editor.clear();
  deps.screen.redrawInput(rs.editor);
  const expire = () => expireClipboardRequest(deps.state, id);
  const timer = setTimeout(expire, CLIPBOARD_APPROVAL_TIMEOUT_MS);
  deps.ws.addEventListener("close", expire, { once: true });
  deps.state.clipboardRequest = {
    id,
    finish: (ticket, error) => {
      clearTimeout(timer);
      deps.ws.removeEventListener("close", expire);
      restoreEditorAfterClipboard(rs, deps.screen, {
        previous,
        insert,
        ticket,
        error,
      });
    },
  };
  sendClipboardRequest(deps.ws, id, expire);
}

/** Fail a still-pending clipboard request (timeout or socket close). */
function expireClipboardRequest(state: WsRouterState, id: string): void {
  const request = state.clipboardRequest;
  if (request?.id !== id) return;
  delete state.clipboardRequest;
  delete state.intakeNonce;
  request.finish(undefined, CLIPBOARD_EXPIRED_NOTICE);
}

/** Result of a clipboard approval, applied to the editor it interrupted. */
interface ClipboardOutcome {
  readonly previous: LineEditor;
  readonly insert: ClipboardInsert;
  readonly ticket?: string;
  readonly error?: string;
}

/** Restore the pre-paste editor, then insert approved data or report the error. */
function restoreEditorAfterClipboard(
  rs: ChatReplState,
  screen: ScreenManager,
  outcome: ClipboardOutcome,
): void {
  rs.editor = outcome.previous;
  if (!outcome.error) {
    outcome.insert(outcome.ticket);
  } else if (outcome.error !== CLIPBOARD_CANCELLED_ERROR) {
    screen.writeOutput(outcome.error);
  }
  screen.redrawInput(rs.editor);
}

/** Ask the gateway to approve clipboard input; expire at once if the send fails. */
function sendClipboardRequest(
  ws: WebSocket,
  id: string,
  expire: () => void,
): void {
  try {
    ws.send(JSON.stringify({ type: "clipboard", requestId: id }));
  } catch {
    expire();
  }
}

/** Apply a synchronous editing keypress, falling back to printable insertion. */
function applyEditingKeypress(
  target: KeypressTarget,
  keypress: ChatKeypress,
): KeypressOutcome {
  const handler = EDITING_KEY_HANDLERS.get(keypress.key);
  if (handler) return handler(target);
  if (keypress.char !== null) insertPrintableChar(target, keypress.char);
}

/** Replace the editor and redraw it. */
function replaceEditor(
  { rs, deps }: KeypressTarget,
  edit: (editor: LineEditor) => LineEditor,
): void {
  rs.editor = edit(rs.editor);
  deps.screen.redrawInput(rs.editor);
}

/** Replace the editor, refresh the autocomplete suggestion, and redraw. */
function replaceEditorWithSuggestion(
  { rs, deps, loopOpts }: KeypressTarget,
  edit: (editor: LineEditor) => LineEditor,
): void {
  rs.editor = edit(rs.editor);
  refreshAutocompleteSuggestion(rs, loopOpts.suggestionEngine);
  deps.screen.redrawInput(rs.editor);
}

/** Build a handler that moves the cursor and redraws. */
function moveCursorTo(
  direction: "left" | "right" | "home" | "end",
): EditingKeyHandler {
  return (target) =>
    replaceEditor(target, (editor) => editor.moveCursor(direction));
}

/** Enter bracketed paste mode with an empty buffer. */
function startBracketedPaste({ rs }: KeypressTarget): void {
  rs.isPasting = true;
  rs.pasteBuffer = "";
}

/** Insert a newline and clear the suggestion. */
function insertNewline({ rs, deps }: KeypressTarget): void {
  rs.editor = rs.editor.insert("\n");
  rs.editor = rs.editor.setSuggestion("");
  deps.screen.redrawInput(rs.editor);
}

/** Toggle the tool display mode between compact and expanded. */
function toggleDisplayMode({ rs, deps }: KeypressTarget): void {
  const { screen } = deps;
  rs.displayMode = rs.displayMode === "compact" ? "expanded" : "compact";
  screen.setStatus("Display: " + rs.displayMode);
  setTimeout(() => screen.clearStatus(), DISPLAY_MODE_STATUS_MS);
}

/** Exit on Ctrl+D only when the editor is empty. */
function exitOnEmptyEditor({ rs, loopOpts }: KeypressTarget): KeypressOutcome {
  if (rs.editor.text.length === 0) {
    loopOpts.cleanup();
    return "exit";
  }
}

/** Insert a printable character, leaving history navigation. */
function insertPrintableChar(
  { rs, deps, loopOpts }: KeypressTarget,
  char: string,
): void {
  rs.editor = rs.editor.insert(char);
  rs.inputHistory = rs.inputHistory.resetNavigation();
  rs.stashedInput = "";
  rs.stashedPastedText = undefined;
  refreshAutocompleteSuggestion(rs, loopOpts.suggestionEngine);
  deps.screen.redrawInput(rs.editor);
}

/** Synchronous keypress handlers, keyed by terminal key name. */
const EDITING_KEY_HANDLERS: ReadonlyMap<string, EditingKeyHandler> = new Map<
  string,
  EditingKeyHandler
>([
  ["paste_start", startBracketedPaste],
  ["shift+enter", insertNewline],
  ["backspace", (t) => replaceEditorWithSuggestion(t, (e) => e.backspace())],
  ["delete", (t) => replaceEditorWithSuggestion(t, (e) => e.deleteChar())],
  ["left", moveCursorTo("left")],
  ["right", moveCursorTo("right")],
  ["home", moveCursorTo("home")],
  ["end", moveCursorTo("end")],
  ["ctrl+a", moveCursorTo("home")],
  ["ctrl+e", moveCursorTo("end")],
  ["up", ({ rs, deps }) => navigateHistoryUp(rs, deps.screen)],
  ["down", ({ rs, deps }) => navigateHistoryDown(rs, deps.screen)],
  ["tab", (t) => replaceEditor(t, (e) => e.acceptSuggestion())],
  ["ctrl+o", toggleDisplayMode],
  ["ctrl+d", exitOnEmptyEditor],
  ["ctrl+u", (t) => replaceEditor(t, (e) => e.clear())],
  ["ctrl+w", (t) => replaceEditor(t, deleteWordBackward)],
  ["esc", ({ rs }) => {
    rs.isPasting = false;
  }],
]);
