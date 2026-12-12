import { tick } from "svelte";
import { codeRequestError } from "../code_retry.js";
import { parsePromptSkillReference, type PromptSkillReference } from "../../../../src/core/conversation/skill_activation.ts";
import type { ClassificationLevel } from "../types.js";
import { navigateTo } from "./nav.svelte.js";
import { tidepoolSocketUrl } from "./websocket.svelte.js";
import {
  createConversationHistory, forgetOpenedConversation, listConversations, rememberOpenedConversation,
  retainOpenedConversations, selectConversation,
} from "./conversation_history.svelte.js";
import type { QueueOperation, QueueOptions, QueueReply } from "./prompt_queue.svelte.js";
import { tabPersistence } from "./chat_tabs.js";
import { createChatWindows } from "./chat_windows.svelte.js";
import { rememberCodeLocation, savedCodeLocation } from "./code_receipts.js";

export interface CodeSessionIdentity {
  readonly project: string;
  readonly worktree: string;
  readonly session: string;
}

export interface CodeSessionSummary extends CodeSessionIdentity {
  readonly repository: string;
  readonly classification: ClassificationLevel;
  readonly title: string;
  readonly timeline?: CodeTranscriptPage<{
    readonly role: "user" | "assistant";
    readonly content: string;
    readonly messageId: string;
  }>;
  readonly updatedAt: string | null;
  readonly modelStatus?: { readonly provider: string; readonly model: string; readonly taint: ClassificationLevel };
}

export const codeSessionHistory = createConversationHistory(
  (signal) => listConversations<CodeSessionSummary>("code", signal),
  // An opened Code conversation stays selectable only while its exact scope is still authorized.
  (rows) => {
    retainOpenedConversations("code", location => rows.some(row =>
      row.project === location.project && row.worktree === location.worktree &&
      row.session === location.session && row.classification === location.classification));
    for (const { project, worktree, session, classification, timeline } of rows) {
      if (!timeline) continue;
      const location = { project, worktree, session, classification };
      const remember = () => rememberOpenedConversation("code", location, timeline);
      selectConversation<CodeTranscriptPage<unknown>>("code", location, opened => {
        if (opened.headId !== timeline.headId || !opened.headId) remember();
      }, remember);
    }
    openAvailableCodeTabs(rows);
  },
);

/**
 * One mounted Code conversation. Like a Chat thread, every open session keeps its
 * own view, so selecting another tab is immediate and never stops a running turn.
 * Tabs, their order, selection and restoration belong to the shared Chat windows.
 */
export interface CodeView {
  readonly id: string;
  /** The listed session the view opens when it is first shown. */
  readonly target?: CodeSessionSummary;
  readonly identity?: CodeSessionIdentity;
  /**
   * The view's window: its `codeSessionKey`, or its own id while a first turn has
   * no session yet. The one view without a key is the starter. A keyed view whose
   * window closed while busy stays mounted until its work settles.
   */
  readonly key?: string;
  readonly running: boolean;
  readonly busy: boolean;
}

/** What a mounted conversation reports about the session it holds. */
export interface CodeViewState {
  readonly identity?: CodeSessionIdentity;
  readonly running: boolean;
  readonly busy: boolean;
}

// Top-level Code tabs follow Chat's tab contract: closing a tab keeps the saved
// session, which reopens from the sidebar. Stored keys are `codeSessionKey` values.
const codeSessionKeyPattern =
  /^[a-z0-9][a-z0-9-]{0,63}:[a-z0-9][a-z0-9-]{0,63}:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const codeTabStorage = tabPersistence("triggerfish.tidepool.codeTabs", key => codeSessionKeyPattern.test(key));
// Only the starter shown at load, before any stored tab exists, reopens the last Code location.
const storedCodeTabs = codeTabStorage.saved().tabs.length > 0;
const codeWindows = createChatWindows({
  storage: codeTabStorage,
  // A first turn's draft window is never stored; its session key replaces it.
  transient: key => !codeSessionKeyPattern.test(key),
  onRestore: restoreCodeView,
});
let codeViews = $state.raw<readonly CodeView[]>([createCodeView()]);
const reopeningCodeView = storedCodeTabs ? undefined : codeViews[0].id;
// The load-time location reopen yields once the owner chooses a view.
let chosenCodeView = false;
// The selected window's view, else the starter.
const shownCodeView = $derived(
  (codeWindows.selected !== undefined ? codeViewByKey(codeWindows.selected) : undefined)?.id ??
    codeViews.find(view => !view.key)?.id,
);

function createCodeView(target?: CodeSessionSummary): CodeView {
  const identity = target && { project: target.project, worktree: target.worktree, session: target.session };
  return { id: crypto.randomUUID(), target, identity, key: identity && codeSessionKey(identity), running: false, busy: false };
}

function codeViewByKey(key: string) {
  return codeViews.find(view => view.key === key);
}

function codeIdentityKey(view: { readonly identity?: CodeSessionIdentity }) {
  return view.identity && codeSessionKey(view.identity);
}

function listedCodeSession(key: string) {
  return codeSessionHistory.rows.find(row => codeSessionKey(row) === key);
}

/** A restored window gets the view that opens its listed session. */
function restoreCodeView(key: string) {
  const row = listedCodeSession(key);
  if (row && !codeViewByKey(key)) codeViews = [...codeViews, createCodeView(row)];
}

/** A view whose window closed stays mounted only while its work settles. */
function releaseClosedCodeViews() {
  const kept = codeViews.filter(view => !view.key || view.busy || codeWindows.tabs.includes(view.key));
  if (kept.length !== codeViews.length) codeViews = kept;
}

/** A starter that became a window is replaced, so New always has one to show. */
function keepCodeStarter() {
  if (!codeViews.some(view => !view.key)) codeViews = [...codeViews, createCodeView()];
}

function openAvailableCodeTabs(rows: readonly CodeSessionSummary[]) {
  const listed = new Set(rows.map(codeSessionKey));
  // An idle background tab whose session left the list closes; the shown tab, a
  // busy one and a first turn's draft stay while a refresh catches up.
  codeWindows.reconcile(key => listed.has(key) || key === codeWindows.selected ||
    codeViewByKey(key)?.id === key || !!codeViewByKey(key)?.busy);
  releaseClosedCodeViews();
}

export function getCodeViews() { return codeViews; }
export function getShownCodeView() { return shownCodeView; }
export function getCodeTabs() { return codeWindows.tabs; }
export function getSelectedCodeTab() { return codeWindows.selected; }
export function codeTabName(key: string) {
  return listedCodeSession(key)?.title || "New session";
}
export function isCodeTabRunning(key: string) {
  return codeViewByKey(key)?.running ?? false;
}

/** The session shown in Code, which the sidebar highlights. */
export const codeNavigation = {
  get active(): CodeSessionIdentity | undefined {
    return codeViews.find(view => view.id === shownCodeView)?.identity;
  },
};

function openCodeWindow(key: string) {
  chosenCodeView = true;
  codeWindows.open(key);
}

function showCodeStarter() {
  chosenCodeView = true;
  codeWindows.selectStarter();
}

export function selectCodeTab(key: string) {
  if (codeWindows.tabs.includes(key)) openCodeWindow(key);
}

/** Closing keeps the saved session, as for Chat; a busy view finishes its work without a tab. */
export function closeCodeTab(key: string) {
  if (!codeWindows.tabs.includes(key)) return;
  chosenCodeView = true;
  codeWindows.close(key);
  // A closed session does not come back as the reopened location after a reload.
  const location = savedCodeLocation();
  if (location?.session && codeSessionKey({ ...location, session: location.session }) === key) rememberCodeLocation();
  releaseClosedCodeViews();
}

/** Selects another view already holding this session. Returns whether one did. */
export function selectOpenCodeSession(identity: CodeSessionIdentity, from: string) {
  const key = codeSessionKey(identity);
  const open = codeViewByKey(key);
  if (!open || open.id === from) return false;
  openCodeWindow(key);
  return true;
}

/** Whether this view is the load-time starter that may reopen the last Code location. */
export function allowsCodeLocationReopen(id: string) {
  return id === reopeningCodeView && !chosenCodeView && !codeWindows.tabs.length;
}

/**
 * A view becomes a window once it holds a session or runs a first turn; without
 * a session its own id names the window until the session key replaces it.
 */
function nextCodeViewKey(view: CodeView, identityKey: string | undefined, running: boolean) {
  if (identityKey === codeIdentityKey(view)) return view.key ?? (running ? view.id : undefined);
  return identityKey ?? (view.key || running ? view.id : undefined);
}

/** One session never stays in two views: an idle duplicate yields, a busy one finishes without its window. */
function yieldCodeView(view: CodeView, key: string): CodeView[] {
  if (view.key !== key) return [view];
  return view.busy ? [{ ...view, key: view.id }] : [];
}

/** A shown starter opens its new window; a draft window takes its session key in place. */
function placeCodeWindow(previous: string | undefined, key: string | undefined, shown: boolean) {
  if (!key || key === previous) return;
  if (previous) codeWindows.promote(previous, key);
  else if (shown) codeWindows.open(key);
}

/** Records the session, turn and pending work of a mounted conversation. */
export function reportCodeView(id: string, state: CodeViewState) {
  const view = codeViews.find(item => item.id === id);
  const identityKey = state.identity && codeSessionKey(state.identity);
  if (!view || identityKey === codeIdentityKey(view) && state.running === view.running && state.busy === view.busy) return;
  const identity = state.identity &&
    { project: state.identity.project, worktree: state.identity.worktree, session: state.identity.session };
  const key = nextCodeViewKey(view, identityKey, state.running);
  const claimed = identityKey !== codeIdentityKey(view) ? identityKey : undefined;
  const shown = id === shownCodeView;
  codeViews = codeViews.flatMap(item => item.id === id
    ? [{ ...item, identity, key, running: state.running, busy: state.busy }]
    : claimed ? yieldCodeView(item, claimed) : [item]);
  placeCodeWindow(view.key, key, shown);
  keepCodeStarter();
  releaseClosedCodeViews();
}

export interface CodeConversationScope extends CodeSessionIdentity {
  readonly classification?: string;
}

/** Code shares Chat's selection path: show what this owner connection already opened, else open it. */
export function selectCodeConversation<T>(scope: CodeConversationScope, show: (opened: T) => void, open: () => void) {
  const { project, worktree, session, classification } = scope;
  const listed = codeSessionHistory.rows.some(row => row.project === project && row.worktree === worktree &&
    row.session === session && row.classification === classification);
  if (!listed) forgetOpenedConversation("code", { project, worktree, session, classification });
  return selectConversation("code", { project, worktree, session, classification }, show, open);
}

export function rememberCodeConversation(scope: CodeConversationScope, value: unknown) {
  const { project, worktree, session, classification } = scope;
  rememberOpenedConversation("code", { project, worktree, session, classification }, value);
}

export function forgetCodeConversation(scope: CodeConversationScope) {
  const { project, worktree, session, classification } = scope;
  forgetOpenedConversation("code", { project, worktree, session, classification });
}

export function forgetCodeConversations() {
  retainOpenedConversations("code", () => false);
}

export function codeSessionKey({ project, worktree, session }: CodeSessionIdentity) {
  return `${project}:${worktree}:${session}`;
}

/**
 * Like opening a Chat, opening a Code session shows its tab at once, adding one
 * when no view holds it; `null` shows the starter. Other tabs keep running.
 */
export function requestCodeSession(target: CodeSessionSummary | null) {
  if (target) openCodeSessionView(target);
  else showCodeStarter();
  navigateTo("code");
  if (!target) void tick().then(() => document.getElementById("code-start-prompt")?.focus());
}

function openCodeSessionView(target: CodeSessionSummary) {
  const key = codeSessionKey(target);
  if (!codeViewByKey(key)) codeViews = [...codeViews, createCodeView(target)];
  openCodeWindow(key);
}

/** Shows the open tab holding this session, or the starter when none does. */
export function setActiveCodeSession(active?: CodeSessionIdentity) {
  const key = active && codeSessionKey(active);
  if (key && codeWindows.tabs.includes(key)) openCodeWindow(key);
  else showCodeStarter();
}

export const refreshCodeSessions = codeSessionHistory.refresh;

function request(
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  const socket = new WebSocket(tidepoolSocketUrl());
  return new Promise((resolve, reject) => {
    let result: unknown;
    let error: Error | undefined;
    let settled = false;
    const finish = (reason?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
      socket.close();
      if (reason) reject(reason);
      else resolve(result);
    };
    const abort = () => finish(new DOMException("Request cancelled.", "AbortError"));
    const timeout = setTimeout(() => finish(Error("The gateway did not answer.")), 45_000);
    signal?.addEventListener("abort", abort, { once: true });
    socket.onopen = () => socket.send(JSON.stringify({ topic: "chat", type: "coding", request: payload }));
    socket.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      try {
        const event = JSON.parse(data);
        if (event.topic !== "coding") return;
        if (event.type === "coding_result") result = JSON.parse(String(event.text));
        if (event.type === "error") error = codeRequestError(event, "The gateway request failed.");
        if (event.type === "turn_end") {
          finish(error ?? (result === undefined ? Error("The gateway returned no Code result.") : undefined));
        }
      } catch {
        finish(Error("The gateway sent an invalid Code response."));
      }
    };
    socket.onerror = () => finish(Error("The gateway connection failed."));
    socket.onclose = () => finish(Error("The gateway connection closed."));
  });
}

export type CodeMention =
  | { readonly kind: "file"; readonly path: string }
  | { readonly kind: "agent"; readonly id: string }
  | ({ readonly kind: "skill" } & PromptSkillReference)
  | { readonly kind: "session"; readonly session: string; readonly title: string };

export async function listCodeCheckoutMentions(
  scope: CodeSessionIdentity,
  prefix: string,
  sessionQuery: string,
  signal: AbortSignal,
  target?: { sessionTarget?: string; skillTarget?: PromptSkillReference },
): Promise<CodeMention[]> {
  const result = await request({
    action: "files", ...scope, mention: true, prefix, sessionQuery, sessionReferences: true, ...target,
  }, signal) as {
    files?: unknown;
    sessions?: { session?: unknown; title?: unknown }[];
    agents?: { id?: unknown }[];
    skills?: unknown;
  };
  if (!Array.isArray(result?.files) || !result.files.every((path): path is string => typeof path === "string") ||
      !Array.isArray(result.sessions)) throw Error("The gateway sent an invalid reference list.");
  const mentions: CodeMention[] = result.files.map((path) => ({ kind: "file", path }));
  for (const item of result.sessions) {
    if (typeof item?.session === "string" && typeof item.title === "string") {
      mentions.push({ kind: "session", session: item.session, title: item.title });
    }
  }
  for (const item of Array.isArray(result.agents) ? result.agents : []) {
    if (typeof item?.id === "string" && /^[a-z][a-z0-9_-]{0,63}$/.test(item.id)) {
      mentions.push({ kind: "agent", id: item.id });
    }
  }
  for (const item of Array.isArray(result.skills) ? result.skills : []) {
    const skill = parsePromptSkillReference(item);
    if (skill) mentions.push({ kind: "skill", ...skill });
  }
  return mentions;
}

export async function readCodeFileTab(
  scope: CodeSessionIdentity,
  file: { path: string; start?: number; end?: number },
  signal: AbortSignal,
) {
  const result = await request({ action: "preview", ...scope, ...file, fileTab: true }, signal) as { content?: unknown };
  if (typeof result?.content !== "string") throw Error("The file preview is unavailable.");
  return result.content;
}

export interface CodeSessionResults {
  files: { path: string; added: number | null; removed: number | null; change?: "added" | "deleted" | "modified" }[];
  commits: { hash: string; subject: string }[];
}

export async function readCodeSessionResults(scope: CodeSessionIdentity, signal: AbortSignal) {
  const result = await request({ action: "session.results", ...scope }, signal) as CodeSessionResults;
  const count = (value: unknown) => value === null || typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(result?.files) || !result.files.every(file => typeof file?.path === "string" &&
      count(file.added) && count(file.removed) && (file.added === null) === (file.removed === null) &&
      (file.change === undefined || file.change === "added" || file.change === "deleted" || file.change === "modified")) ||
      !Array.isArray(result.commits) || !result.commits.every(commit => typeof commit?.hash === "string" &&
      /^[0-9a-f]{7,64}$/.test(commit.hash) && typeof commit.subject === "string")) {
    throw Error("Could not read the Code session results.");
  }
  return result;
}

export async function readCodeResultDiff(scope: CodeSessionIdentity, path: string, signal: AbortSignal) {
  const result = await request({ action: "session.results", ...scope, path }, signal) as { path?: string; diff?: string };
  if (result?.path !== path || typeof result.diff !== "string") throw Error("Could not read the file diff.");
  return result.diff;
}

export type CodeTranscriptPage<T> = {
  readonly entries: T[];
  readonly older?: string;
  readonly headId?: string;
};
type CodeTranscriptRebase<T> = CodeTranscriptPage<T> & { readonly changed: true };

export async function readOlderCodeTranscript<T>(
  scope: CodeSessionIdentity,
  before: string,
  expectedHead: string | null,
  signal: AbortSignal,
) {
  return await request({ action: "history", view: "timelinePage", ...scope, before, expectedHead }, signal) as
    CodeTranscriptPage<T> & { readonly changed?: true };
}

export async function findCodePrompts<T>(scope: CodeSessionIdentity, query: string, expectedHead: string | null, signal: AbortSignal) {
  return await request({ action: "history", view: "timelineSearch", ...scope, query, expectedHead }, signal) as
    CodeTranscriptRebase<T> | { readonly matches: { id: string; text: string }[]; readonly headId?: string };
}

/** Resolve an admitted first turn whose session ID was not received by this client. */
export async function codeFirstTurnSession(
  scope: Pick<CodeSessionIdentity, "project" | "worktree"> & { requestId: string },
  signal: AbortSignal,
) {
  const result = await request({ action: "turn_receipt", ...scope }, signal) as {
    requestId?: unknown; receipt?: { session?: unknown } | null;
  };
  if (result.requestId !== scope.requestId) throw Error("The gateway sent an invalid Code receipt.");
  return typeof result.receipt?.session === "string" ? result.receipt.session : undefined;
}

/** Saved owner questions for an opened session, read without occupying the Code turn socket. */
export async function listCodeQuestions<T>(scope: CodeSessionIdentity, signal: AbortSignal) {
  const result = await request({ action: "code_questions", ...scope }, signal) as { forms?: unknown };
  if (!Array.isArray(result?.forms)) throw Error("The gateway sent an invalid question list.");
  return result.forms as T[];
}

export async function markCodeSessionViewed(
  scope: CodeSessionIdentity,
  idle: number,
  signal: AbortSignal,
) {
  await request({ action: "session.view", ...scope, idle }, signal);
}

export async function previewCodeDeletion({ project, worktree, session }: CodeSessionIdentity) {
  const result = await request({ action: "session.delete.preview", project, worktree, session }) as {
    token?: string;
    disposition?: "conversation" | "checkout" | "retain-primary";
  };
  if (!/^[a-f0-9]{64}$/.test(result?.token ?? "") ||
    (result.disposition !== "conversation" && result.disposition !== "checkout" && result.disposition !== "retain-primary")) {
    throw Error("The Code deletion could not be reviewed.");
  }
  return { token: result.token!, disposition: result.disposition };
}

export async function updateCodeSession(
  { project, worktree, session }: CodeSessionIdentity,
  action: "archive" | "delete",
  signal?: AbortSignal,
  checkoutToken?: string,
) {
  await request({
    action: action + "_session", project, worktree, session,
    ...(action === "delete" && checkoutToken && { checkoutToken }),
  }, signal);
  const key = codeSessionKey({ project, worktree, session });
  retainOpenedConversations("code", location =>
    location.project !== project || location.worktree !== worktree || location.session !== session);
  codeSessionHistory.replace(codeSessionHistory.rows.filter(row => codeSessionKey(row) !== key));
  // An archived or deleted session leaves its tab, unlike a closed one.
  codeWindows.close(key);
  codeViews = codeViews.filter(view => codeIdentityKey(view) !== key);
  keepCodeStarter();
  refreshCodeSessions();
}

export interface CodePermission {
  readonly id: string;
  readonly tool: string;
  readonly resource: string;
}

export async function listCodePermissions(scope: CodeSessionIdentity, signal: AbortSignal) {
  const result = await request({ action: "session.permission.list", ...scope }, signal) as {
    data?: CodePermission[];
  };
  if (!Array.isArray(result?.data) || !result.data.every((entry) =>
    typeof entry?.id === "string" && typeof entry.tool === "string" &&
    typeof entry.resource === "string"
  )) throw Error("The gateway sent an invalid permission list.");
  return result.data;
}

export async function replyCodePermission(
  scope: CodeSessionIdentity,
  permissionId: string,
  decision: "once" | "reject",
  signal: AbortSignal,
) {
  await request({ action: "session.permission.reply", ...scope, permissionId, decision }, signal);
}

export async function approveCodeImageInput(
  scope: CodeSessionIdentity,
  sources: readonly import("../../../../src/core/image/content.ts").ChatFileSource[],
  signal?: AbortSignal,
) {
  const reply = await request({ action: "image_input", ...scope, sources }, signal) as { allowed?: boolean };
  if (reply?.allowed !== true) throw Error("Code image admission is unavailable.");
}

export async function requestCodePromptQueue<T>(
  scope: CodeSessionIdentity,
  operation: QueueOperation,
  options: QueueOptions<T>,
): Promise<QueueReply<T>> {
  return await request({ action: "prompt_queue", ...scope, operation, ...options }) as QueueReply<T>;
}

export async function searchCodeRepositories(query: string | undefined, signal: AbortSignal, cached = false) {
  const result = await request({ action: "code_repositories", query, ...(cached && { cached: true }) }, signal) as {
    repositories?: { name: string; defaultBranch?: string }[];
  };
  if (!Array.isArray(result?.repositories)) throw Error("The gateway sent no repository suggestions.");
  return result.repositories;
}

export interface CodeBranchModelStatus {
  readonly provider: string;
  readonly model: string;
}

export async function listCodeBranches(
  repository: string,
  page: number,
  signal: AbortSignal,
  options: { includeModels?: boolean } = {},
) {
  const result = await request({
    action: "code_branches", repository, page, ...(options.includeModels && { includeModels: true }),
  }, signal) as {
    repository?: string;
    defaultBranch?: string;
    branches?: string[];
    nextPage?: number;
    models?: unknown;
    modelStatus?: { provider?: unknown; model?: unknown };
  };
  if (result?.repository !== repository || typeof result.defaultBranch !== "string" ||
    (result.nextPage !== undefined && result.nextPage !== page + 1) ||
    !Array.isArray(result.branches) || !result.branches.every(branch => typeof branch === "string")) {
    throw Error("The gateway sent no branches for this repository.");
  }
  // Model references this repository's classification may use; absent when not requested or not sent.
  const models = options.includeModels && Array.isArray(result.models) &&
      result.models.every((reference): reference is string => typeof reference === "string" && reference.length > 0)
    ? [...new Set(result.models)]
    : undefined;
  const status = options.includeModels ? result.modelStatus : undefined;
  const modelStatus: CodeBranchModelStatus | undefined = status &&
      typeof status.provider === "string" && typeof status.model === "string"
    ? { provider: status.provider, model: status.model }
    : undefined;
  return { defaultBranch: result.defaultBranch, branches: result.branches, nextPage: result.nextPage, models, modelStatus };
}
