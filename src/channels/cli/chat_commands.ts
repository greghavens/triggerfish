/**
 * Slash command dispatch and text editing utilities for the CLI chat REPL.
 *
 * Handles slash commands (/quit, /exit, /clear, /help, /verbose, /compact),
 * input history navigation, autocomplete suggestions, and word deletion.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../core/config.ts";
import { chatCommandName } from "../../core/chat_command.ts";
import type { ToolDisplayMode } from "../../cli/chat/chat_ui.ts";
import { formatBanner } from "../../cli/chat/chat_ui.ts";
import type { LineEditor } from "../../cli/terminal/terminal.ts";
import { createSuggestionEngine } from "../../cli/terminal/terminal.ts";
import type { ScreenManager } from "../../cli/terminal/screen.ts";
import type { ChatReplDeps } from "./chat_ws_types.ts";
import { isPromptActive } from "./chat_ws_types.ts";
import type { ChatReplState, CodeMentionCompletion } from "./chat_input.ts";
import { isCodingPath } from "../../core/coding_path.ts";
import { MAX_PROMPT_SKILLS } from "../../core/conversation/skill_activation.ts";
import {
  checkoutMention,
  checkoutMentionCompletion,
  matchesCheckoutMention,
} from "../../core/conversation/checkout_mentions.ts";

const CODE_MENTION_DELAY_MS = 150;
const CODE_MENTION_QUERY_LIMIT = 256;

/** Options for dispatching a slash command. */
export interface SlashCommandOpts {
  readonly config: TriggerFishConfig;
  readonly displayMode: ToolDisplayMode;
}

/** Result of dispatching a slash command. */
export interface SlashCommandResult {
  /** Whether the input was recognized as a slash command. */
  readonly handled: boolean;
  /** Whether the caller should exit the REPL. */
  readonly shouldExit: boolean;
  /** New display mode, if the command toggled it. */
  readonly newDisplayMode?: ToolDisplayMode;
}

/**
 * Dispatch a slash command entered by the user.
 *
 * Recognizes /quit, /exit, /q, /clear, /help, /verbose, and /compact.
 * Returns whether the command was handled and whether the REPL should exit.
 */
export function dispatchSlashCommand(
  text: string,
  deps: ChatReplDeps,
  opts: SlashCommandOpts,
): SlashCommandResult {
  if (isApprovalInboxCommand(text)) {
    const request = parseApprovalInboxCommand(text);
    if (typeof request === "string") {
      deps.screen.writeOutput(request);
    } else {
      deps.ws.send(
        JSON.stringify({ ...request, requestId: crypto.randomUUID() }),
      );
    }
    return { handled: true, shouldExit: false };
  }
  if (/^\/btw(?:\s|$)/.test(text)) {
    deps.ws.send(
      JSON.stringify(
        text.trim() === "/btw cancel"
          ? { type: "side_cancel" }
          : { type: "message", content: text },
      ),
    );
    return { handled: true, shouldExit: false };
  }
  if (text === "/quit" || text === "/exit" || text === "/q") {
    return { handled: true, shouldExit: true };
  }

  if (text === "/clear") {
    return handleClearCommand(deps, opts.config);
  }

  if (text === "/help") {
    return handleHelpCommand(deps.screen);
  }

  if (text === "/verbose") {
    const newMode: ToolDisplayMode = opts.displayMode === "compact"
      ? "expanded"
      : "compact";
    deps.screen.writeOutput("  Tool display: " + newMode);
    return { handled: true, shouldExit: false, newDisplayMode: newMode };
  }

  if (text === "/compact") {
    deps.screen.writeOutput("  Compacting conversation history...");
    deps.ws.send(JSON.stringify({ type: "compact" }));
    return { handled: true, shouldExit: false };
  }

  if (text === "/bumpers") {
    deps.ws.send(JSON.stringify({ type: "bumpers" }));
    return { handled: true, shouldExit: false };
  }

  return { handled: false, shouldExit: false };
}

export function isApprovalInboxCommand(text: string): boolean {
  return /^\/(?:approvals|approve|deny)(?:\s|$)/.test(text);
}

function parseApprovalInboxCommand(text: string) {
  const [command, value, ...extra] = text.trim().split(/\s+/);
  if (command === "/approvals") {
    const before = value === undefined ? undefined : Number(value);
    if (
      extra.length || (before !== undefined &&
        (!/^\d+$/.test(value) || !Number.isSafeInteger(before) || before < 1))
    ) {
      return "Usage: /approvals [page cursor]";
    }
    return {
      type: "approval_inbox_list",
      ...(before !== undefined && { before }),
    };
  }
  if (
    !value || extra.length ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)
  ) {
    return `Usage: ${command} UUID`;
  }
  return {
    type: "approval_inbox_decide",
    approvalId: value.toLowerCase(),
    approved: command === "/approve",
  };
}

/** Handle the /clear slash command. */
function handleClearCommand(
  deps: ChatReplDeps,
  config: TriggerFishConfig,
): SlashCommandResult {
  const { ws, screen, state } = deps;
  ws.send(JSON.stringify({ type: "clear" }));
  screen.setTaint("PUBLIC");
  screen.cleanup();
  screen.init();
  screen.writeOutput(
    formatBanner(
      state.providerName,
      config.models.primary.model,
      state.workspacePath,
    ),
  );
  screen.redrawInput(deps.getEditor());
  return { handled: true, shouldExit: false };
}

/** Handle the /help slash command. */
function handleHelpCommand(screen: ScreenManager): SlashCommandResult {
  screen.writeOutput(
    "  Commands:\n" +
      "    /quit, /exit, /q     \u2014 Exit chat\n" +
      "    /code                — Open or leave a repository coding session\n" +
      "    /queue [ID TEXT]     — List or edit pending messages\n" +
      "    /clear               \u2014 Clear screen\n" +
      "    /compact             \u2014 Summarize conversation history\n" +
      "    /bumpers             \u2014 Toggle taint escalation bumpers\n" +
      "    /verbose             \u2014 Toggle tool display detail\n" +
      "    /sentinel            — Toggle Sentinel mode\n" +
      "    /sentinel status     — Show the current chat mode\n" +
      "    /sentinel case ID    — Select a case in Sentinel mode\n" +
      "    /sentinel-agent TEXT — Ask an isolated Sentinel worker\n" +
      "    /btw [QUESTION]      — Ask a side question or show side question history\n" +
      "    /btw cancel          — Cancel the side question\n" +
      "    /btw --worker REVISION TASK_ID [QUESTION] — Select a Sentinel worker\n" +
      "    /btw --run ROLE ID [--receipt N] [QUESTION] — Select a delegated or scheduled run\n" +
      "    /btw --session ID [QUESTION] — Select an authorized session (or use current)\n" +
      "    /approvals           — List approval requests\n" +
      "    /approve UUID        — Approve the exact pending tool request\n" +
      "    /deny UUID           — Deny the exact pending tool request\n" +
      "    /help                \u2014 Show this help\n" +
      '    @path or @"path with spaces" — Attach a local file\n' +
      "    Ctrl+V               \u2014 Paste image from clipboard\n" +
      "    Ctrl+O               \u2014 Toggle tool display mode\n" +
      "    ESC                  \u2014 Interrupt current operation\n" +
      "    Shift+Enter          \u2014 New line in message\n" +
      "    Up/Down              \u2014 Navigate input history\n" +
      "    Tab                  \u2014 Accept suggestion",
  );
  return { handled: true, shouldExit: false };
}

/** Navigate input history upward (older entries). */
export function navigateHistoryUp(
  rs: ChatReplState,
  screen: ScreenManager,
): void {
  const next = rs.inputHistory.up();
  if (next.index === rs.inputHistory.index) return;
  if (rs.inputHistory.index === -1) rs.stashedInput = rs.editor.text;
  rs.inputHistory = next;
  const histText = rs.inputHistory.current();
  if (histText !== null) {
    rs.editor = rs.editor.setText(histText);
    rs.editor = rs.editor.setSuggestion("");
    screen.redrawInput(rs.editor);
  }
}

/** Navigate input history downward (newer entries or back to stashed). */
export function navigateHistoryDown(
  rs: ChatReplState,
  screen: ScreenManager,
): void {
  const next = rs.inputHistory.down();
  if (next.index === rs.inputHistory.index) return;
  rs.inputHistory = next;
  const histText = rs.inputHistory.current();
  if (histText !== null) {
    rs.editor = rs.editor.setText(histText);
  } else {
    rs.editor = rs.editor.setText(rs.stashedInput);
    rs.stashedInput = "";
  }
  rs.editor = rs.editor.setSuggestion("");
  screen.redrawInput(rs.editor);
}

/** Refresh the autocomplete suggestion based on current editor text. */
export function refreshAutocompleteSuggestion(
  rs: ChatReplState,
  suggestionEngine: ReturnType<typeof createSuggestionEngine>,
): void {
  const suggestion = suggestionEngine.suggest(
    rs.editor.text,
    rs.inputHistory.entries as string[],
  );
  if (suggestion) {
    const remainder = suggestion.slice(rs.editor.text.length);
    rs.editor = rs.editor.setSuggestion(remainder);
  } else {
    rs.editor = rs.editor.setSuggestion("");
  }
}

/** The `@` reference at the caret that may be completed, if any. */
function codeMentionTarget(rs: ChatReplState, deps: ChatReplDeps) {
  const { code, state } = deps;
  const { text, cursor } = rs.editor;
  if (
    !code?.active || rs.isPasting || rs.pastedText ||
    state.intakeNonce || state.clipboardRequest || isPromptActive(state) ||
    // Ghost text is appended after a single-line buffer only.
    cursor !== text.length || /[\r\n]/.test(text) ||
    chatCommandName(text)
  ) return;
  const scope = code.mentionScope();
  const mention = scope ? checkoutMention(text, cursor) : undefined;
  if (
    !scope || !mention || mention.query.includes("#") ||
    mention.query.length > CODE_MENTION_QUERY_LIMIT
  ) return;
  return {
    scope,
    ...mention,
    skills: !mention.quoted && /^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/.test(mention.query),
    key: JSON.stringify([scope, text, cursor]),
  };
}

/**
 * Abandon the pending `@` completion and drop a ghost suffix it placed.
 * Returns whether the editor changed.
 */
export function cancelCodeMention(rs: ChatReplState, screen?: ScreenManager): boolean {
  const pending = rs.codeMention;
  if (!pending) return false;
  rs.codeMention = undefined;
  clearTimeout(pending.timer);
  pending.controller.abort();
  if (pending.status) screen?.clearStatus();
  if (pending.suggestion && rs.editor.suggestion === pending.suggestion) {
    rs.editor = rs.editor.setSuggestion("");
    return true;
  }
  return false;
}

/**
 * Offer `@` checkout paths and reviewed references in an open Code conversation,
 * accepted with Tab. A new edit, caret move, or scope change supersedes the debounced
 * search, and a response applies only to the buffer and caret it was made for.
 */
export function refreshCodeMentionSuggestion(
  rs: ChatReplState,
  deps: ChatReplDeps,
): void {
  const target = codeMentionTarget(rs, deps);
  if (target && rs.codeMention?.key === target.key) return;
  if (cancelCodeMention(rs, deps.screen)) deps.screen.redrawInput(rs.editor);
  const code = deps.code;
  if (!target || !code) return;
  const { scope, query, quoted, key, skills } = target;
  const { text, cursor } = rs.editor;
  const controller = new AbortController();
  const timer = setTimeout(async () => {
    const current = () =>
      rs.codeMention?.controller === controller && !controller.signal.aborted;
    try {
      const options = skills
        ? await code.mentionChoices(scope, query, controller.signal, true)
        : { files: await code.mentionFiles(scope, query, controller.signal), skills: [], agents: [] };
      if (
        !options?.files || !current() || rs.editor.text !== text ||
        rs.editor.cursor !== cursor || codeMentionTarget(rs, deps)?.key !== key
      ) return;
      const approved = (rs.codeSkills?.skills.length ?? 0) < MAX_PROMPT_SKILLS
        ? options.skills.filter(({ id }) =>
          matchesCheckoutMention(id, query) &&
          !rs.codeSkills?.skills.some((item) => item.id === id)
        )
        : [];
      const agents = (options.agents ?? []).filter(({ id, name }) =>
        matchesCheckoutMention(id, query) || matchesCheckoutMention(name, query)
      );
      if (approved.length || agents.length) {
        const pending = rs.codeMention!;
        pending.choices = [
          ...[...new Set(options.files)].filter((path) =>
            isCodingPath(path) && !path.includes('"') &&
            path.toLowerCase().startsWith(query.toLowerCase())
          ).map((path) => ({
            kind: "file" as const,
            text: /[\s@]/.test(path) || !/[./]/.test(path) ? `@"${path}"` : `@${path}`,
          })),
          ...approved.map((reference) => ({ kind: "skill" as const, text: "@" + reference.id, reference })),
          ...agents.map(({ id }) => ({ kind: "agent" as const, text: "@" + id })),
        ];
        pending.index = 0;
        showCodeMentionChoice(rs, deps, pending, target.start);
        return;
      }
      const suggestion = checkoutMentionCompletion(query, quoted, options.files);
      if (!suggestion) return;
      rs.codeMention!.suggestion = suggestion;
      rs.editor = rs.editor.setSuggestion(suggestion);
      deps.screen.redrawInput(rs.editor);
    } catch (error) {
      if (current()) {
        deps.log.debug("Code mention completion failed", { error });
      }
    }
  }, deps.codeMentionDelayMs ?? CODE_MENTION_DELAY_MS);
  rs.codeMention = { key, controller, timer };
}

function showCodeMentionChoice(
  rs: ChatReplState,
  deps: ChatReplDeps,
  pending: CodeMentionCompletion,
  start: number,
) {
  const choice = pending.choices?.[pending.index ?? 0];
  if (!choice) return;
  const typed = rs.editor.text.slice(start);
  pending.suggestion = choice.text.startsWith(typed) ? choice.text.slice(typed.length) : "";
  pending.status = true;
  deps.screen.setStatus(choice.text + " " + choice.kind);
  rs.editor = rs.editor.setSuggestion(pending.suggestion);
  deps.screen.redrawInput(rs.editor);
}

export function chooseCodeMention(rs: ChatReplState, deps: ChatReplDeps, key: string): boolean {
  const pending = rs.codeMention;
  if (!pending || !["tab", "up", "down"].includes(key)) return false;
  const target = codeMentionTarget(rs, deps);
  if (!target || pending.key !== target.key) {
    if (cancelCodeMention(rs, deps.screen)) deps.screen.redrawInput(rs.editor);
    return false;
  }
  const { choices } = pending;
  if (!choices?.length) return false;
  if (key !== "tab") {
    if (choices.length < 2) return false;
    if (!pending.selecting) {
      const step = key === "down" ? 1 : -1;
      pending.index = ((pending.index ?? 0) + choices.length + step) % choices.length;
      showCodeMentionChoice(rs, deps, pending, target.start);
    }
    return true;
  }
  if (pending.selecting) return true;
  const choice = choices[pending.index ?? 0];
  const insert = () => {
    if (rs.codeMention !== pending || pending.controller.signal.aborted) return;
    if (codeMentionTarget(rs, deps)?.key !== pending.key) {
      if (cancelCodeMention(rs, deps.screen)) deps.screen.redrawInput(rs.editor);
      return;
    }
    cancelCodeMention(rs, deps.screen);
    rs.editor = rs.editor.setText(rs.editor.text.slice(0, target.start) + choice.text + " ");
    const skills = rs.codeSkills?.scope === target.scope
      ? rs.codeSkills.skills.filter(({ end }) => end <= target.start)
      : [];
    const selected = choice.kind === "skill"
      ? [...skills, { ...choice.reference, start: target.start, end: target.start + choice.text.length }]
      : skills;
    rs.codeSkills = selected.length ? { scope: target.scope, skills: selected } : undefined;
    deps.screen.redrawInput(rs.editor);
  };
  if (choice.kind !== "skill") insert();
  else {
    pending.selecting = true;
    void deps.code?.approveMentionSkill(target.scope, choice.reference, pending.controller.signal)
      .then((approved) => {
        if (approved) insert();
        else if (rs.codeMention === pending && cancelCodeMention(rs, deps.screen)) {
          deps.screen.redrawInput(rs.editor);
        }
      }).catch((error) => {
        if (rs.codeMention !== pending) return;
        deps.log.debug("Code skill completion failed", { error });
        if (cancelCodeMention(rs, deps.screen)) deps.screen.redrawInput(rs.editor);
      });
  }
  return true;
}

/** Keep a selection only while its exact occurrence survives the editor splice. */
export function trackCodeSkillEdit(rs: ChatReplState, before: LineEditor, scope?: string): void {
  const selected = rs.codeSkills;
  if (!selected) return;
  if (!scope || selected.scope !== scope) {
    rs.codeSkills = undefined;
    return;
  }
  const { text, cursor } = rs.editor;
  if (text === before.text) return;
  const start = Math.min(before.cursor, cursor);
  const change = text.length - before.text.length;
  const oldEnd = start + Math.max(0, -change);
  const end = start + Math.max(0, change);
  if (before.text.slice(0, start) !== text.slice(0, start) ||
    before.text.slice(oldEnd) !== text.slice(end)) {
    rs.codeSkills = undefined;
    return;
  }
  const skills = selected.skills.flatMap((mark) => {
    const moved = oldEnd <= mark.start
      ? { ...mark, start: mark.start + change, end: mark.end + change }
      : start >= mark.end ? mark : undefined;
    return moved && text.slice(moved.start, moved.end) === "@" + mark.id ? [moved] : [];
  });
  rs.codeSkills = skills.length ? { scope, skills } : undefined;
}

/**
 * Delete one word backward from the cursor position.
 *
 * Skips trailing spaces, then deletes back to the previous space boundary.
 */
export function deleteWordBackward(editor: LineEditor): LineEditor {
  const text = editor.text;
  let cursor = editor.cursor;
  while (cursor > 0 && text[cursor - 1] === " ") cursor--;
  while (cursor > 0 && text[cursor - 1] !== " ") cursor--;
  return editor.setText(
    text.slice(0, cursor) + text.slice(editor.cursor),
  );
}
