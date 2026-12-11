import { parsePromptSkillReference, type PromptSkillReference } from "../../../../src/core/conversation/skill_activation.ts";
import type { ClassificationLevel } from "../types.js";
import { navigateTo } from "./nav.svelte.js";
import { tidepoolSocketUrl } from "./websocket.svelte.js";
import {
  createConversationHistory, forgetOpenedConversation, listConversations, rememberOpenedConversation,
  retainOpenedConversations, selectConversation,
} from "./conversation_history.svelte.js";
import type { QueueOperation, QueueOptions, QueueReply } from "./prompt_queue.svelte.js";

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

export const codeNavigation = $state<{
  active?: CodeSessionIdentity;
  request?: { target: CodeSessionSummary | null };
}>({});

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
  },
);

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

export function requestCodeSession(target: CodeSessionSummary | null) {
  codeNavigation.request = { target };
  navigateTo("code");
}

export function setActiveCodeSession(active?: CodeSessionIdentity) {
  codeNavigation.active = active;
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
    let error: string | undefined;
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
        if (event.type === "error") error = String(event.message);
        if (event.type === "turn_end") {
          finish(error ? Error(error) : result === undefined ? Error("The gateway returned no Code result.") : undefined);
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

export async function searchCodeRepositories(query: string | undefined, signal: AbortSignal) {
  const result = await request({ action: "code_repositories", query }, signal) as {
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
