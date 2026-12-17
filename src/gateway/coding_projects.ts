/** @module gateway/coding_projects */

import {
  mentionedSkills,
  parsePromptSkillReference,
  parsePromptSkillReferences,
} from "../core/conversation/skill_activation.ts";
import { codePromptText, type CodeQueuedDraft } from "../core/conversation/code_prompt_text.ts";
import { savedUserPromptIndex } from "../core/conversation/history_visibility.ts";

import {
  clearPromptQueueEntries,
  conversationPromptQueue,
  promptQueueKey,
} from "../core/conversation/prompt_queue.ts";
import {
  CodePromptQueueError,
  codePromptQueueLock,
  codeQueuedPromptDelivered,
  codeQueueSteerState,
  deliverCodeQueueSteers,
  emptyCodePromptQueue,
  handleCodePromptQueue,
  type HeldCodeSteer,
  readQueuedCodeRun,
  releaseCodeQueueSteers,
  settleCodeQueuedPrompt,
} from "./code_prompt_queue.ts";
import {
  codeInboxActions,
  CodeInboxError,
  codeSyntheticTurnMessage,
  handleCodeInbox,
} from "./code_synthetic_inbox.ts";
import {
  codeSessionGenerateAction,
  CodeSessionGenerateError,
  generateCodeSession,
} from "./code_session_generate.ts";
import { checkoutFileLines, CheckoutReferenceError, parseCheckoutFileReferences } from "../core/conversation/checkout_file_references.ts";
import { attachmentBytes, MAX_CHAT_ATTACHMENTS, MAX_IMAGE_BYTES, type MessageContent } from "../core/image/content.ts";
import { hasCodePromptInput, parseCodeImages, validateCodeImages } from "./code_image_input.ts";
import { approveDraftInput, parseDraftFileSources } from "../core/security/chat_intake.ts";
import { parseCodeReviewComments } from "../core/conversation/code_review_comment.ts";
import { checkoutReviewPreview, resolveCodeReviewComments } from "./code_review.ts";
import { resolveCheckoutFiles } from "./code_checkout_files.ts";
import { codeSessionMentionIds, codeSessionTitleRank } from "../core/conversation/code_session_mentions.ts";
import { checkoutMentionWindow, matchesCheckoutMention } from "../core/conversation/checkout_mentions.ts";
import { attachmentPath, readWorkspaceAttachment } from "../exec/attachment_identity.ts";
import { ChatHistoryEditError, visibleChatHistoryMessage, visibleCompactionCheckpoints } from "./chat_history.ts";
import { checkpointOwnerCompaction } from "./chat_compaction.ts";
import {
  type ChannelId,
  restoreSession,
  type SessionId,
  updateTaint,
  type UserId,
} from "../core/types/session.ts";
import type { ChatSessionConfig } from "./chat_types.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import { createSessionEventLog, SessionLogError, type SessionTurnOutcome } from "../core/conversation/session_event_log.ts";
import { createMessageStore, type ConversationRecord } from "../core/conversation/mod.ts";
import {
  createInstructionEntryStore,
  InstructionEntryError,
  renderInstructionEntries,
  renderInstructionEntryChanges,
} from "../core/conversation/instruction_entries.ts";
import {
  deletedProjectSession,
  handleProjectTranscript,
  ProjectTranscriptError,
  nameProjectSession,
  publishedProjectSession,
  recoverProjectTranscripts,
  resetProjectTranscript,
} from "./project_transcripts.ts";
import {
  applyProjectEdits,
  listProjectSnapshots,
  predictJournaledFileMutation,
  projectChangeJournal,
  projectFileVersionDigest,
  readProjectSnapshotChanges,
  recoverProjectSnapshots,
  recoverProjectTurnSnapshot,
  restoreProjectSnapshot,
  type SnapshotChange,
} from "./project_snapshots.ts";
import { codeFileCheckpoints } from "./code_file_checkpoints.ts";
import { type FileVersion, readFileVersion, sameFileVersion } from "./project_file_versions.ts";
import { createLogger } from "../core/logger/mod.ts";
import { isAbsolute, join } from "@std/path";
import {
  codingNamePattern,
  type CodingProjectConfig,
  type CodingSessionDefaults,
  isCodingPath,
} from "../core/coding_config.ts";
import type { LlmProviderRegistry } from "../core/types/llm.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  parseClassification,
} from "../core/types/classification.ts";
import {
  codeBranchName,
  type CodeRepositories,
  CodeRepositoryConnectionError,
  CodeRepositoryRateLimitError,
  codingWorkspaceBase,
} from "./code_repositories.ts";
import { isChatProgressEvent } from "../core/types/chat_event.ts";
import type {
  ChatEventSender,
  CodePromptReceipt,
} from "../core/types/chat_event.ts";
import { createWorkspace } from "../exec/workspace.ts";
import type { OrchestratorFactory } from "../scheduler/service_types.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
  withChatSocket,
} from "../core/owner_socket.ts";
import {
  canSelectChatModel,
  chatDisplayModelName,
  findChatModel,
  withOwnerChatModel,
} from "./chat_models.ts";
import { currentModelProfileAllowlists, type ModelProfileAllowlistSource } from "../core/model_profile_selection.ts";
import { agentProfilePermitsTool } from "../agent/orchestrator/agent_profile_runtime.ts";
import {
  type AgentProfileRevision,
  isAgentProfileId,
  openAgentProfiles,
  renderAgentProfilePrompt,
} from "../core/agent_profiles.ts";
import { withReviewedAgentModel } from "../agent/providers/reviewed_agent_model.ts";
import {
  codeSessionAgentReader,
  codeSessionSelectionActions,
  CodeSessionSelectionError,
  type CodeSessionWorkingDirectory,
  createCodeSessionSelections,
  listCodeSessionAgents,
  listCodeSessionModels,
  resolveCodeSessionAgent,
  resolveCodeSessionModel,
} from "./code_session_model.ts";
import {
  codeSessionEnvironmentActions,
  CodeSessionEnvironmentError,
  createCodeSessionEnvironments,
  parseCodeSessionEnvironment,
} from "./code_session_environment.ts";
import { codeSessionPermissionActions, codeSessionPermissionScope } from "./code_session_permissions.ts";
import {
  codeSessionSkillActions,
  CodeSessionSkillError,
  type CodeSessionSkills,
  type CodeSkillActivation,
  codeSkillIdentity,
  composeCodeSkillActivations,
  isCodeSkillRevision,
} from "./code_session_skill.ts";
import { validSkillSelector } from "../tools/skills/operations/mod.ts";
import { redactCredentialLines, redactCredentialText } from "../core/logger/redactor.ts";
import { codeReplKey, createCodeReplTurn } from "./code_repl_store.ts";
import { generateConversationTitle } from "./conversation_title.ts";
import { retryStorageCleanup } from "./storage_cleanup.ts";
import {
  backgroundCodingJobs,
  codingJobInfo,
  createCodingJobStore,
  purgeCodingJobs,
  purgeWorktreeCodingJobs,
  hasLiveCodingJobs,
} from "./startup/factory/coding_job_store.ts";
import {
  createProjectInstructionDelivery,
  projectPath,
  readProjectInstructions,
  readProjectText,
} from "./project_instructions.ts";
import { projectSnapshot } from "./project_snapshot.ts";
import {
  codeTerminalModelOutputBytes,
  type CodeTerminalRequest,
  createCodeTerminals,
  isCodeTerminalRequest,
  ownerCodeTerminalScope,
} from "./code_terminals.ts";
import { listCodeSidebarSessions, searchCodeSidebarSessions } from "./code_sidebar.ts";
import { wantsSessionPage } from "./project_session_page.ts";
import { codeFormAnswer, codeFormPrompt, createCodeQuestionForms } from "./code_question_forms.ts";
import { ownerQuestionAvailable } from "./owner_question.ts";
import { recoverCodingBuildCheckouts } from "./startup/factory/coding_delegate_checkout.ts";
import { CodeSessionLifecycleError, createCodeSessionLifecycle } from "./code_session_lifecycle.ts";
import {
  cancelQueuedCodeMove,
  CodeQueuedMoveWaiting,
  CodeSessionMoveError,
  codeSessionLocationLock,
  moveCodeSession,
  movedCodeRequest,
  movedCodeSession,
  queueCodeSessionMove,
  readQueuedCodeMove,
  queuedCodeMoveKey,
  queuedCodeMoveReceiptKey,
} from "./code_session_move.ts";
import {
  type CodeRecoveryTurn,
  CodeTurnRecoveryError,
  codeRecoveryDigest,
  createCodeTurnRecovery,
} from "./code_turn_recovery.ts";
import { createCodeTurnAdmission } from "./code_turn_admission.ts";
import {
  CodeTurnRevertError,
  CodeTurnTransitionConflict,
  createCodeTurnReverts,
} from "./code_turn_revert.ts";
import {
  codeContextUsage,
  codeTurnUsageRecord,
  codeUsagePrefix,
  codeUsageStats,
  CodeUsageQueryError,
  createCodeToolTally,
  parseCodeContextQuery,
  parseCodeStatsQuery,
  recordCodeUsage,
} from "./code_usage.ts";

import { codeWorktreeCatalogKey, CodeWorktreeError, createProjectWorktreeActions, managedProjectWorktree } from "./project_worktrees.ts";
import {
  codeFileRewindEnabled, codeFileRewindKey, codeFileView, fileRewindOwner, fileRewindStatus,
  type RewindCheckpoint, hiddenEdits, moveCodeFileCursor, purgeCodeFileView, releaseForkedFileView, retainedFileCheckpoints,
} from "./code_file_rewind.ts";
import { createCodeSessionResults, codeSessionResultsKey } from "./code_session_results.ts";
import { createCodeWorkspaceCleanup } from "./code_workspace_cleanup.ts";

interface ProjectRequest extends Readonly<Record<string, unknown>> {
  readonly action?: string;
  readonly project?: string;
  readonly worktree?: string;
  readonly session?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly agent?: string;
  readonly directory?: string;
  readonly mode?: string;
  /** An owner-activated installed skill, loaded and authorized at use. */
  readonly skill?: string;
  /** The reviewed SKILL.md revision the owner selected. */
  readonly skillRevision?: string;
}

function serializeCodeChange(value: unknown): string {
  return JSON.stringify(value, (key, item) => {
    if (key === "path" && typeof item === "string") {
      return redactCredentialText(item);
    }
    if ((key === "files" || key === "paths") && Array.isArray(item)) {
      return item.map((file) =>
        typeof file === "string" ? redactCredentialText(file) : file
      );
    }
    return item;
  });
}

function name(value: unknown): value is string {
  return typeof value === "string" && codingNamePattern.test(value);
}

const log = createLogger("coding-projects");
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const receiptPrefix = "coding-last-turn:";
/** An owner's plain follow-up: text, or the inline continuation, with no attachment, skill or override. */
const plainFollowUpFields = new Set([
  "action", "project", "worktree", "session", "requestId", "prompt", "mode",
  "directory", "continueMessageId", "ownerQuestionForms", "clipboard", "upload",
]);
const savedContinuationFields = new Set([
  "action", "project", "worktree", "session", "requestId", "continueMessageId", "mode", "ownerQuestionForms",
]);

function isSavedCodePrompt(
  row: ConversationRecord | undefined,
  id: unknown,
): row is ConversationRecord {
  return typeof id === "string" && uuid.test(id) && !!row &&
    row.role === "user" && row.message_id === id && !row.compacted && !row.multimodal_content &&
    !row.workerResultId && !row.triggerSource && !!row.content.trim() &&
    row.content.length <= 100_000 && !codeSessionMentionIds(row.content).length;
}

const transitionInspection = new Set([
  "status",
  "diff",
  "worktrees",
  "files",
  "preview",
  "snapshots",
  "sessions",
  "history",
  "export",
  "usage",
  "commands",
  "terminal_read",
  "terminal_resize",
  "terminal_close",
  "terminal_list",
  "session.revert.status",
]);
const stagedRevertActions = new Set([
  "session.revert.stage",
  "session.revert.clear",
  "session.revert.commit",
  "session.revert.status",
]);
/** Owner Code RPC names matching the upstream session instruction entry endpoints. */
const instructionEntryActions = new Set([
  "session.instructions.entry.list",
  "session.instructions.entry.put",
  "session.instructions.entry.remove",
]);
type TurnOutcome =
  | "running"
  | "interrupted"
  | "completed"
  | "stopped"
  | "failed";
interface TurnReceipt {
  readonly outcome: TurnOutcome;
  readonly snapshot?: string;
  readonly recoverySnapshot?: string;
  readonly originalSnapshot?: string;
}

async function runGitBytes(args: string[], cwd: string, signal?: AbortSignal) {
  const result = await new Deno.Command("git", {
    args: [
      "--no-pager",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    cwd,
    clearEnv: true,
    env: {
      ...Object.fromEntries(
        ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"]
          .flatMap((key) => {
            const value = Deno.env.get(key);
            return value ? [[key, value]] : [];
          }),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
    stdout: "piped",
    stderr: "piped",
    signal,
  }).output();
  if (!result.success && !(args.includes("--no-index") && result.code === 1)) {
    throw new Error("Git could not complete the project operation.");
  }
  return result.stdout;
}

async function runGit(args: string[], cwd: string, signal?: AbortSignal, maxChars = 131_072) {
  return new TextDecoder().decode(await runGitBytes(args, cwd, signal)).slice(0, maxChars);
}

/** Checkout paths that differ from HEAD or are untracked; ignored files are excluded. */
async function readCheckoutStatusPaths(repo: string, signal?: AbortSignal) {
  const raw = await runGit(
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"],
    repo, signal, Infinity,
  );
  return new Set(raw.split("\0").filter(Boolean).map((entry) => entry.slice(3)).filter(isCodingPath));
}

/** A regular file's committed version, null when absent, undefined when not a regular file. */
async function readCommittedFileVersion(
  repo: string,
  path: string,
  options: { readonly head?: string; readonly signal?: AbortSignal },
): Promise<FileVersion | null | undefined> {
  if (!options.head) return null;
  const entry = await runGit(["ls-tree", "-z", options.head, "--", path], repo, options.signal);
  if (!entry) return null;
  const mode = /^(100644|100755) blob [0-9a-f]+\t/.exec(entry)?.[1];
  if (!mode) return undefined;
  const bytes = await runGitBytes(["cat-file", "blob", `${options.head}:${path}`], repo, options.signal);
  return { content: bytes.toBase64(), executable: mode === "100755" };
}

/** Journal one changed checkout file; a file that cannot be journaled is logged and left out. */
async function journalCommandChange(
  repo: string,
  journal: { recordCommandChange(path: string, before: FileVersion | null): Promise<void> },
  change: { readonly path: string; readonly before: () => Promise<FileVersion | null | undefined> },
) {
  try {
    const before = await change.before();
    const after = before === undefined ? undefined : await readJournalableVersion(repo, change.path);
    if (before === undefined || after === undefined || sameFileVersion(before, after)) return;
    await journal.recordCommandChange(change.path, before);
  } catch (err) {
    log.warn("Code command file capture could not journal a checkout file", {
      operation: "journalCommandChange", path: change.path, err,
    });
  }
}

/** Journal the checkout files one live-checkout command adds, changes, or deletes. */
export async function beginCheckoutCommandJournal(
  repo: string,
  journal: { recordCommandChange(path: string, before: FileVersion | null): Promise<void> },
  signal?: AbortSignal,
) {
  const head = await runGit(["rev-parse", "--verify", "HEAD"], repo, signal).then((value) => value.trim(), (err) => {
    log.info("Code command file capture found no HEAD commit", { operation: "beginCheckoutCommandJournal", err });
    return undefined;
  });
  const dirty = await readCheckoutStatusPaths(repo, signal);
  const versions = new Map<string, FileVersion | null | undefined>();
  for (const path of dirty) versions.set(path, await readJournalableVersion(repo, path));
  return async () => {
    for (const path of new Set([...dirty, ...await readCheckoutStatusPaths(repo, signal)])) {
      await journalCommandChange(repo, journal, {
        path,
        before: async () => dirty.has(path) ? versions.get(path) : await readCommittedFileVersion(repo, path, { head, signal }),
      });
    }
  };
}

/** Read a checkout file version, or undefined (logged) when it cannot be journaled. */
async function readJournalableVersion(repo: string, path: string) {
  try {
    return await readFileVersion(repo, path);
  } catch (err) {
    log.warn("Code command file capture skipped an unreadable checkout file", {
      operation: "readJournalableVersion", path, err,
    });
    return undefined;
  }
}

/**
 * Create the owner coding-project executor. A getter for `projectConfig` is
 * read once per request, so a reloaded project map applies to the next
 * request while a running one keeps its snapshot.
 */
export function createCodingProjects(
  baseDir: string,
  projectConfig: Readonly<Record<string, CodingProjectConfig>> | (() => Readonly<Record<string, CodingProjectConfig>>),
  factory: OrchestratorFactory & { readonly codeSkills?: CodeSessionSkills },
  registry: LlmProviderRegistry,
  storage: StorageProvider,
  live?: ModelProfileAllowlistSource,
  repositoryOptions?: {
    readonly defaults?: CodingSessionDefaults;
    readonly repositories?: CodeRepositories;
    readonly resourceReader?: ReturnType<typeof import("../mcp/resources.ts").createMcpResourceReader>;
    readonly documentationLookup?: ReturnType<typeof import("../mcp/code_documentation.ts").createMcpDocumentationLookup>;
    readonly hookRunner?: ChatSessionConfig["hookRunner"];
    readonly inputClassifications?: () => {
      readonly clipboard: ClassificationLevel;
      readonly uploads: ClassificationLevel;
    };
  },
) {
  const repositories = repositoryOptions?.repositories;
  const active = new Set<string>();
  const activeModelStatus = new Map<string, () => ReturnType<typeof modelStatus>>();
  const lifecycle = createCodeSessionLifecycle(storage);
  const removing = new Set<string>();
  const terminals = createCodeTerminals();
  const admissions = createCodeTurnAdmission(storage);
  const questionForms = createCodeQuestionForms(storage);
  const turns = new WeakMap<
    object,
    {
      key: string;
      session: string;
      guidance: string[];
      /** Queued prompts handed to this turn as steering, not yet settled. */
      steers: string[];
      /** Steers committed at a boundary whose text the model loop has not taken. */
      held: Map<string, HeldCodeSteer>;
      open: boolean;
    }
  >();
  const background = new Map<string, {
    key: string;
    controller: AbortController;
    status: "running" | "finished" | "failed" | "cancelled";
    result?: Extract<
      import("../core/types/chat_event.ts").ChatEvent,
      { type: "coding_result" }
    >;
  }>();
  const messages = createMessageStore(storage);
  const turnRecovery = createCodeTurnRecovery(storage, messages);
  const sessionLog = createSessionEventLog(storage);
  const instructionEntries = createInstructionEntryStore(storage);
  const selections = createCodeSessionSelections(storage);
  const remoteModelRouteAvailable = (classification: ClassificationLevel) =>
    (classification !== "CONFIDENTIAL" && classification !== "RESTRICTED") ||
    !!registry.getClassificationOverride?.(classification) ||
    Object.hasOwn(currentModelProfileAllowlists(live) ?? {}, classification);
  function modelStatus(
    route: LlmProviderRegistry | undefined,
    taint: ClassificationLevel,
  ) {
    try {
      const snapshot = route?.snapshotForTurn?.() ?? route;
      const override = snapshot?.getClassificationOverride?.(taint);
      const target = Object.hasOwn(currentModelProfileAllowlists(live) ?? {}, taint)
        ? override
        : snapshot?.requireExactClassification
        ? snapshot.getForClassification(taint)
        : taint === "CONFIDENTIAL" || taint === "RESTRICTED"
        ? override
        : override ?? snapshot?.getForClassification(taint) ?? snapshot?.getDefault();
      return {
        provider: target?.name ?? "",
        model: chatDisplayModelName(target) ?? "",
        taint,
      };
    } catch {
      return { provider: "", model: "", taint };
    }
  }
  const environments = createCodeSessionEnvironments();
  // The same reviewed profile store Chat uses; Code adds no profile system.
  const agentProfiles = openAgentProfiles(baseDir);
  const savedModelStatus = (
    saved: Awaited<ReturnType<typeof selections.read>>,
    classification: ClassificationLevel,
    configured?: CodingProjectConfig,
  ) => {
    try {
      if (!configured && !remoteModelRouteAvailable(classification)) {
        return modelStatus(undefined, classification);
      }
      const reference = saved.model ?? configured?.model;
      const selected = reference === undefined
        ? undefined
        : resolveCodeSessionModel(registry, reference, classification, live);
      const owner = withOwnerChatModel(registry, () => selected, live);
      if (saved.agent === undefined) return modelStatus(owner, classification);
      const profile = resolveCodeSessionAgent(agentProfiles, saved.agent, registry, classification, live);
      return modelStatus(withReviewedAgentModel(
        owner,
        codeSessionAgentReader(agentProfiles, profile, registry, classification, live),
        live,
      ), classification);
    } catch {
      return modelStatus(undefined, classification);
    }
  };

  const reverts = createCodeTurnReverts(storage, messages);
  const results = createCodeSessionResults(storage);
  const purgeCodeHistory = async (channel: string, preserveRevisions = false) => {
    if (!channel.startsWith("coding:")) return;
    await navigator.locks.request(codeSessionResultsKey(channel), () => storage.delete(codeSessionResultsKey(channel)));
    const [, project, tree, level, session] = channel.split(":");
    if (name(project) && name(tree) && parseClassification(level).ok && uuid.test(session)) {
      await codeFileCheckpoints(join(await Deno.realPath(baseDir), "coding-snapshots", project, tree, level.toLowerCase()), session).clear();
    }
    const previousView = await codeFileView(storage, channel);
    await purgeCodeFileView(storage, channel);
    if (!previousView.enabled && await storage.get("session-id:" + channel)) {
      await storage.set(codeFileRewindKey(channel), JSON.stringify({ enabled: false, fileCursor: null }));
    }
    environments.purge(channel);
    await storage.delete(codeReplKey(channel));
    const sessionIndex = channel.lastIndexOf(":");
    await terminals.closeScope(ownerCodeTerminalScope(
      channel.slice(0, sessionIndex + 1),
      channel.slice(sessionIndex + 1),
    ));
    if (!preserveRevisions) await reverts.discardEditedHistory(channel, true);
    await storage.delete(receiptPrefix + channel);
    await questionForms.purge(channel);
    await sessionLog.purge(channel);
    await lifecycle.purge(channel);
    await storage.delete(queuedCodeMoveKey(channel));
    await storage.delete(queuedCodeMoveReceiptKey(channel));
    await turnRecovery.purge(channel.slice(0, channel.lastIndexOf(":") + 1), channel.slice(channel.lastIndexOf(":") + 1));
    await storage.delete(codeUsagePrefix + channel);
    await purgeCodingJobs(storage, channel);
    if (!preserveRevisions && await deletedProjectSession(storage, "session-id:" + channel)) {
      await admissions.discardDeletedSession(channel.slice(0, sessionIndex + 1), channel.slice(sessionIndex + 1));
      await checkoutCleanup.finish(channel);
    }
  };
  const listedWorktreeSessions = async (prefix: string) =>
    (await storage.list("session-id:" + prefix))
      .map((key) => key.slice("session-id:".length + prefix.length))
      .filter((id) => uuid.test(id)).sort();
  const purgeWorktree = async (prefix: string) => {
    const [, project, tree, level] = prefix.split(":");
    const classification = parseClassification(level);
    if (!name(project) || !name(tree) || tree === "main" || !classification.ok) {
      throw Error("Invalid worktree scope.");
    }
    await terminals.closeScope(prefix, true);
    for (const session of await listedWorktreeSessions(prefix)) {
      await handleProjectTranscript(
        { action: "delete_session", session },
        prefix,
        classification.value,
        storage,
        messages,
        undefined,
        purgeCodeHistory,
        false,
        {},
      );
    }
    await recoverProjectTranscripts(storage, messages, purgeCodeHistory);
    await purgeCheckoutArtifacts(prefix);
  };
  async function purgeCheckoutArtifacts(prefix: string) {
    const [, project, tree, level] = prefix.split(":");
    if (!name(project) || !name(tree) || !parseClassification(level).ok) {
      throw Error("Invalid worktree scope.");
    }
    await terminals.closeScope(prefix, true);
    await purgeWorktreeCodingJobs(storage, prefix);
    await admissions.purge(prefix);
    for (const key of await storage.list(promptQueueKey(prefix))) {
      await storage.delete(key);
    }
    const snapshots = join(
      await Deno.realPath(baseDir),
      "coding-snapshots",
      project,
      tree,
      level.toLowerCase(),
    );
    const real = await Deno.realPath(snapshots).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
    if (real !== undefined) {
      if (real !== snapshots) throw Error("The snapshot directory is invalid.");
      await Deno.remove(snapshots, { recursive: true });
    }
  }
  const checkoutCleanup = createCodeWorkspaceCleanup(
    baseDir, storage, (args, cwd) => runGit(args, cwd), purgeCheckoutArtifacts,
  );
  const worktreeAction = createProjectWorktreeActions({
    storage,
    branchName: codeBranchName,
    sessions: listedWorktreeSessions,
    purge: purgeWorktree,
    afterRemoval: checkoutCleanup.finishOrphan,
  });
  const transcriptRecovery = recoverProjectTranscripts(storage, messages, purgeCodeHistory)
    .then(checkoutCleanup.recoverOrphans);

  async function execute(
    input: unknown,
    deliver: ChatEventSender,
    signal?: AbortSignal,
  ): Promise<void> {
    const initiatingOwner = captureOwnerSocket();
    const initiatingSignal = signal;
    let current = initiatingOwner;
    if (
      !current() || !input || typeof input !== "object" || Array.isArray(input)
    ) return;
    const projects = typeof projectConfig === "function" ? projectConfig() : projectConfig;
    const defaults = repositoryOptions?.defaults;
    let request = input as ProjectRequest;
    const supportsQuestionForms = request.ownerQuestionForms === true;
    let send: ChatEventSender = (event) => {
      if (event.type === "error" && request.action === "steer") {
        deliver({ type: "coding_steer_rejected", message: event.message });
      } else if (event.type === "error" && request.action === "code_send_now") {
        deliver({ type: "coding_send_now_rejected", message: event.message });
      } else if (event.type === "error" && request.action === "code_question_reply" &&
        typeof request.nonce === "string" && uuid.test(request.nonce)) {
        deliver({ type: "owner_question_invalid", nonce: request.nonce, message: "The question is unavailable." });
      } else deliver(event);
    };
    const endpoint = authenticatedChatEndpoint();
    const checked = () => {
      signal?.throwIfAborted();
      if (!current()) throw new Error("The owner connection expired.");
    };
    const access = { checked, get signal() { return signal; } };
    if (request.action === "code_sessions" || request.action === "session.active" && request.project === undefined) {
      if (!endpoint) return;
      try {
        const options = {
          baseDir,
          projects,
          repositories,
          storage,
          messages,
          access,
          available: (project: string, worktree: string) => !removing.has(project + ":" + worktree),
        };
        const result = request.action === "code_sessions" && wantsSessionPage(request)
          ? await searchCodeSidebarSessions({
            ...options, request,
          })
          : await listCodeSidebarSessions({
            ...options,
            reuseRepositoryAuthority: request.action === "code_sessions",
            includeTimeline: request.action === "code_sessions" && request.includeTimeline === true,
            ...(request.action === "code_sessions" && request.includeModelStatus === true && {
              async modelStatus({project, worktree, session, classification}) {
                const channel = `coding:${project}:${worktree}:${classification}:${session}`;
                const pointer = "session-id:" + channel;
                const before = await publishedProjectSession(storage, pointer);
                if (!before) return;
                const saved = await selections.read(channel);
                const configured = Object.hasOwn(projects, project) ? projects[project] : undefined;
                const route = savedModelStatus(saved, classification, configured);
                if (await publishedProjectSession(storage, pointer) === before) return route;
              },
            }),
          });
        checked();
        const sessions = result.sessions.filter(({ project, worktree }) => options.available(project, worktree));
        send({
          type: "coding_result",
          project: "",
          text: JSON.stringify(request.action === "session.active"
            ? {
              data: Object.fromEntries(sessions.flatMap(({ project, worktree, classification, session }) =>
                lifecycle.active(`coding:${project}:${worktree}:${classification}:${session}`)
                  ? [[session, { type: "running" }]]
                  : []
              )),
            }
            : { ...result, sessions }),
        });
      } catch {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: "The Code sessions could not be loaded.",
          });
        }
      }
      return;
    }
    if (
      request.action === "code_repositories" ||
      request.action === "code_branches" ||
      request.action === "code_fork" ||
      request.action === "code_fork_status" ||
      request.action === "code_start" ||
      request.action === "code_workspaces"
    ) {
      if (
        ["code_branches", "code_fork", "code_fork_status"].includes(
          request.action,
        ) && !endpoint
      ) return;
      try {
        checked();
        if (!repositories) throw new Error("GitHub is unavailable.");
        let result;
        switch (request.action) {
          case "code_repositories":
            if (request.cached === true && (!endpoint || request.query !== undefined)) return;
            result = {
              repositories: request.query === undefined
                ? await repositories.repositories(access, request.cached === true)
                : await repositories.search(request.query, access),
            };
            break;
          case "code_workspaces":
            result = { workspaces: await repositories.workspaces(access) };
            break;
          case "code_branches":
            result = await repositories.branches(
              request.repository,
              request.query,
              access,
              request.page,
              request.includeModels === true
                ? (classification) => {
                  const route = remoteModelRouteAvailable(classification) ? registry : undefined;
                  const { provider, model } = modelStatus(route, classification);
                  return {
                    models: listCodeSessionModels(registry, classification, live),
                    modelStatus: { provider, model },
                  };
                }
                : undefined,
            );
            break;
          case "code_fork":
            result = await repositories.fork(
              request.repository,
              access,
              request.branch,
            );
            break;
          case "code_fork_status":
            result = await repositories.forkStatus(
              request.repository,
              access,
              request.branch,
            );
            break;
          case "code_start":
            result = await repositories.start(
              request.repository,
              access,
              request.branch,
            );
        }
        checked();
        send({
          type: "coding_result",
          project: "project" in result ? result.project : "",
          text: JSON.stringify(result),
        });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            ...(error instanceof CodeRepositoryRateLimitError && {retryAt: error.retryAt}),
            message: error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The Code operation could not be completed. Check the GitHub connection and repository access.",
          });
        }
      }
      return;
    }
    if (request.action === "list") {
      send({
        type: "coding_result",
        project: "",
        text: JSON.stringify(
          Object.entries(projects).map(([id, config]) => ({
            id,
            classification: config.classification,
          })),
        ),
      });
      return;
    }
    const project = request.project;
    const tree = request.worktree ?? "main";
    if (!name(project) || !name(tree)) {
      send({
        type: "error",
        message: "Choose a configured coding project and worktree.",
      });
      return;
    }
    await transcriptRecovery;
    if (!current() || signal?.aborted) return;
    const configured = Object.hasOwn(projects, project)
      ? projects[project]
      : undefined;
    let connectionFailure: CodeRepositoryConnectionError | undefined;
    const remote = configured ? undefined : await repositories?.authorize(
      project,
      tree,
      access,
    ).catch((error) => {
      if (error instanceof CodeRepositoryConnectionError) {
        connectionFailure = error;
      }
      return undefined;
    });
    if (!current() || signal?.aborted) return;
    const classification = configured?.classification ?? remote?.classification;
    if (!classification) {
      send({
        type: "error",
        ...(connectionFailure instanceof CodeRepositoryRateLimitError && {retryAt: connectionFailure.retryAt}),
        message: connectionFailure?.message ??
          "The coding workspace is unavailable.",
      });
      return;
    }
    if (request.action === "history" && request.expectedClassification !== undefined &&
      request.expectedClassification !== classification) {
      send({ type: "error", message: "The Code session classification changed." });
      return;
    }
    const config = {
      ...configured,
      subagent_depth: configured?.subagent_depth ?? defaults?.subagent_depth,
      format_on_edit: configured?.format_on_edit ?? defaults?.format_on_edit,
      classification,
    };
    const defaultMode = config.mode ?? "build";
    // Every conversation and receipt is bound to one classified checkout.
    const channelPrefix = `coding:${project}:${tree}:${classification}:`;
    const key = `${project}:${tree}`;
    if (removing.has(key)) {
      send({ type: "error", message: "The worktree is being removed." });
      return;
    }
    const authorize = async (scope: typeof access) => {
      scope.checked();
      if (remote) {
        const authorized = await repositories?.authorize(project, tree, scope);
        if (!authorized || authorized.classification !== classification) {
          throw new Error("GitHub repository access is unavailable.");
        }
      }
      scope.checked();
    };
    const reauthorize = () => authorize(access);
    const authorizeForm = async (
      session: import("../core/types/session.ts").SessionState,
      direction: "question" | "answer",
      content: string,
    ) => {
      await reauthorize();
      if (!repositoryOptions?.hookRunner || redactCredentialText(content) !== content) return false;
      const metadata = direction === "question"
        ? { destination: "owner_chat", target_classification: classification }
        : { source_type: "OWNER" };
      const decision = await repositoryOptions.hookRunner.evaluateHook(
        direction === "question" ? "PRE_OUTPUT" : "PRE_CONTEXT_INJECTION",
        { session, input: { ...metadata, content }, auditInput: metadata },
      );
      return current() && !signal?.aborted && decision.allowed && decision.action === "ALLOW";
    };
    /** The saved selection, whether it still validates, and the choices for this classification. */
    const selectionSummary = async (channel: string) => {
      const saved = await selections.read(channel);
      let problem: string | undefined;
      try {
        if (saved.model !== undefined) {
          resolveCodeSessionModel(registry, saved.model, classification, live);
        }
        if (saved.agent !== undefined) {
          resolveCodeSessionAgent(
            agentProfiles,
            saved.agent,
            registry,
            classification,
            live,
          );
        }
      } catch (error) {
        problem = error instanceof CodeSessionSelectionError
          ? error.message
          : "The session selection is unavailable.";
      }
      let agents: ReturnType<typeof listCodeSessionAgents> = [];
      try {
        agents = listCodeSessionAgents(
          agentProfiles,
          registry,
          classification,
          live,
        );
      } catch {
        // The profile store is optional; models remain selectable without it.
      }
      const activeStatus = activeModelStatus.get(channel)?.();
      const nextStatus = savedModelStatus(saved, classification, configured);
      return {
        ...saved,
        ...(problem && { problem }),
        models: listCodeSessionModels(registry, classification, live),
        agents,
        defaultMode,
        status: activeStatus ?? nextStatus,
        ...(activeStatus && { nextStatus }),
      };
    };
    if (["code_question_attach", "code_question_reply", "code_question_get", "code_questions"].includes(request.action ?? "")) {
      const action = request.action;
      const id = request.requestId;
      if (!endpoint || !signal ||
        (request.session !== undefined && (typeof request.session !== "string" || !uuid.test(request.session)))) return;
      const requestId = typeof id === "string" && uuid.test(id) ? id.toLowerCase() : undefined;
      const turn = requestId && questionForms.getTurn(channelPrefix, requestId);
      const nonce = typeof request.nonce === "string" && uuid.test(request.nonce) ? request.nonce : undefined;
      const sessionId = request.session;
      const invalid = (message: string) => {
        if (nonce) send({ type: "owner_question_invalid", nonce, message });
      };
      try {
        const base = await codingWorkspaceBase(baseDir);
        const repo = join(base, project, tree, classification.toLowerCase(), "repo");
        if (await Deno.realPath(repo) !== repo) throw Error("Invalid checkout.");
        await reauthorize();
        if (action === "code_question_attach") {
          if (turn && (sessionId === undefined || sessionId === turn.session) &&
              await turn.attach({ endpoint, current, deliver, signal })) {
            await turn.wait(signal);
            return;
          }
          send({ type: "code_question_unavailable" });
          return;
        }
        if (action === "code_question_reply" && nonce && turn && turn.session === sessionId) {
          await turn.reply(endpoint, nonce, request.answer, request.clipboard === true);
          return;
        }
        if (!sessionId) return;
        const channel = channelPrefix + sessionId;
        const pointer = await publishedProjectSession(storage, "session-id:" + channel);
        const savedId = pointer && JSON.parse(pointer).id;
        if (typeof savedId !== "string" || !uuid.test(savedId)) throw Error("Invalid session.");
        const session = updateTaint(restoreSession({
          id: savedId as SessionId,
          channelId: channel as ChannelId,
          userId: "owner" as UserId,
        }), classification, "Code question form");
        if (action === "code_questions") {
          const forms = [];
          for (const record of (await questionForms.list(channel)).filter((record) => record.status === "pending")) {
            if (!await authorizeForm(session, "question", codeFormPrompt(record.form))) continue;
            forms.push({
              nonce: record.nonce,
              form: record.form,
              live: !!questionForms.getTurn(channelPrefix, record.form.requestId),
            });
          }
          checked();
          send({ type: "coding_result", project, session: sessionId, text: JSON.stringify({ forms }) });
          return;
        }
        if (!nonce) return;
        const record = await questionForms.get(channel, nonce);
        if (!record || (requestId && requestId !== record.form.requestId)) {
          send({ type: "owner_question_closed", nonce });
          return;
        }
        if (action === "code_question_get") {
          const value = JSON.stringify({ nonce, form: record.form, status: record.status, answer: record.answer });
          if (!await authorizeForm(session, "question", value)) return;
          send({ type: "coding_result", project, session: sessionId, text: value });
          return;
        }
        const live = questionForms.getTurn(channelPrefix, record.form.requestId);
        if (live) {
          await live.reply(endpoint, nonce, request.answer, request.clipboard === true);
          return;
        }
        if (record.status !== "pending") {
          send({ type: "owner_question_closed", nonce, status: record.status });
          return;
        }
        const skipped = request.answer === null;
        if (!skipped && request.clipboard === true) {
          const level = repositoryOptions?.inputClassifications?.().clipboard;
          if (!level || !canFlowTo(level, classification)) {
            invalid("The workspace classification policy blocks this clipboard input.");
            return;
          }
        }
        const answer = skipped ? null : codeFormAnswer(record.form, request.answer);
        if (!skipped && answer === null) {
          invalid("Answer every question before submitting.");
          return;
        }
        if (answer !== null && !await authorizeForm(session, "answer", answer)) {
          invalid("The answer was withheld by policy.");
          return;
        }
        await reauthorize();
        if (await questionForms.settle(channel, record, answer)) {
          send({ type: "owner_question_closed", nonce, status: skipped ? "cancelled" : "answered" });
        } else send({ type: "owner_question_closed", nonce });
      } catch {
        if (current() && !signal.aborted) {
          if (action === "code_question_attach") send({ type: "code_question_unavailable" });
          else if (action === "code_question_reply") invalid("The question is unavailable.");
          else send({ type: "error", message: "The Code questions are unavailable." });
        }
      }
      return;
    }
    if (request.action === "code_worktree") {
      if (!endpoint) return;
      try {
        await reauthorize();
        const root = await codingWorkspaceBase(baseDir);
        const projectDirectory = join(root, project);
        const classDirectory = classification.toLowerCase();
        const worktreePath = (worktree: string) => join(projectDirectory, worktree, classDirectory, "repo");
        const main = worktreePath("main");
        if (!await managedProjectWorktree(main, worktreePath(tree))) throw Error("The Code checkout is unavailable.");
        const result = await worktreeAction(request, {
          main, project, projectDirectory, classification, worktreePath,
          checked, reauthorize,
          git: (args, cwd) => runGit(args, cwd, signal),
          ...(remote && repositories && {
            async branchCheckout(branch, use) {
              await repositories.withBranchCheckout(project, branch, access, use);
            },
            async remoteBranches() {
              const result = await repositories.branches(remote.repository, request.query, access, request.page);
              await reauthorize();
              return result;
            },
          }),
          async prepare(target) {
            await createWorkspace({ basePath: projectDirectory, agentId: target });
            const parent = join(projectDirectory, target, classDirectory);
            if (await Deno.realPath(parent) !== parent) throw Error("The checkout path is invalid.");
          },
          async lock(target, operation) {
            const keys = [...new Set([project + ":main", key, project + ":" + target])];
            if (keys.some((entry) => active.has(entry))) throw new CodeWorktreeError("The project worktree is busy.");
            for (const entry of keys) active.add(entry);
            const removingKey = project + ":" + target;
            if (request.operation === "remove" && request.apply === true) removing.add(removingKey);
            try {
              const pending = await reverts.pending(`coding:${project}:${target}:${classification}:`);
              if (pending) throw new CodeWorktreeError("Resolve the pending Code turn before changing this worktree.");
              return await operation();
            } finally {
              removing.delete(removingKey);
              for (const entry of keys) active.delete(entry);
            }
          },
        });
        checked();
        send({ type: "coding_result", project, text: JSON.stringify(result) });
        return;
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({ type: "error", message: error instanceof CodeWorktreeError || error instanceof CodeRepositoryConnectionError
            ? error.message : "The Code worktree operation failed." });
        }
      }
      return;
    }
    const moveWorkspace = async (destination: string, session: string, afterTurn = false) => {
      const destinationKey = project + ":" + destination;
      const keys = [key, destinationKey];
      const root = join(await codingWorkspaceBase(baseDir), project);
      const repo = (worktree: string) => join(root, worktree, classification.toLowerCase(), "repo");
      const source = { project, worktree: tree, channelPrefix, classification, repository: repo(tree) };
      const target = {
        project, worktree: destination, classification, repository: repo(destination),
        channelPrefix: `coding:${project}:${destination}:${classification}:`,
      };
      const channel = channelPrefix + session;
      const location = { project, worktree: destination, session };
      const repositoryAuthority = (workspace: NonNullable<typeof remote>) =>
        JSON.stringify([workspace.repositoryId, workspace.origin, workspace.classification]);
      const authority = remote && repositoryAuthority(remote);
      const moveAccess = afterTurn
        ? {
          signal: AbortSignal.timeout(20_000),
          checked() {
            this.signal.throwIfAborted();
            if (!initiatingOwner()) throw Error("The owner connection expired.");
          },
        }
        : access;
      const authorizeCheckout = async (worktree: string, repository: string) => {
        moveAccess.checked();
        if (remote) {
          const allowed = await repositories?.authorize(project, worktree, moveAccess);
          if (!allowed || repositoryAuthority(allowed) !== authority) {
            throw new CodeSessionMoveError("The reviewed GitHub checkout is unavailable.");
          }
        }
        if (removing.has(project + ":" + worktree) ||
          !await managedProjectWorktree(repo("main"), repository)) {
          throw new CodeSessionMoveError("Choose authorized linked worktrees of this repository.");
        }
        moveAccess.checked();
      };
      const authorizeSource = () => authorizeCheckout(tree, source.repository);
      const authorizeAuthority = async () => {
        await authorizeSource();
        await authorizeCheckout(destination, target.repository);
      };
      const authorizeMove = async (idle: boolean) => {
        await authorizeAuthority();
        if (await fileRewindOwner(storage,channelPrefix) || await fileRewindOwner(storage,target.channelPrefix) ||
          (await codeFileView(storage,channel)).fileCursor) {
          throw new CodeSessionMoveError("Fast forward the Code conversation before moving its checkout.");
        }
        if (
          (idle && lifecycle.active(channel)) ||
          [...background.values()].some(({ key, status }) => keys.includes(key) && status === "running")
        ) throw new CodeSessionMoveError("Wait for the active Code work to finish.");
        for (const prefix of [channelPrefix, target.channelPrefix]) {
          const state = JSON.parse(await terminals.execute(
            { action: "terminal_list" },
            {
              scope: ownerCodeTerminalScope(prefix, session),
              current: afterTurn ? initiatingOwner : current,
              signal: moveAccess.signal,
            },
          ));
          if (state.terminals.length) {
            throw new CodeSessionMoveError("Close the session's terminals before moving.");
          }
          if (await reverts.pending(prefix) || await reverts.hasReview(prefix)) {
            throw new CodeSessionMoveError("Resolve the Code revert before moving this session.");
          }
        }
        moveAccess.checked();
      };
      const recover = async () => {
        if (lifecycle.active(channel)) {
          throw new CodeSessionMoveError("Wait for the active Code work to finish.");
        }
        await admissions.recover(channelPrefix, session);
        const last = await storage.get(receiptPrefix + channel);
        const saved = last ? JSON.parse(last) as TurnReceipt : null;
        if (saved?.outcome === "running" && !lifecycle.active(channel)) {
          await storage.compareAndSet?.(
            receiptPrefix + channel, last, JSON.stringify({ ...saved, outcome: "interrupted" }),
          );
        }
        await recoverLogTurn(channel, session).catch(() => {});
        moveAccess.checked();
      };
      return { source, target, keys, location, authority, authorizeSource, authorizeAuthority, authorizeMove, recover };
    };
    const settleQueuedMove = async (
      session: string, destination?: string, sourceHeld = false, afterTurn = sourceHeld,
    ) => {
      if (!endpoint || !remote || (afterTurn ? !initiatingOwner() : !current() || signal?.aborted)) return;
      const channel = channelPrefix + session;
      const queued = await readQueuedCodeMove(storage, channel);
      if (!queued || destination && queued.intent.targetWorktree !== destination) return;
      const target = queued.intent.targetWorktree;
      if (!name(target) || target === tree) return;
      const move = await moveWorkspace(target, session, afterTurn);
      const pending = { applied: false, queued: true, intentId: queued.intentId, location: move.location };
      const reservations = sourceHeld ? move.keys.slice(1) : move.keys;
      if (lifecycle.active(channel) || reservations.some((entry) => active.has(entry))) {
        return { ...pending, status: "pending" };
      }
      for (const entry of reservations) active.add(entry);
      try {
        const result = await moveCodeSession({
          ...move, storage, messages, session, apply: true, token: undefined,
          authorize: () => move.authorizeMove(true),
          queued: { ...queued, authority: move.authority! },
        });
        return { ...result, queued: false, status: "applied" };
      } catch (error) {
        if (error instanceof CodeQueuedMoveWaiting) return { ...pending, status: "pending" };
        if (await movedCodeSession(storage, channel) === move.target.channelPrefix + session) {
          return { applied: true, queued: false, status: "applied", location: move.location };
        }
        return {
          ...pending, status: "unavailable",
          message: error instanceof CodeSessionMoveError ? error.message : "The queued Code move could not be authorized.",
        };
      } finally {
        for (const entry of reservations) active.delete(entry);
      }
    };
    if (request.action === "session.move") {
      if (!endpoint) return;
      const destination = request.targetWorktree;
      const session = request.session;
      if (
        !name(destination) || destination === tree ||
        (request.targetProject !== undefined && request.targetProject !== project) ||
        (request.targetClassification !== undefined && request.targetClassification !== classification) ||
        (request.delivery !== undefined && request.delivery !== "queue" && request.delivery !== "steer") ||
        (request.operation !== undefined && (
          (request.operation !== "status" && request.operation !== "cancel") ||
          request.delivery !== "queue" || request.apply !== undefined || request.token !== undefined)) ||
        (request.operation === "cancel"
          ? typeof request.intentId !== "string" || !/^[0-9a-f]{64}$/.test(request.intentId)
          : request.intentId !== undefined) ||
        typeof session !== "string" || !uuid.test(session) ||
        (request.apply !== undefined && typeof request.apply !== "boolean")
      ) {
        send({ type: "error", message: "Choose a Code session and another worktree in this repository." });
        return;
      }
      try {
        const move = await moveWorkspace(destination, session);
        let result;
        if (request.delivery === "queue") {
          if (!move.authority) throw new CodeSessionMoveError("Choose two GitHub worktrees for a queued Code move.");
          if (request.operation === "cancel" && typeof request.intentId === "string") {
            result = await cancelQueuedCodeMove({
              storage, source: move.source, targetWorktree: destination, session,
              intentId: request.intentId, authorize: move.authorizeSource,
            });
          } else if (request.operation === "status") {
            const channel = channelPrefix + session;
            try {
              await move.authorizeAuthority();
              result = await settleQueuedMove(session, destination);
              if (!result) {
                const applied = await movedCodeSession(storage, channel) === move.target.channelPrefix + session;
                result = { applied, queued: false, status: applied ? "applied" : "none", location: move.location };
              }
            } catch {
              checked();
              const pending = await readQueuedCodeMove(storage, channel);
              result = {
                applied: false, queued: pending?.intent.targetWorktree === destination,
                ...(pending?.intent.targetWorktree === destination && { intentId: pending.intentId }),
                status: "unavailable", location: move.location,
                message: "The reviewed GitHub checkout is unavailable.",
              };
            }
          } else {
            result = await queueCodeSessionMove({
              ...move, storage, session, apply: request.apply === true, token: request.token,
              authority: move.authority, authorize: move.authorizeAuthority,
            });
            if (request.apply === true) result = await settleQueuedMove(session, destination) ?? result;
          }
        } else {
          if (move.keys.some((entry) => active.has(entry))) {
            throw new CodeSessionMoveError("Wait for both Code worktrees to become idle.");
          }
          for (const entry of move.keys) active.add(entry);
          try {
            result = await moveCodeSession({
              ...move, storage, messages, session,
              apply: request.apply === true, token: request.token, authorize: () => move.authorizeMove(true),
            });
          } finally {
            for (const entry of move.keys) active.delete(entry);
          }
        }
        checked();
        send({ type: "coding_result", project, session, text: JSON.stringify(result) });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionMoveError || error instanceof CodePromptQueueError
              ? error.message
              : "The Code session could not move to that worktree.",
          });
        }
      }
      return;
    }
    const snapshotPath = async () =>
      join(
        await Deno.realPath(baseDir),
        "coding-snapshots",
        project,
        tree,
        classification.toLowerCase(),
      );
    const recoverReceiptSnapshot = async (repo: string, id?: string) => {
      if (!id || active.has(key)) return;
      active.add(key);
      try {
        if (await reverts.pending(channelPrefix)) return;
        return await recoverProjectTurnSnapshot(
          repo,
          await snapshotPath(),
          id,
          checked,
        );
      } catch {
        // Leave snapshots for a later recovery when the checkout is accessible.
        return undefined;
      } finally {
        active.delete(key);
      }
    };
    const resolveReceiptSnapshot = async <T extends Pick<CodePromptReceipt, "outcome" | "snapshot">>(
      repo: string,
      session: string,
      receipt: T,
      id?: string,
    ) => {
      if (receipt.outcome === "pending" || receipt.outcome === "running") return receipt;
      const channel = channelPrefix + session;
      let evidence = id ? await admissions.snapshotEvidence(channelPrefix, id, session) : undefined;
      if (!evidence) {
        const raw = await storage.get(receiptPrefix + channel);
        const legacy = raw ? JSON.parse(raw) as TurnReceipt & { requestId?: string } : undefined;
        if (legacy && legacy.requestId === id) evidence = legacy;
      }
      if (!evidence || (receipt.snapshot && receipt.snapshot !== evidence.originalSnapshot)) return receipt;
      const snapshot = await recoverReceiptSnapshot(repo, evidence.recoverySnapshot) ??
        receipt.snapshot ?? evidence.originalSnapshot;
      return snapshot === undefined && receipt.outcome === "completed" ? receipt : { ...receipt, snapshot };
    };
    let requestId: string | undefined;
    let queuedRun = false;
    let resuming: Awaited<ReturnType<typeof turnRecovery.read>>;
    const recoveryRequested = request.action === "session.resume";
    if (recoveryRequested) {
      const session = request.session;
      const id = request.requestId;
      try {
        if (!endpoint || typeof session !== "string" || !uuid.test(session) || typeof id !== "string" || !uuid.test(id)) {
          throw new CodeTurnRecoveryError("Choose the exact admitted Code request to resume.");
        }
        await reauthorize();
        requestId = id.toLowerCase();
        const channel = channelPrefix + session;
        const pointer = await publishedProjectSession(storage, "session-id:" + channel);
        const binding = pointer && JSON.parse(pointer);
        const admission = await admissions.read(channelPrefix, requestId);
        if (!binding || binding.archived || typeof binding.id !== "string" ||
          admission?.session !== session || admission.outcome !== "interrupted" ||
          !await admissions.canResume(channelPrefix, requestId, session)) {
          throw new CodeTurnRecoveryError("This Code request has no available continuation.");
        }
        resuming = await turnRecovery.read(channelPrefix, requestId, session, binding.id, classification);
        if (!resuming) {
          throw new CodeTurnRecoveryError("The Code request did not stop at a safe checkpoint.");
        }
        queuedRun = await admissions.wasQueued(channelPrefix, requestId);
        request = {
          action: "run", project, worktree: tree, session,
          prompt: resuming.prompt,
          ...resuming.state.options,
        };
      } catch (error) {
        if (current() && !signal?.aborted) send({
          type: "error",
          message: error instanceof CodeTurnRecoveryError ? error.message : "Code recovery is unavailable.",
        });
        return;
      }
    }
    const verifyReceiptSession = (receipt: CodePromptReceipt | null) => {
      if (receipt && request.session !== undefined && request.session !== receipt.session) {
        throw Error("This request belongs to a different coding session.");
      }
    };
    const sendAdmission = (id: string, receipt: CodePromptReceipt | null) => {
      verifyReceiptSession(receipt);
      const admission = { requestId: id, receipt };
      send({
        type: "coding_result",
        project,
        requestId: id,
        session: receipt?.session,
        admission,
        text: JSON.stringify(admission),
      });
    };
    if (
      request.action === "turn_receipt" ||
      (request.action === "run" && request.requestId !== undefined)
    ) {
      if (
        typeof request.requestId !== "string" || !uuid.test(request.requestId)
      ) {
        send({ type: "error", message: "Supply a valid Code request ID." });
        return;
      }
      requestId = request.requestId.toLowerCase();
      try {
        let receipt = await admissions.read(channelPrefix, requestId);
        if (!receipt && await movedCodeRequest(storage, channelPrefix, requestId)) {
          throw new CodePromptQueueError("This Code request belongs to a session that moved to another worktree.");
        }
        if (
          request.queuedPromptId !== undefined &&
          request.queuedPromptId !== requestId
        ) {
          throw new CodePromptQueueError(
            "Choose the exact queued Code prompt.",
          );
        }
        const queuedSession = request.session ?? receipt?.session;
        const head = endpoint && typeof queuedSession === "string" &&
            uuid.test(queuedSession)
          ? await readQueuedCodeRun(
            storage,
            { channelPrefix, project, worktree: tree, classification },
            queuedSession,
            requestId,
            () => current() && !signal?.aborted,
            undefined,
            (id) => admissions.isSteering(channelPrefix, id),
          )
          : undefined;
        // Reading the head may have returned an undelivered steer to the queue.
        if (head) receipt = await admissions.read(channelPrefix, requestId);
        const wasQueued = await admissions.wasQueued(channelPrefix, requestId);
        const delivered = (head || wasQueued) && queuedSession
          ? await codeQueuedPromptDelivered(
            storage,
            messages,
            channelPrefix + queuedSession,
            requestId,
          )
          : undefined;
        if (request.continueMessageId !== undefined && (head || wasQueued || request.queuedPromptId !== undefined)) {
          throw new CodePromptQueueError("Choose a new request to continue the saved Code message.");
        }
        const mayRetry = head && !delivered &&
          !admissions.isActive(channelPrefix, requestId) &&
          (!receipt || (wasQueued && receipt.session === queuedSession &&
            await admissions.isUnstarted(channelPrefix, requestId)));
        if (receipt && delivered !== undefined) {
          receipt = { ...receipt, delivered };
        }
        if (request.action === "run" && mayRetry) {
          request = head;
          queuedRun = true;
          receipt = null;
        } else if (
          request.action === "run" &&
          (request.queuedPromptId !== undefined || head || wasQueued) &&
          !receipt
        ) {
          throw new CodePromptQueueError(
            "That Code prompt is no longer at the queue head.",
          );
        }
        if (receipt || request.action === "turn_receipt") {
          const base = await codingWorkspaceBase(baseDir);
          const repo = join(
            base,
            project,
            tree,
            classification.toLowerCase(),
            "repo",
          );
          if (await Deno.realPath(repo) !== repo) {
            throw Error("The project checkout is invalid.");
          }
          await reauthorize();
          if (
            receipt && await movedCodeSession(storage, channelPrefix + receipt.session)
          ) {
            throw new CodePromptQueueError("This Code request belongs to a session that moved to another worktree.");
          }
          if (
            receipt &&
            await deletedProjectSession(
              storage,
              "session-id:" + channelPrefix + receipt.session,
            )
          ) {
            throw Error("The Code request session was deleted.");
          }
          verifyReceiptSession(receipt);
          if (receipt?.outcome === "interrupted" && !receipt.snapshot &&
            await admissions.canResume(channelPrefix, requestId, receipt.session)) {
            const binding = await publishedProjectSession(storage, "session-id:" + channelPrefix + receipt.session);
            const id = binding && JSON.parse(binding).id;
            if (typeof id === "string" && await turnRecovery.read(channelPrefix, requestId, receipt.session, id, classification)) {
              receipt = { ...receipt, resumable: true };
            }
          }
          if (receipt) {
            receipt = await resolveReceiptSnapshot(repo, receipt.session, receipt, requestId);
            checked();
          }
          sendAdmission(
            requestId,
            receipt,
          );
          return;
        }
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodePromptQueueError
              ? error.message
              : "The Code request receipt is unavailable.",
          });
        }
        return;
      }
    }
    const clipboard = request.clipboard === true &&
      [
        "run",
        "steer",
        "command",
        "terminal_write",
        "session.instructions.entry.put",
      ].includes(
        request.action ?? "",
      );
    const upload = (request.upload === true || request.action === "import" && !!endpoint) &&
      [
        "run",
        "steer",
        "command",
        "import",
        "patch",
        "terminal_write",
        "session.instructions.entry.put",
      ].includes(
        request.action ?? "",
      );
    function checkInput(clipboard: boolean, upload: boolean) {
      if (!clipboard && !upload) return;
      const levels = repositoryOptions?.inputClassifications?.();
      if (
        !levels ||
        (clipboard && !canFlowTo(levels.clipboard, classification!)) ||
        (upload && !canFlowTo(levels.uploads, classification!))
      ) {
        throw new CodePromptQueueError(
          `The workspace classification policy blocks this ${
            upload ? "uploaded" : "clipboard"
          } input.`,
        );
      }
    }
    try {
      checkInput(clipboard, upload);
    } catch {
      send({
        type: "error",
        message: `The workspace classification policy blocks this ${
          upload ? "uploaded" : "clipboard"
        } input.`,
      });
      return;
    }
    if (request.action === codeSessionGenerateAction) {
      // Owner endpoint only. Read-only over the session: no worktree lock, turn,
      // receipt, queue entry, lifecycle or journal, so an active turn continues.
      if (!endpoint) return;
      try {
        const repository = join(
          await codingWorkspaceBase(baseDir),
          project,
          tree,
          classification.toLowerCase(),
          "repo",
        );
        const result = await generateCodeSession({
          request,
          channelPrefix,
          classification,
          storage,
          messages,
          hookRunner: repositoryOptions?.hookRunner,
          async reauthorize() {
            await reauthorize();
            if (
              removing.has(key) ||
              await Deno.realPath(repository).catch(() => undefined) !== repository
            ) {
              throw new CodeSessionGenerateError("unavailable", "The Code checkout changed.");
            }
            checked();
          },
          current,
          signal,
          checkInput,
          // The same route the session's next turn uses: its saved model or the
          // repository default, its reviewed agent, and the existing fallback.
          // A request cannot override the model or agent.
          async route(channel) {
            if (
              remote &&
              (classification === "CONFIDENTIAL" || classification === "RESTRICTED") &&
              !registry.getClassificationOverride?.(classification) &&
              !Object.hasOwn(currentModelProfileAllowlists(live) ?? {}, classification)
            ) {
              throw new CodeSessionGenerateError(
                "unavailable",
                "Configure an approved model route for this repository’s classification before starting Code.",
              );
            }
            const saved = await selections.read(channel);
            const model = saved.model ?? config.model;
            const selection = model && typeof model === "string"
              ? findChatModel(registry.listModels?.() ?? [], model)
              : undefined;
            if (
              model !== undefined &&
              (!selection || !canSelectChatModel(registry, classification, live))
            ) {
              throw new CodeSessionGenerateError(
                "unavailable",
                saved.model !== undefined
                  ? "The session's selected model is unavailable for this repository classification. Choose another with /code model."
                  : "That model is unavailable for the project classification.",
              );
            }
            let revision: AgentProfileRevision | undefined;
            if (saved.agent !== undefined) {
              try {
                revision = resolveCodeSessionAgent(
                  agentProfiles,
                  saved.agent,
                  registry,
                  classification,
                  live,
                );
              } catch (error) {
                throw new CodeSessionGenerateError(
                  "unavailable",
                  error instanceof CodeSessionSelectionError
                    ? error.message + " Choose another with /code agent."
                    : "The selected agent profile is unavailable.",
                );
              }
            }
            const readAgent = revision &&
              codeSessionAgentReader(agentProfiles, revision, registry, classification, live);
            const ownerRegistry = withOwnerChatModel(registry, () => selection || undefined, live);
            const profile = revision?.definition;
            return {
              registry: readAgent
                ? withReviewedAgentModel(ownerRegistry, readAgent, live)
                : ownerRegistry,
              ...(profile && {
                profilePrompt: `Reviewed agent role: ${profile.role}\n${
                  renderAgentProfilePrompt(profile) ?? profile.prompt
                }`,
              }),
              async current() {
                const latest = await selections.read(channel);
                if (latest.model !== saved.model || latest.agent !== saved.agent) return false;
                if (model && (!canSelectChatModel(registry, classification, live) ||
                  !findChatModel(registry.listModels?.() ?? [], model))) return false;
                return !readAgent || !!readAgent();
              },
            };
          },
          async instructions(channel) {
            return [
              ...await readProjectInstructions(repository, undefined, config.instructions),
              ...renderInstructionEntries(
                await instructionEntries.snapshot(channel),
                classification,
              ),
            ];
          },
        });
        checked();
        send({
          type: "coding_result",
          project,
          session: request.session,
          text: JSON.stringify(result),
        });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionGenerateError ||
                error instanceof CodePromptQueueError ||
                error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The Code session generation could not be completed. Check the session, classification, and configured model.",
          });
        }
      }
      return;
    }
    if (instructionEntryActions.has(request.action ?? "")) {
      // Only the authenticated owner endpoint may read or change session instructions.
      if (!endpoint) return;
      try {
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new InstructionEntryError(
            "session_not_found",
            "Choose a coding session.",
          );
        }
        const channel = channelPrefix + session;
        const guard = async () => {
          await reauthorize();
          if (
            !await publishedProjectSession(storage, "session-id:" + channel)
          ) {
            throw new InstructionEntryError(
              "session_not_found",
              "The coding session was not found.",
            );
          }
        };
        let result: unknown = {};
        if (request.action === "session.instructions.entry.list") {
          await guard();
          result = {
            data: await instructionEntries.list(channel, classification),
          };
          await reauthorize();
        } else if (request.action === "session.instructions.entry.put") {
          await instructionEntries.put(channel, {
            key: request.key,
            value: request.value,
            classification,
            provenance: upload ? "upload" : clipboard ? "clipboard" : "owner",
          }, guard);
        } else {
          await instructionEntries.remove(channel, request.key, guard);
        }
        checked();
        send({
          type: "coding_result",
          project,
          session,
          text: JSON.stringify(result),
        });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof InstructionEntryError ||
                error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The session instruction entries could not be updated.",
          });
        }
      }
      return;
    }
    if (codeSessionSelectionActions.has(request.action ?? "")) {
      // Only the authenticated owner endpoint may change a session's agent or model.
      if (!endpoint) return;
      try {
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new CodeSessionSelectionError("Choose a coding session.");
        }
        const channel = channelPrefix + session;
        const guard = async () => {
          await reauthorize();
          if (
            !await publishedProjectSession(storage, "session-id:" + channel)
          ) {
            throw new CodeSessionSelectionError(
              "The coding session was not found.",
            );
          }
        };
        await guard();
        const field = request.action === "session.switchModel"
          ? "model"
          : "agent";
        const value = (request as Record<string, unknown>)[field];
        if (value !== null && typeof value !== "string") {
          throw new CodeSessionSelectionError(
            field === "model"
              ? "Choose a configured model."
              : "Choose a reviewed agent profile.",
          );
        }
        // An empty or null value clears the selection and restores the defaults.
        const chosen = value?.trim() || null;
        if (chosen !== null && field === "model") {
          resolveCodeSessionModel(registry, chosen, classification, live);
        } else if (chosen !== null) {
          resolveCodeSessionAgent(
            agentProfiles,
            chosen,
            registry,
            classification,
            live,
          );
        }
        const selection = await selections.update(
          channel,
          field === "model" ? { model: chosen } : { agent: chosen },
          guard,
        );
        const activeStatus = activeModelStatus.get(channel)?.();
        const nextStatus = savedModelStatus(selection, classification, configured);
        checked();
        send({
          type: "coding_result",
          project,
          session,
          text: JSON.stringify({
            agent: selection.agent,
            model: selection.model,
            status: activeStatus ?? nextStatus,
            ...(activeStatus && { nextStatus }),
          }),
        });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionSelectionError ||
                error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The session selection could not be updated.",
          });
        }
      }
      return;
    }
    if (codeSessionPermissionActions.has(request.action ?? "")) {
      if (!endpoint) return;
      try {
        const fields = ["action", "project", "worktree", "session"];
        if (request.action !== "session.permission.list") fields.push("permissionId");
        if (request.action === "session.permission.reply") fields.push("decision");
        if (Object.keys(request).some((field) => !fields.includes(field))) {
          throw Error("Invalid Code permission request.");
        }
        const selected = request.session;
        const hooks = repositoryOptions?.hookRunner;
        const inbox = hooks?.toolApprovalInbox;
        if (typeof selected !== "string" || !uuid.test(selected) || !inbox) {
          throw Error("The Code permission request is unavailable.");
        }
        const channel = channelPrefix + selected;
        const pointer = "session-id:" + channel;
        const binding = await publishedProjectSession(storage, pointer);
        const saved = binding && JSON.parse(binding);
        if (!saved || typeof saved.id !== "string" || !uuid.test(saved.id) || saved.archived === true) {
          throw Error("The Code session is unavailable.");
        }
        const repo = join(await codingWorkspaceBase(baseDir), project, tree, classification.toLowerCase(), "repo");
        const scope = await codeSessionPermissionScope(channel, repo);
        const verify = async () => {
          await reauthorize();
          if (removing.has(key) || await publishedProjectSession(storage, pointer) !== binding ||
            await codeSessionPermissionScope(channel, repo) !== scope) throw Error("The Code session changed.");
          checked();
        };
        const session = updateTaint(restoreSession({
          id: saved.id as SessionId,
          channelId: channel as ChannelId,
          userId: "owner" as UserId,
        }), classification, "Code permission review");
        const mayShow = async (entry: { readonly resource: string }) => {
          const target = { target_classification: classification, operation: "code_permission_review" };
          const decision = await hooks.evaluateHook("PRE_OUTPUT", {
            session, input: { ...target, content: entry.resource }, auditInput: target,
          });
          return decision.allowed && decision.action === "ALLOW";
        };
        await verify();
        if (request.action === "session.permission.list") {
          const data = [];
          for (const entry of await inbox.listScoped(scope)) {
            if (await mayShow(entry) && await inbox.readScoped(scope, entry.id)) data.push(entry);
          }
          await verify();
          send({ type: "coding_result", project, session: selected, text: JSON.stringify({ data }) });
          return;
        }
        if (typeof request.permissionId !== "string" || !uuid.test(request.permissionId)) {
          throw Error("The Code permission request is unavailable.");
        }
        const entry = await inbox.readScoped(scope, request.permissionId.toLowerCase());
        if (!entry || !await mayShow(entry)) throw Error("The Code permission request is unavailable.");
        await verify();
        if (request.action === "session.permission.get") {
          if (!await inbox.readScoped(scope, entry.id)) throw Error("The Code permission request is unavailable.");
          await verify();
          send({ type: "coding_result", project, session: selected, text: JSON.stringify({ data: entry }) });
          return;
        }
        const decision = request.decision;
        if ((decision !== "once" && decision !== "reject") ||
          !await inbox.decideScoped(scope, entry.id, decision === "once" ? "approved" : "denied", async () => {
            if (!await mayShow(entry)) return false;
            await verify();
            return current() && !signal?.aborted && !removing.has(key);
          })) {
          throw Error("The Code permission decision is unavailable.");
        }
        send({ type: "coding_result", project, session: selected, text: "{}" });
      } catch {
        if (current() && !signal?.aborted) {
          send({ type: "error", message: "The Code permission request is unavailable." });
        }
      }
      return;
    }
    if (codeSessionEnvironmentActions.has(request.action ?? "")) {
      // Upstream session.environment: only the authenticated owner endpoint
      // replaces one exact session's command variables. Nothing is returned.
      if (!endpoint) return;
      try {
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new CodeSessionEnvironmentError("Choose a coding session.");
        }
        const variables = parseCodeSessionEnvironment(request.variables);
        const channel = channelPrefix + session;
        await navigator.locks.request(codeSessionLocationLock(channel), async () => {
          await reauthorize();
          if (!await publishedProjectSession(storage, "session-id:" + channel) || removing.has(key)) {
            throw new CodeSessionEnvironmentError("The coding session was not found.");
          }
          checked();
          environments.replace(channel, variables);
        });
        await reauthorize();
        checked();
        send({ type: "coding_result", project, session, text: "{}" });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionEnvironmentError ||
                error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The session environment could not be updated.",
          });
        }
      }
      return;
    }
    if (codeSessionSkillActions.has(request.action ?? "")) {
      // Only the authenticated owner endpoint may list or activate skills.
      if (!endpoint) return;
      let activation: ProjectRequest | undefined;
      try {
        const skills = factory.codeSkills;
        if (!skills) {
          throw new CodeSessionSkillError("unavailable", "Skills are unavailable in Code.");
        }
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new CodeSessionSkillError("unavailable", "Choose a Code session.");
        }
        const activating = request.action === "session.skill";
        if (
          activating &&
          ((request.resume !== undefined && typeof request.resume !== "boolean") ||
            (request.requestId !== undefined &&
              (typeof request.requestId !== "string" || !uuid.test(request.requestId))) ||
            (request.mode !== undefined && request.mode !== "build" && request.mode !== "plan"))
        ) {
          throw new CodeSessionSkillError("unavailable", "Choose a skill to activate in this Code session.");
        }
        const channel = channelPrefix + session;
        const repository = join(
          await codingWorkspaceBase(baseDir),
          project,
          tree,
          classification.toLowerCase(),
          "repo",
        );
        const authorizeSession = async () => {
          await reauthorize();
          const raw = await publishedProjectSession(storage, "session-id:" + channel);
          let archived = true;
          try {
            archived = !raw || JSON.parse(raw).archived === true;
          } catch {
            // An unreadable pointer is not an active session.
          }
          if (
            archived || removing.has(key) ||
            await Deno.realPath(repository).catch(() => undefined) !== repository
          ) {
            throw new CodeSessionSkillError("unavailable", "The Code session is unavailable.");
          }
          checked();
        };
        // The session's selected reviewed agent restricts skills; an agent that
        // no longer validates fails closed instead of falling back to defaults.
        const readProfile = async () => {
          const saved = await selections.read(channel);
          if (saved.agent === undefined) return undefined;
          try {
            return resolveCodeSessionAgent(
              agentProfiles,
              saved.agent,
              registry,
              classification,
              live,
            );
          } catch {
            throw new CodeSessionSkillError(
              "unavailable",
              "The session's agent profile is unavailable. Choose another with /code agent.",
            );
          }
        };
        await authorizeSession();
        const profile = await readProfile();
        const scope = { classification, profile, checked };
        // Activation resolves the exact reviewed revision now; the run loads
        // and authorizes it again at use. Instructions are never returned.
        const data = activating
          ? undefined
          : await skills.list(scope);
        const selected = activating
          ? await skills.activate(scope, request.id)
          : undefined;
        await authorizeSession();
        const after = await readProfile();
        if (after?.id !== profile?.id || after?.version !== profile?.version) {
          throw new CodeSessionSkillError(
            "unavailable",
            "The session's agent profile changed. Retry the request.",
          );
        }
        if (!selected) {
          send({
            type: "coding_result",
            project,
            session,
            text: JSON.stringify({ data }),
          });
          return;
        }
        // Like upstream session.skill, activation goes through the session's
        // ordinary input path: the Code run, or the Code prompt queue when
        // resume is false. The run saves only the activation marker.
        const id = typeof request.requestId === "string"
          ? request.requestId.toLowerCase()
          : undefined;
        const run = {
          action: "run",
          project,
          worktree: tree,
          session,
          skill: selected.id,
          skillRevision: selected.revision,
          ...(request.mode !== undefined && { mode: request.mode }),
        };
        if (request.resume === false) {
          const queueId = id ?? crypto.randomUUID();
          activation = {
            action: "prompt_queue",
            operation: "add",
            project,
            worktree: tree,
            session,
            queueId,
            entry: { ...run, requestId: queueId },
          };
        } else {
          if (id) requestId = id;
          activation = {
            ...run,
            ...(request.ownerQuestionForms === true && { ownerQuestionForms: true }),
          };
        }
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionSkillError ||
                error instanceof CodeRepositoryConnectionError
              ? error.message
              : "The skill could not be loaded.",
          });
        }
        return;
      }
      if (!activation) return;
      request = activation;
    }
    if (
      request.action === "session.active" || request.action === "session.view" ||
      request.action === "session.wait" || request.action === "session.background"
    ) {
      if (!endpoint) return;
      try {
        const repository = join(
          await codingWorkspaceBase(baseDir),
          project,
          tree,
          classification.toLowerCase(),
          "repo",
        );
        const authorizeLocation = async () => {
          await reauthorize();
          if (await Deno.realPath(repository) !== repository || removing.has(key)) {
            throw new CodeSessionLifecycleError("The Code checkout is unavailable.");
          }
          checked();
        };
        await authorizeLocation();
        if (request.action === "session.active") {
          const data: Record<string, { type: "running" }> = {};
          for (const channel of lifecycle.channels()) {
            if (
              channel.startsWith(channelPrefix) &&
              await publishedProjectSession(storage, "session-id:" + channel)
            ) data[channel.slice(channelPrefix.length)] = { type: "running" };
          }
          await authorizeLocation();
          send({ type: "coding_result", project, text: JSON.stringify({ data }) });
          return;
        }
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new CodeSessionLifecycleError("Choose a Code session.");
        }
        const channel = channelPrefix + session;
        const authorizeSession = async () => {
          if (!await publishedProjectSession(storage, "session-id:" + channel)) {
            throw new CodeSessionLifecycleError("The Code session is unavailable.");
          }
          await authorizeLocation();
        };
        await authorizeSession();
        let backgrounded: number | undefined;
        if (request.action === "session.view") {
          await navigator.locks.request(codeSessionLocationLock(channel), async () => {
            await authorizeSession();
            await lifecycle.view(channel, request.idle, await lifecycle.idle(channel));
          });
        } else if (request.action === "session.wait") {
          await lifecycle.wait(channel, signal);
        } else {
          backgrounded = lifecycle.active(channel) ? backgroundCodingJobs({ storage, channel }) : 0;
          if (backgrounded > 0) {
            await sessionLog.notice(channel, classification, "session.backgrounded").catch(() => {});
          }
        }
        const data = {
          type: lifecycle.active(channel) ? "running" : "idle",
          idle: await lifecycle.idle(channel),
          viewed: await lifecycle.viewed(channel),
          backgrounded,
        };
        await authorizeSession();
        send({ type: "coding_result", project, session, text: JSON.stringify({ data }) });
      } catch (error) {
        if (current() && !signal?.aborted) {
          send({
            type: "error",
            message: error instanceof CodeSessionLifecycleError
              ? error.message
              : "The Code session state is unavailable.",
          });
        }
      }
      return;
    }
    if (request.action === "jobs" || request.action === "cancel_job") {
      if (request.session !== undefined) {
        const session = request.session;
        try {
          if (typeof session !== "string" || !uuid.test(session)) {
            throw Error("Choose a coding session.");
          }
          const channel = channelPrefix + session;
          const sessionPointer = "session-id:" + channel;
          if (!await publishedProjectSession(storage, sessionPointer)) {
            throw Error("The coding session is unavailable.");
          }
          await reauthorize();
          const jobs = createCodingJobStore({ storage, channel });
          const requested = request.job;
          if (requested !== undefined || request.action === "cancel_job") {
            if (typeof requested !== "string" || !uuid.test(requested)) {
              throw Error("Choose a coding job.");
            }
            const job = jobs.live(requested);
            if (request.action === "cancel_job" && job) {
              job.controller.abort();
              await job.result;
            }
            const receipt = await jobs.load(requested);
            if (!receipt) throw Error("The coding job is unavailable.");
            await reauthorize();
            if (!await publishedProjectSession(storage, sessionPointer)) {
              throw Error("The coding session is unavailable.");
            }
            checked();
            send({
              type: "coding_result",
              project,
              session,
              text: JSON.stringify({
                jobs: [codingJobInfo(receipt)],
                report: receipt.report,
              }),
            });
          } else {
            const receipts = [];
            for (const id of await jobs.ids()) {
              const receipt = await jobs.load(id);
              if (receipt) receipts.push(codingJobInfo(receipt));
            }
            await reauthorize();
            if (!await publishedProjectSession(storage, sessionPointer)) {
              throw Error("The coding session is unavailable.");
            }
            checked();
            send({
              type: "coding_result",
              project,
              session,
              text: JSON.stringify({ jobs: receipts.sort((left, right) => right.startedAt - left.startedAt) }),
            });
          }
        } catch {
          if (current() && !signal?.aborted) {
            send({ type: "error", message: "The Code session jobs are unavailable." });
          }
        }
        return;
      }
      if (request.action === "cancel_job" && typeof request.job === "string") {
        const job = background.get(request.job);
        if (job?.key === key && job.status === "running") {
          job.controller.abort();
        }
      }
      const jobs = [...background.entries()].flatMap(([id, value]) =>
        value.key === key
          ? [{ id, status: value.status, result: value.result }]
          : []
      );
      send({ type: "coding_result", project, text: JSON.stringify({ jobs }) });
      return;
    }
    if (request.action === "command" && request.background === true) {
      if (
        signal?.aborted || active.has(key) || !name(request.command) ||
        !Object.hasOwn(config.commands ?? {}, request.command)
      ) {
        send({
          type: "error",
          message: "Choose an available project and configured command.",
        });
        return;
      }
      if (background.size >= 32) {
        const completed = [...background.entries()].find(([, job]) =>
          job.status !== "running"
        );
        if (completed) background.delete(completed[0]);
        else {
          send({
            type: "error",
            message: "The background command limit was reached.",
          });
          return;
        }
      }
      const jobId = crypto.randomUUID();
      const job: NonNullable<ReturnType<typeof background.get>> = {
        key,
        controller: new AbortController(),
        status: "running",
      };
      const duration = typeof request.timeout === "number" &&
          Number.isSafeInteger(request.timeout) &&
          request.timeout >= 1 && request.timeout <= 3600
        ? request.timeout
        : 180;
      const lifetime = AbortSignal.any([
        job.controller.signal,
        AbortSignal.timeout(duration * 1000),
      ]);
      background.set(jobId, job);
      void withChatSocket(job, true, () => true, () =>
        execute(
          { ...request, background: false },
          (event) => {
            if (event.type === "coding_result") {
              job.result = { ...event, text: event.text.slice(0, 24000) };
              job.status = event.outcome === "stopped"
                ? "cancelled"
                : event.outcome ?? "finished";
            } else if (event.type === "error") job.status = "failed";
          },
          lifetime,
        )).finally(() => {
          if (lifetime.aborted) job.status = "cancelled";
          else if (job.status === "running") job.status = "failed";
        });
      send({
        type: "coding_result",
        project,
        text: JSON.stringify({ job: jobId }),
      });
      return;
    }
    // Steering with a queued prompt goes through the authorized queue path.
    const queueSteerRequest = request.action === "steer" &&
      request.queueId !== undefined;
    const queueSendNowRequest = request.action === "code_send_now";
    if (request.action === "steer" && !queueSteerRequest) {
      const running = endpoint && turns.get(endpoint);
      if (
        running?.key === key && running.session === request.session &&
        typeof request.prompt === "string" && request.prompt.trim() &&
        request.prompt.length <= 8000 && !codeSessionMentionIds(request.prompt).length && running.guidance.length < 8
      ) {
        running.guidance.push(request.prompt.trim());
        send({ type: "coding_steered" });
      } else {
        send({
          type: "error",
          message: "The running turn could not accept this guidance.",
        });
      }
      return;
    }
    const terminalRequest = isCodeTerminalRequest(request);
    // Inbox admission shares the queue branch: owner endpoint only, no worktree lock.
    const inboxRequest = codeInboxActions.has(request.action ?? "");
    const queueRequest = request.action === "prompt_queue" || inboxRequest ||
      queueSteerRequest || queueSendNowRequest;
    const imageInputRequest = request.action === "image_input";
    const checkoutMentionRequest = request.action === "files" && request.mention === true;
    const fileTabPreview = request.action === "preview" && request.fileTab === true;
    if (imageInputRequest && !endpoint) return;
    if ((terminalRequest || queueRequest) && !endpoint) return;
    let admittedQueueHead = false;
    if (
      queueRequest && request.operation === "take" && active.has(key) &&
      typeof request.queueId === "string" && uuid.test(request.queueId) &&
      typeof request.session === "string" && uuid.test(request.session)
    ) {
      const id = request.queueId.toLowerCase();
      const receipt = await admissions.read(channelPrefix, id).catch(() =>
        null
      );
      if (receipt?.session === request.session) {
        const raw = await storage.get(
          receiptPrefix + channelPrefix + request.session,
        ).catch(() => null);
        const started = raw &&
          (JSON.parse(raw) as { requestId?: string }).requestId === id;
        admittedQueueHead = receipt.outcome === "running" ||
          receipt.outcome === "completed" ||
          (receipt.outcome !== "pending" && started === true);
      }
    }
    const followingLog = request.action === "session.log" ||
      request.action === "log" && request.follow === true;
    if (followingLog && (!endpoint || !signal)) return;
    if (typeof request.session === "string" && uuid.test(request.session) &&
      (request.action === "run" || request.action === "resume" ||
        queueRequest && request.operation === "take" && !admittedQueueHead)) {
      try {
        const move = await settleQueuedMove(request.session);
        const pending = await readQueuedCodeMove(storage, channelPrefix + request.session);
        if (!current() || signal?.aborted) return;
        // Admission already replaced a queued request with its saved head.
        // Only that admitted identity can precede the move.
        const id = queuedRun ? requestId : queueRequest ? request.queueId : undefined;
        const preceding = typeof id === "string" &&
          pending?.intent.preceding.some((earlier) => earlier.toLowerCase() === id.toLowerCase());
        if (move?.status === "applied") {
          throw new CodeSessionMoveError("The Code session moved to another worktree.");
        }
        if (pending && !preceding) {
          throw new CodeSessionMoveError(move?.status === "unavailable"
            ? "The queued Code move is unavailable. Review or cancel it before sending another prompt."
            : "The queued Code move is waiting for earlier work and both worktrees to become idle.");
        }
      } catch (error) {
        if (!current() || signal?.aborted) return;
        send({
          type: "error",
          message: error instanceof CodeSessionMoveError
            ? error.message
            : "The queued Code move state could not be confirmed.",
        });
        return;
      }
    }
    const lock = queueRequest
      ? request.operation === "take" && !admittedQueueHead
      : !imageInputRequest && !checkoutMentionRequest && !fileTabPreview && !followingLog && request.action !== "history" && request.action !== "session.results" && request.action !== "session.revert.status" &&
        (!terminalRequest || request.action === "terminal_open");
    if (lock && active.has(key)) {
      send({ type: "error", message: "The project worktree is busy." });
      return;
    }
    if (lock) active.add(key);
    let questionTurn: ReturnType<typeof questionForms.start> | undefined;
    let runningSession: string | undefined;
    let clearModelStatus: (() => void) | undefined;
    let receiptChannel: string | undefined;
    let claimed: Awaited<ReturnType<typeof admissions.claim>>;
    let receiptSettled = false;
    let snapshot: string | undefined;
    const originalSnapshot = resuming?.state.completedRead?.write?.journal;
    let snapshotFailed = false;
    let outputFailure: ProjectTranscriptError | undefined;
    let recoverySnapshot: string | undefined;
    let journalTurn: string | undefined;
    let finishLifecycle: (() => Promise<void>) | undefined;
    let nameCompletedSession: (() => Promise<void>) | undefined;
    let retryableQueuedFailure = false;
    let executionInvoked = false;
    // Set once the turn passed every completion check, before its result.
    let turnCompleted = false;

    function recoverLogTurn(channel: string, session: string) {
      return sessionLog.recover(channel, () => lifecycle.active(channel), async (id) => {
        const receipt = id
          ? await admissions.read(channelPrefix, id)
          : JSON.parse(await storage.get(receiptPrefix + channel) ?? "null") as TurnReceipt | null;
        if (receipt && (!("session" in receipt) || receipt.session === session) &&
          (receipt.outcome === "completed" || receipt.outcome === "failed" || receipt.outcome === "stopped")) {
          return receipt.outcome;
        }
        return "interrupted";
      });
    }

    async function finishLogTurn(outcome: SessionTurnOutcome, messageIds: readonly string[] = []) {
      if (!receiptChannel || !journalTurn) return;
      await sessionLog.finish(receiptChannel, journalTurn, outcome, messageIds).catch(() => {});
    }

    async function saveReceipt(outcome: TurnOutcome) {
      if (!receiptChannel) return;
      const receiptSnapshot = snapshot ?? originalSnapshot;
      const receipt: TurnReceipt = { outcome, snapshot: receiptSnapshot, recoverySnapshot, originalSnapshot };
      receiptSettled = outcome !== "running";
      try {
        if (claimed) await claimed.save(outcome, receiptSnapshot, retryableQueuedFailure, {
          recoverySnapshot, originalSnapshot,
        });
        if (!claimed || outcome === "running") {
          const history = claimed ? { requestId, recoverySnapshot, originalSnapshot } : receipt;
          await retryStorageCleanup(() =>
            storage.set(receiptPrefix + receiptChannel, JSON.stringify(history))
          );
        }
      } catch (error) {
        receiptSettled = false;
        throw error;
      }
    }
    try {
      checked();
      const canonicalBase = await codingWorkspaceBase(baseDir);
      const classificationDir = config.classification.toLowerCase();
      const workspacePath = join(canonicalBase, project, tree);
      const repo = join(workspacePath, classificationDir, "repo");
      const main = join(
        canonicalBase,
        project,
        "main",
        classificationDir,
        "repo",
      );
      const commandCheckout = remote
        ? { repository: repo, ...(repo !== main && { commonGitDirectory: join(main, ".git") }) }
        : undefined;
      if (imageInputRequest) {
        const id = request.session;
        if (typeof id !== "string" || !uuid.test(id)) {
          throw new CheckoutReferenceError("Open a Code session before adding images.");
        }
        const channel = channelPrefix + id;
        const pointer = "session-id:" + channel;
        const raw = await publishedProjectSession(storage, pointer);
        const record = raw ? JSON.parse(raw) : undefined;
        if (!record || record.archived ||
          !(await messages.loadSession(record.id)).every((row) => canFlowTo(row.classification, classification))) {
          throw new CheckoutReferenceError("The Code session is unavailable.");
        }
        checkInput(false, true);
        const sources = parseDraftFileSources(request.sources);
        if (sources.some(({ clipboardImage }) => clipboardImage)) {
          throw new CheckoutReferenceError("Choose images from the file picker.");
        }
        await approveDraftInput(channel, classification, classification, () => false, signal, undefined, sources);
        await reauthorize();
        if (await publishedProjectSession(storage, pointer) !== raw ||
          removing.has(key) || await Deno.realPath(repo).catch(() => undefined) !== repo) {
          throw new CheckoutReferenceError("The Code session changed.");
        }
        checked();
        send({ type: "coding_result", project, session: id, text: JSON.stringify({ allowed: true }) });
        return;
      }
      if (followingLog) {
        const session = request.session;
        const after = request.after ?? -1;
        const follow = request.follow ?? true;
        if (typeof session !== "string" || !uuid.test(session) ||
          typeof after !== "number" || !Number.isSafeInteger(after) || after < -1 ||
          typeof follow !== "boolean" || !signal) {
          throw new SessionLogError("Choose a Code session and a valid event cursor.");
        }
        const channel = channelPrefix + session;
        const authorizeLog = async (events: readonly { classification: ClassificationLevel }[] = []) => {
          await reauthorize();
          const raw = await publishedProjectSession(storage, "session-id:" + channel);
          if (!raw || JSON.parse(raw).archived || removing.has(key) ||
            !events.every(({ classification: eventLevel }) => canFlowTo(eventLevel, classification))) {
            throw new SessionLogError("The Code session log is unavailable.");
          }
          if (await Deno.realPath(repo).catch(() => undefined) !== repo) {
            throw new SessionLogError("The Code checkout changed.");
          }
          checked();
        };
        await authorizeLog();
        await recoverLogTurn(channel, session);
        const streamSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
        let cursor = after;
        for await (const frame of sessionLog.stream(channel, after, {
          authorize: authorizeLog,
          follow,
          signal: streamSignal,
          pollMs: 5_000,
        })) {
          checked();
          cursor = frame.kind === "event" ? frame.event.sequence : frame.cursor;
          send({ type: "coding_session_log", project, session, frame });
        }
        checked();
        send({ type: "coding_result", project, session, text: JSON.stringify({ cursor }) });
        return;
      }
      if (request.action === "prepare") {
        if (!configured) {
          throw new Error("The GitHub checkout is already prepared.");
        }
        const source = await Deno.realPath(configured.repository);
        if (!isAbsolute(source)) {
          throw new Error("Invalid repository location.");
        }
        await createWorkspace({
          basePath: join(canonicalBase, project),
          agentId: tree,
        });
        if (
          await Deno.realPath(join(workspacePath, classificationDir)) !==
            join(workspacePath, classificationDir)
        ) {
          throw new Error("The working directory is invalid.");
        }
        checked();
        if (tree === "main") {
          await runGit(
            ["clone", "--no-local", "--", source, repo],
            canonicalBase,
            signal,
          );
        } else {
          if (await Deno.realPath(main) !== main) {
            throw new Error("Prepare the main checkout first.");
          }
          await runGit(
            ["worktree", "add", "--detach", "--", repo, "HEAD"],
            main,
            signal,
          );
        }
        send({
          type: "coding_result",
          project,
          text: `Prepared ${project}/${tree}.`,
        });
        return;
      }
      if (
        request.action !== "abandon_turn_transition" &&
        await Deno.realPath(repo) !== repo
      ) {
        throw new Error("The project checkout is invalid.");
      }
      const snapshotDir = await snapshotPath();
      const createReader = async () => {
        const workspace = await createWorkspace({ basePath: join(canonicalBase, project), agentId: tree });
        const runtime = await factory.create(channelPrefix + "review", {
          workspace, ceiling: classification,
          codingTurn: { repository: repo, classification, registry, mode: "plan",
            isCurrent: () => current() && !signal?.aborted && !removing.has(key) },
        });
        if (!runtime.authorizeCodingRead) throw new CheckoutReferenceError("Checkout review authorization is unavailable.");
        return runtime;
      };
      let reader: ReturnType<typeof createReader> | undefined;
      const oldResultSnapshots = async (channel: string, runtime: string, rows: readonly ConversationRecord[]) => {
        const snapshots = [];
        for (const old of await reverts.sessionResultSnapshots(channel, runtime, rows)) {
          try {
            snapshots.push({ ...old, changes: await readProjectSnapshotChanges(snapshotDir, old.id) });
          } catch (error) {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          }
        }
        return snapshots;
      };
      const resultHead = () => runGit(["rev-parse", "--verify", "HEAD"], repo, signal).then(head => head.trim(), () => undefined);
      const recordFileChanges = async (
        channel: string, runtime: string, id: string, changes: readonly SnapshotChange[],
      ) => {
        if (!changes.length) return;
        if (await codeFileRewindEnabled(storage, channel)) {
          const anchor = (await messages.loadSession(runtime)).findLast(visibleChatHistoryMessage)?.message_id;
          if (anchor) await codeFileCheckpoints(snapshotDir, channel.slice(channelPrefix.length)).record(id, anchor, changes);
        }
        await results.record(channel, id, changes, await resultHead(), Date.now(),
          async () => oldResultSnapshots(channel, runtime, await messages.loadSession(runtime)));
      };
      const rewindScope = async (session: string) => {
        const channel = channelPrefix + session;
        const pointer = "session-id:" + channel;
        const binding = await publishedProjectSession(storage, pointer);
        const saved = binding && JSON.parse(binding);
        if (!saved || saved.archived) throw new ProjectTranscriptError("Open a current Code conversation.");
        const rows = await messages.loadSession(saved.id);
        if (!rows.every(row => canFlowTo(row.classification, classification))) {
          throw new ProjectTranscriptError("The Code conversation is unavailable.");
        }
        const ids = rows.filter(visibleChatHistoryMessage).map(row => row.message_id);
        const journal = codeFileCheckpoints(snapshotDir, session);
        const checkpoints = async (): Promise<RewindCheckpoint[]> => {
          const omitted = new Set((await codeFileView(storage,channel)).omitted);
          const native = await journal.list();
          const covered = new Set(native.map(row => row.turnId));
          const legacy: RewindCheckpoint[] = [];
          for (const old of await reverts.sessionResultSnapshots(channel,saved.id,rows)) {
            if (covered.has(old.id)) continue;
            try {
              legacy.push({...old,turnId:old.id,changes:await readProjectSnapshotChanges(snapshotDir,old.id)});
            } catch (error) {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
              legacy.push({...old,turnId:old.id,changes:[],unavailable:true});
            }
          }
          return [...native, ...legacy].filter(row => !omitted.has(row.id) && ids.includes(row.anchorMessageId))
            .sort((a,b) => ids.indexOf(a.anchorMessageId) - ids.indexOf(b.anchorMessageId));
        };
        const verify = async () => {
          await reauthorize();
          const now = await messages.loadSession(saved.id);
          if (await publishedProjectSession(storage,pointer) !== binding || await Deno.realPath(repo) !== repo ||
            now.at(-1)?.message_id !== rows.at(-1)?.message_id ||
            !now.every(row => canFlowTo(row.classification, classification))) {
            throw new ProjectTranscriptError("The Code conversation changed.");
          }
          checked();
        };
        return {channel,scope:channelPrefix,runtime:saved.id as string,repository:repo,rows,ids,checkpoints,verify,checked,
          authorize:async (path:string) => {
            const runtime = await (reader ??= createReader());
            return await runtime.authorizeCodingRead?.(path,signal) === true &&
              await runtime.authorizeCodingRestore?.(path,signal) === true;
          }};
      };
      if (request.action === "session.fileRewind") {
        if (endpoint && typeof request.session === "string" && uuid.test(request.session) && request.headId === null &&
          request.messageId === null && request.cursor === null && typeof request.enabled === "boolean") {
          const context = await rewindScope(request.session);
          if (context.ids.length || await fileRewindOwner(storage,channelPrefix)) throw new ProjectTranscriptError("The Code conversation changed.");
          const view = {enabled: request.enabled,fileCursor:null};
          await context.verify();
          await storage.set(codeFileRewindKey(context.channel),JSON.stringify(view));
          send({type:"coding_result",project,session:request.session,text:JSON.stringify({...view,headId:null})});
          return;
        }
        if (!endpoint || typeof request.session !== "string" || !uuid.test(request.session) ||
          typeof request.headId !== "string" || !uuid.test(request.headId) ||
          typeof request.messageId !== "string" || !uuid.test(request.messageId) ||
          request.cursor !== null && (typeof request.cursor !== "string" || !uuid.test(request.cursor)) ||
          request.enabled !== undefined && typeof request.enabled !== "boolean") {
          throw new ProjectTranscriptError("Choose a saved Code message.");
        }
        const context = await rewindScope(request.session);
        if (lifecycle.active(context.channel) || await reverts.pending(channelPrefix) || await reverts.hasReview(channelPrefix)) {
          throw new ProjectTranscriptError("Finish the active Code work before moving through file history.");
        }
        const view = await moveCodeFileCursor(storage, {...context,headId:request.headId,cursor:request.cursor,
          messageId:request.messageId,enabled:request.enabled});
        send({type:"coding_result",project,session:request.session,text:JSON.stringify(view)});
        return;
      }
      if (["run","resume","command","patch","undo","redo","revert_turn","redo_turn","session.revert.stage","session.revert.clear",
        "session.revert.commit","remove","prepare","delete_session","archive_session","session.clear"].includes(request.action ?? "")) {
        const owner = await fileRewindOwner(storage,channelPrefix);
        const ownView = request.session && uuid.test(request.session) && await codeFileView(storage,channelPrefix+request.session);
        const resumeAtCursor = request.action === "resume" && ownView && ownView.fileCursor && ownView.fileCursor === request.messageId &&
          (!owner || owner === channelPrefix + request.session);
        if (!resumeAtCursor && (owner || ownView && ownView.fileCursor)) throw new ProjectTranscriptError("Fast forward the Code conversation before changing this checkout.");
      }
      if (request.action === "session.results") {
        const { session, path } = request;
        if (!endpoint || typeof session !== "string" || !uuid.test(session) ||
          path !== undefined && !isCodingPath(path)) {
          throw new CheckoutReferenceError("Choose an open Code conversation.");
        }
        const channel = channelPrefix + session;
        const pointer = "session-id:" + channel;
        const binding = await publishedProjectSession(storage, pointer);
        if (!binding) throw new CheckoutReferenceError("The Code conversation is unavailable.");
        const saved = JSON.parse(binding);
        const rows = await messages.loadSession(saved.id);
        const permitted = (rows: readonly ConversationRecord[]) =>
          rows.every((row) => canFlowTo(row.classification, classification));
        if (!permitted(rows)) throw new CheckoutReferenceError("The Code conversation is unavailable.");
        const verify = async () => {
          await reauthorize();
          if (await publishedProjectSession(storage, pointer) !== binding || await Deno.realPath(repo) !== repo ||
            !permitted(await messages.loadSession(saved.id))) {
            throw new CheckoutReferenceError("The Code conversation changed.");
          }
          checked();
        };
        const report = await results.read({
          channel, path, hidden: (await codeFileView(storage,channel)).hidden, git: (args, cwd = repo) => runGit(args, cwd, signal, Infinity),
          authorize: async (path) => (await (reader ??= createReader())).authorizeCodingRead!(path, signal), verify,
          legacy: () => oldResultSnapshots(channel, saved.id, rows),
        });
        await verify();
        send({ type: "coding_result", project, session, text: JSON.stringify(report) });
        return;
      }
      const revertScope = {
        channelPrefix,
        classification,
        repository: repo,
        snapshotDirectory: snapshotDir,
        checked,
        reauthorize,
        recordFileChanges,
        invalidateCellCheckpoint: (channel: string) => storage.delete(codeReplKey(channel)),
      };
      if (request.action === "abandon_turn_transition") {
        const result = await reverts.abandon(
          revertScope,
          request.apply === true,
          request.token,
        );
        checked();
        send({
          type: "coding_result",
          project,
          session: result.session,
          text: serializeCodeChange(result),
        });
        return;
      }
      const pendingTransition = await reverts.pending(channelPrefix);
      const action = request.action ?? "";
      if (action === "session.clear") {
        const session = request.session;
        if (!endpoint || typeof session !== "string" || !uuid.test(session)) {
          throw new ProjectTranscriptError("Open the Code conversation before clearing it.");
        }
        const channel = channelPrefix + session;
        await navigator.locks.request(codeSessionLocationLock(channel), () =>
          navigator.locks.request(codePromptQueueLock(channel), async () => {
            await reauthorize();
            if (lifecycle.active(channel) || pendingTransition ||
              await reverts.review(revertScope, session) || await readQueuedCodeMove(storage, channel)) {
              throw new ProjectTranscriptError("Finish the active Code work before clearing this conversation.");
            }
            const key = promptQueueKey(channel);
            const queued = await storage.get(key);
            const waiting = queued && clearPromptQueueEntries(queued);
            if (waiting && (waiting.pendingWithdrawal ||
              waiting.items.some(({ id }) => admissions.isActive(channelPrefix, id)))) {
              throw new ProjectTranscriptError("Resolve the active queued prompt before clearing this conversation.");
            }
            await resetProjectTranscript(
              storage,
              messages,
              "session-id:" + channel,
              classification,
              [{ key, expected: queued, value: waiting ? waiting.value : null }],
              reauthorize,
              purgeCodeHistory,
            );
          })
        );
        checked();
        send({ type: "coding_result", project, session, text: JSON.stringify({ cleared: true }) });
        return;
      }
      if (stagedRevertActions.has(action)) {
        const session = request.session;
        if (typeof session !== "string" || !uuid.test(session)) {
          throw new CodeTurnRevertError("Choose a coding session.");
        }
        if (pendingTransition && action !== "session.revert.status") {
          await reverts.recover(revertScope);
        }
        await reauthorize();
        let staged;
        let retained;
        if (action === "session.revert.status") {
          staged = await reverts.review(revertScope, session);
        } else if (action === "session.revert.stage") {
          if (request.files !== undefined && typeof request.files !== "boolean") {
            throw new CodeTurnRevertError("Choose whether to include files.");
          }
          staged = await navigator.locks.request(
            codePromptQueueLock(channelPrefix + session),
            async () => {
              const queue = conversationPromptQueue(storage, current);
              if ((await queue.list(channelPrefix + session)).length) {
                throw new CodeTurnRevertError("Clear the queued prompts before staging a revert.");
              }
              return reverts.stage(revertScope, session, request.messageId, request.files !== false, request.headId);
            },
          );
        } else if (action === "session.revert.clear") {
          retained = await reverts.clear(revertScope, session);
        } else {
          if (await reverts.commit(revertScope, session)) {
            await storage.delete(receiptPrefix + channelPrefix + session);
          }
        }
        await reauthorize();
        checked();
        send({
          type: "coding_result",
          project,
          session,
          text: serializeCodeChange({ staged, paths: retained }),
        });
        return;
      }
      const staged = await reverts.hasReview(channelPrefix);
      if (
        staged &&
        !transitionInspection.has(action) &&
        !followingLog && action !== "message" && action !== "log" &&
        !(queueRequest && request.operation !== "take")
      ) {
        throw new CodeTurnRevertError("Clear or commit the staged Code revert before changing the worktree.");
      }
      const resolveDraftAttachments = async (
        { checkoutFiles = [], reviewComments = [], images = [] }: Pick<
          CodeQueuedDraft, "checkoutFiles" | "reviewComments" | "images"
        >,
        channel: string,
        classification: ClassificationLevel,
        attachmentRegistry: LlmProviderRegistry,
      ) => {
        const attachments = [];
        if (images.length) {
          try {
            checkInput(false, true);
            validateCodeImages(images, classification);
          } catch (error) {
            if (error instanceof CodePromptQueueError) throw new CheckoutReferenceError(error.message);
            throw error;
          }
          attachments.push(...images);
        }
        let notes: readonly string[] = [];
        if (checkoutFiles.length || reviewComments.length) {
          const workspace = await createWorkspace({ basePath: join(canonicalBase, project), agentId: tree });
          const authorization = await factory.create(channelPrefix + "attachments", {
            workspace,
            ceiling: classification,
            codingTurn: {
              repository: repo,
              classification,
              registry: attachmentRegistry,
              mode: "plan",
              isCurrent: () => current() && !signal?.aborted && !removing.has(key),
            },
          });
          const read = authorization.authorizeCodingRead;
          if (!read) throw new CheckoutReferenceError("Checkout attachment authorization is unavailable.");
          attachments.push(...await resolveCheckoutFiles(repo, checkoutFiles, (path) => read(path, signal)));
          if (reviewComments.length) {
            try {
              checkInput(reviewComments.some(({ clipboard }) => clipboard), false);
            } catch (error) {
              if (error instanceof CodePromptQueueError) throw new CheckoutReferenceError(error.message);
              throw error;
            }
            const review = await resolveCodeReviewComments(repo, channel, (args) => runGit(args, repo, signal), (path) => read(path, signal), reviewComments);
            attachments.push(...review.attachments);
            notes = review.notes;
          }
        }
        if (attachments.reduce((sum, file) => sum + attachmentBytes(file), 0) > MAX_IMAGE_BYTES) {
          throw new CheckoutReferenceError("Attach up to 10 MB of images and checkout files.");
        }
        return { attachments, notes };
      };
      if (queueRequest) {
        if (request.operation === "move" && typeof request.session === "string" &&
          typeof request.queueId === "string" && typeof request.position === "number" &&
          Array.isArray(request.order) && request.order.every((id) => typeof id === "string")) {
          const pending = await readQueuedCodeMove(storage, channelPrefix + request.session);
          if (pending) {
            const before = new Set(pending.intent.preceding);
            const moving = request.queueId.toLowerCase();
            const ordered = request.order.map((id) => id.toLowerCase()).filter((id) => id !== moving);
            const boundary = ordered.filter((id) => before.has(id)).length;
            if (before.has(moving) ? request.position > boundary : request.position < boundary) {
              throw new CodePromptQueueError("Keep earlier Code prompts ahead of the queued move.");
            }
          }
        }
        if (
          pendingTransition && request.operation === "take" &&
          !admittedQueueHead
        ) {
          throw new CodeTurnTransitionConflict(
            "Resolve the pending Code turn before starting another prompt.",
          );
        }
        const queueOptions = {
          scope: { channelPrefix, project, worktree: tree, classification },
          storage,
          messages,
          current: () => current() && !signal?.aborted && !removing.has(key),
          async reauthorize() {
            await reauthorize();
            if (removing.has(key) || await Deno.realPath(repo) !== repo) {
              throw Error("The Code checkout changed.");
            }
          },
          checkInput,
          async authorizeDraftContext(draft: CodeQueuedDraft, channel: string) {
            if (!endpoint || pendingTransition || staged) {
              throw new CodePromptQueueError("The Code draft context is unavailable while the session is changing.");
            }
            await resolveDraftAttachments(draft, channel, classification, registry);
          },
          isActive: (id: string) => admissions.isActive(channelPrefix, id),
          cancelAdmission: (id: string, session: string) => admissions.cancelQueued(channelPrefix, id, session),
          steering: (id: string) => admissions.isSteering(channelPrefix, id),
        };
        if (queueSendNowRequest) {
          const running = endpoint && turns.get(endpoint);
          if (!running || running.key !== key || running.session !== request.session ||
            pendingTransition || staged) {
            throw new CodePromptQueueError("The active Code turn changed.");
          }
          await handleCodePromptQueue({
            ...queueOptions,
            request: { ...request, operation: "send_now" },
            sendNow: {
              async canCommit(id) {
                const move = await readQueuedCodeMove(storage, channelPrefix + running.session);
                if (move && !move.intent.preceding.includes(id)) {
                  throw new CodePromptQueueError("This prompt is queued after the Code session move.");
                }
                return !!endpoint && turns.get(endpoint) === running && running.open;
              },
              committed(queueId) {
                running.open = false;
                send({ type: "coding_send_now_committed", queueId });
              },
            },
          });
          return;
        }
        if (queueSteerRequest) {
          // Runs under the session queue lock after the owner, session,
          // classification and every queued entry were checked again. Only
          // the turn this same authenticated connection runs can take it.
          await handleCodePromptQueue({
            ...queueOptions,
            request: { ...request, operation: "steer" },
            async steer(id, version) {
              const running = endpoint && turns.get(endpoint);
              if (!running || running.key !== key || running.session !== request.session) return false;
              const move = await readQueuedCodeMove(storage, channelPrefix + running.session);
              if (move && !move.intent.preceding.includes(id)) {
                throw new CodePromptQueueError("This prompt is queued after the Code session move.");
              }
              if (
                !running.open || running.guidance.length + running.steers.length >= 8 ||
                !await admissions.steer(channelPrefix, id, running.session, version)
              ) return false;
              running.steers.push(id);
              return true;
            },
          });
          // The hand-off is now durable, so a later failure here must not be
          // reported as a rejection. Report what is stored now. With the
          // owner gone or the request aborted nothing is sent; the queue
          // listing reconciles the entry.
          const id = String(request.queueId).toLowerCase();
          const state = await codeQueueSteerState(
            storage,
            channelPrefix,
            String(request.session),
            id,
          ).catch(() => "accepted" as const);
          if (!current() || signal?.aborted) return;
          if (state === "accepted") send({ type: "coding_steered" });
          else {
            send({
              type: "error",
              message:
                "The running turn did not take this guidance. Check the Code prompt queue.",
            });
          }
          return;
        }
        const result = inboxRequest
          ? await handleCodeInbox({
            ...queueOptions,
            request,
            async admission(id) {
              const receipt = await admissions.read(channelPrefix, id);
              return receipt && {
                session: receipt.session,
                queued: await admissions.wasQueued(channelPrefix, id),
              };
            },
            moved: async (id) =>
              !!await movedCodeRequest(storage, channelPrefix, id),
          })
          : await handleCodePromptQueue({ ...queueOptions, request });
        checked();
        send({
          type: "coding_result",
          project,
          session: request.session,
          text: JSON.stringify(result),
        });
        return;
      }
      if (pendingTransition && request.action === "resume") {
        throw new CodeTurnTransitionConflict(
          "Resolve the pending Code turn recovery before resuming the conversation.",
        );
      }
      if (
        pendingTransition && !transitionInspection.has(request.action ?? "")
      ) {
        await reverts.recover(revertScope);
      }
      if (request.action === "revert_turn" || request.action === "redo_turn") {
        if (
          typeof request.session !== "string" || !uuid.test(request.session)
        ) {
          throw Error("Choose a coding session.");
        }
        const result = await reverts.execute(
          revertScope,
          request.session,
          request.action === "revert_turn" ? "undo" : "redo",
          request.apply === true,
          request.token,
        );
        checked();
        send({
          type: "coding_result",
          project,
          session: request.session,
          text: serializeCodeChange(result),
        });
        return;
      }
      const executeTerminal = async (
        terminal: CodeTerminalRequest,
        authority: {
          readonly current: () => boolean;
          readonly signal?: AbortSignal;
          readonly authorizeRead: (path: string) => Promise<boolean>;
        },
        maxOutputBytes?: number,
        scope?: string,
      ) => {
        const terminalCurrent = () =>
          authority.current() && current() && !signal?.aborted;
        let open;
        if (terminal.action === "terminal_open") {
          const directory = terminal.directory;
          if (directory !== undefined && !isCodingPath(directory)) {
            throw Error("Choose a valid Code terminal directory.");
          }
          if (commandCheckout && directory && (
            !(await Deno.lstat(await projectPath(repo, directory))).isDirectory ||
            !await authority.authorizeRead(directory)
          )) throw Error("Choose a valid Code terminal directory.");
          open = commandCheckout
            ? { checkout: commandCheckout, directory }
            : { snapshot: await projectSnapshot({
              repository: repo,
              directory,
              authorize: authority.authorizeRead,
              signal: authority.signal,
            }), directory };
          await reauthorize();
        }
        return await terminals.execute(terminal, {
          scope: scope ?? channelPrefix,
          current: terminalCurrent,
          signal: authority.signal,
          open,
          maxOutputBytes,
          readOnOpen: maxOutputBytes === undefined,
          reportLost: maxOutputBytes === undefined,
        });
      };
      if (isCodeTerminalRequest(request)) {
        let terminalScope = ownerCodeTerminalScope(channelPrefix);
        let sessionPointer: string | undefined;
        if (request.session !== undefined) {
          // Session terminals are bound to the exact published conversation.
          if (
            typeof request.session !== "string" || !uuid.test(request.session)
          ) {
            throw Error("Choose a coding session.");
          }
          terminalScope = ownerCodeTerminalScope(
            channelPrefix,
            request.session,
          );
          sessionPointer = "session-id:" + channelPrefix + request.session;
        } else if (
          request.action === "terminal_list" ||
          request.action === "terminal_read" && request.terminal === undefined
        ) {
          // Sessionless handles are operated by ID.
          throw Error("Choose a coding session.");
        }
        const requireSession = async () => {
          if (
            sessionPointer &&
            !await publishedProjectSession(storage, sessionPointer)
          ) throw Error("The coding session is unavailable.");
        };
        await requireSession();
        const terminalCurrent = () => current() && !signal?.aborted;
        let authorizeRead: (path: string) => Promise<boolean> = () =>
          Promise.resolve(false);
        if (request.action === "terminal_open" && (!commandCheckout || request.directory)) {
          if (
            request.directory !== undefined && !isCodingPath(request.directory)
          ) {
            throw Error("Choose a valid Code terminal directory.");
          }
          const workspace = await createWorkspace({
            basePath: join(canonicalBase, project),
            agentId: tree,
          });
          const runtime = await factory.create(channelPrefix + "terminal", {
            workspace,
            ceiling: classification,
            codingTurn: {
              repository: repo,
              classification,
              registry,
              mode: "plan",
              isCurrent: terminalCurrent,
            },
          });
          const authorize = runtime.authorizeCodingRead;
          if (!authorize) {
            throw Error("Code terminal snapshot authorization is unavailable.");
          }
          authorizeRead = (path) => authorize(path, signal);
        }
        const text = await executeTerminal(request, {
          current: terminalCurrent,
          signal,
          authorizeRead,
        }, undefined, terminalScope);
        try {
          if (
            request.action === "terminal_read" ||
            request.action === "terminal_open" ||
            request.action === "terminal_list"
          ) {
            await reauthorize();
            await requireSession();
          }
          checked();
          send({ type: "coding_result", project, text });
        } catch (error) {
          if (request.action === "terminal_open") {
            const { terminal } = JSON.parse(text) as { terminal: string };
            await terminals.discardUnpublished(terminal, terminalScope);
          }
          throw error;
        }
        return;
      }
      if (request.action === "snapshots") {
        await reauthorize();
        if (!pendingTransition) {
          await recoverProjectSnapshots(repo, snapshotDir, checked);
        }
        const snapshots = (await listProjectSnapshots(snapshotDir)).slice(
          0,
          100,
        );
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify({ snapshots }),
        });
        return;
      }
      const patchSession = async () => {
        if (typeof request.session !== "string" || !uuid.test(request.session)) return;
        const channel = channelPrefix + request.session;
        const binding = await publishedProjectSession(storage, "session-id:" + channel);
        if (binding) return { channel, runtime: JSON.parse(binding).id as string };
      };
      if (request.action === "patch") {
        const result = await applyProjectEdits(
          repo,
          snapshotDir,
          request.files,
          request.apply === true,
          checked,
          request.patchText,
        );
        if (result.applied && "snapshot" in result && typeof result.snapshot === "string") {
          const session = await patchSession();
          if (session) await recordFileChanges(session.channel, session.runtime, result.snapshot,
            await readProjectSnapshotChanges(snapshotDir, result.snapshot));
        }
        send({
          type: "coding_result",
          project,
          text: serializeCodeChange(result),
          snapshot: "snapshot" in result && typeof result.snapshot === "string"
            ? result.snapshot : undefined,
        });
        return;
      }
      if (request.action === "undo" || request.action === "redo") {
        if (typeof request.snapshot !== "string") {
          throw new Error("A snapshot ID is required.");
        }
        const result = await restoreProjectSnapshot(
          repo,
          snapshotDir,
          request.snapshot,
          request.action,
          request.apply === true,
          checked,
        );
        if (result.applied) {
          const session = await patchSession();
          if (session) {
            const changed = new Set(result.files.filter(file => file.action !== "unchanged").map(file => file.path));
            const changes = (await readProjectSnapshotChanges(snapshotDir, request.snapshot))
              .filter(change => changed.has(change.path)).map(({ path, before, after }) =>
                request.action === "undo" ? { path, before: after, after: before } : { path, before, after });
            await recordFileChanges(session.channel, session.runtime, crypto.randomUUID(), changes);
          }
        }
        send({
          type: "coding_result",
          project,
          text: serializeCodeChange(result),
        });
        return;
      }
      if (request.action === "session.delete.preview" || request.action === "delete_session" && endpoint) {
        if (!endpoint || typeof request.session !== "string" || !uuid.test(request.session)) return;
        const session = request.session;
        const scope = { project, worktree: tree, classification, session };
        const channel = channelPrefix + session;
        const mainKey = project + ":main";
        const reserveMain = !!remote && tree !== "main" && !active.has(mainKey);
        if (reserveMain) active.add(mainKey);
        try {
          const result = await navigator.locks.request(codePromptQueueLock(channel), async () => {
            await reauthorize();
            const queued = await conversationPromptQueue(storage, current).snapshot(channel);
            if (queued.pendingWithdrawal || lifecycle.active(channel) ||
              hasLiveCodingJobs(storage, channel) || [...background.values()].some(entry => entry.key === key && entry.status === "running")) {
              throw new CodePromptQueueError("Resolve the pending Code work before deleting this session.");
            }
            const preview = request.action === "session.delete.preview";
            const settling = !preview && await deletedProjectSession(storage, "session-id:" + channel);
            const reviewed = settling ? undefined : await checkoutCleanup.review(scope, !!remote);
            // A transcript-only delete is fenced by this worktree's lock and
            // the exact session queue lock. Only checkout cleanup needs other
            // worktrees idle.
            if (remote && (!reviewed || reviewed.disposition !== "conversation") &&
              (tree === "main"
                ? [...active].some(entry => entry !== key && entry.startsWith(project + ":"))
                : !reserveMain)) {
              throw new CodeWorktreeError("Wait for the managed Code checkout to become idle.");
            }
            if (preview && reviewed) {
              await reauthorize();
              return { token: reviewed.token, disposition: reviewed.disposition };
            }
            if (reviewed && request.checkoutToken !== undefined && request.checkoutToken !== reviewed.token) {
              throw new ProjectTranscriptError("The Code workspace changed. Review its deletion again.");
            }
            await reauthorize();
            removing.add(key);
            try {
              return await handleProjectTranscript(
                request, channelPrefix, classification, storage, messages, checked, purgeCodeHistory,
                false, { expectedPointer: reviewed?.saved, checkout: reviewed?.mutation },
              );
            } finally {
              removing.delete(key);
            }
          });
          checked();
          send({ type: "coding_result", project, session, text: JSON.stringify(result) });
        } finally {
          if (reserveMain) active.delete(mainKey);
        }
        return;
      }

      if (
        [
          "sessions",
          "history",
          "message",
          "log",
          "export",
          "import",
          "fork",
          "rename_session",
          "archive_session",
          "unarchive_session",
          "delete_session",
          "resume",
        ].includes(request.action ?? "")
      ) {
        const resumed = request.action === "resume";
        const historyView = request.action === "history" ? request.view : undefined;
        if (historyView !== undefined && !endpoint) return;
        if (
          resumed && (!endpoint || typeof request.session !== "string" ||
            lifecycle.active(channelPrefix + request.session))
        ) {
          throw new ChatHistoryEditError(
            "Wait for the active Code turn to finish.",
          );
        }
        // Timeline reads were admitted against this checkout above. Recheck
        // the live GitHub grant after assembling the page, before delivery.
        if (historyView !== "timeline") await reauthorize();
        const forking = request.action === "fork" && typeof request.session === "string" && uuid.test(request.session)
          ? await rewindScope(request.session) : undefined;
        const parentView = forking && await codeFileView(storage,forking.channel);
        const resumeView = resumed && typeof request.session === "string" && await codeFileView(storage,channelPrefix+request.session);
        let omitted: string[] = [];
        if (resumeView && resumeView.fileCursor && typeof request.session === "string") {
          const context = await rewindScope(request.session);
          const all = await context.checkpoints();
          const kept = retainedFileCheckpoints(all,context.ids,resumeView.fileCursor);
          omitted = all.slice(kept.length).map(row => row.id);
        }
        const forkFiles = forking && parentView ? {
          forkThrough: request.beforeMessage === undefined && parentView.fileCursor || undefined,
          async forkFiles(child: string, runtime: string, prefix: readonly ConversationRecord[]) {
            const childChannel = channelPrefix + child;
            const copied = await messages.loadSession(runtime);
            const map = new Map(prefix.map((row,i) => [row.message_id,copied[i].message_id]));
            const last = prefix.findLast(visibleChatHistoryMessage)?.message_id;
            const full = prefix.length === forking.rows.length;
            const history = await forking.checkpoints();
            const kept = full ? history : last ? retainedFileCheckpoints(history,forking.ids,last) : [];
            const target = last ?? forking.ids[0];
            const head = forking.ids.at(-1);
            if (parentView.enabled && head && target) {
              await moveCodeFileCursor(storage,{...forking,headId:head,cursor:parentView.fileCursor,messageId:target});
            }
            const dest = codeFileCheckpoints(snapshotDir,child);
            for (const cp of kept) {
              if (cp.unavailable) throw new ProjectTranscriptError("The file history for this fork is unavailable.");
              const anchor = map.get(cp.anchorMessageId);
              if (anchor) await dest.record(cp.turnId,anchor,cp.changes);
            }
            await results.fork(forking.channel,childChannel,new Set(kept.map(cp => cp.turnId)),
              hiddenEdits(history,kept.length),full,() => oldResultSnapshots(forking.channel,forking.runtime,forking.rows));
            await storage.set(codeFileRewindKey(childChannel),JSON.stringify({enabled:parentView.enabled,fileCursor:null}));
          },
          async discardForkFiles(child:string) {
            await codeFileCheckpoints(snapshotDir,child).clear();
            await purgeCodeFileView(storage,channelPrefix+child);
            await storage.delete(codeSessionResultsKey(channelPrefix+child));
          },
        } : undefined;
        const editTranscript = () =>
          handleProjectTranscript(
            request,
            channelPrefix,
            config.classification,
            storage,
            messages,
            checked,
            purgeCodeHistory,
            !!endpoint,
            forkFiles,
          );
        const changesQueueScope = resumed ||
          request.action === "archive_session" ||
          request.action === "unarchive_session" ||
          request.action === "delete_session";
        const result =
          changesQueueScope && typeof request.session === "string" &&
            uuid.test(request.session)
            ? await navigator.locks.request(
              codePromptQueueLock(channelPrefix + request.session),
              async () => {
                const queue = conversationPromptQueue(storage, current);
                const channel = channelPrefix + request.session;
                if (resumed && (await queue.list(channel)).length) {
                  throw new ChatHistoryEditError(
                    "Clear the queued Code prompts before resuming the conversation.",
                  );
                }
                const edited = await editTranscript();
                if (resumed) await storage.delete(codeReplKey(channel));
                return edited;
              },
            )
            : await editTranscript();
        if (forking) await releaseForkedFileView(storage,forking.channel,channelPrefix);
        if (resumeView && resumeView.fileCursor && typeof request.session === "string") {
          const channel = channelPrefix+request.session;
          await results.keepCursor(channel,resumeView.hidden ?? []);
          await storage.set(codeFileRewindKey(channel),JSON.stringify({enabled:resumeView.enabled,fileCursor:null,
            omitted:[...resumeView.omitted ?? [],...omitted]}));
          await releaseForkedFileView(storage,channel,channelPrefix);
        }
        if (resumed) {
          const channel = channelPrefix + request.session;
          await retryStorageCleanup(async () => {
            await reverts.discardEditedHistory(channel);
            await storage.delete(receiptPrefix + channel);
          });
        }
        if (
          request.action === "history" && typeof request.session === "string" &&
          (historyView === undefined || historyView === "timeline")
        ) {
          const channel = channelPrefix + request.session;
          const raw = await storage.get(receiptPrefix + channel);
          const receipt: (TurnReceipt & { requestId?: string }) | undefined =
            raw ? JSON.parse(raw) : undefined;
          const requested = receipt?.requestId
            ? await admissions.read(channelPrefix, receipt.requestId)
            : undefined;
          if (requested && requested.session !== request.session) {
            throw Error("The Code request receipt belongs to another session.");
          }
          const lastTurn: TurnReceipt | undefined = requested
            ? {
              outcome: requested.outcome === "pending"
                ? "running"
                : requested.outcome,
              snapshot: requested.snapshot,
            }
            : receipt?.outcome === "running" && !lifecycle.active(channel)
            ? { ...receipt, outcome: "interrupted" }
            : receipt?.outcome
            ? receipt
            : undefined;
          const restrictedHistory = "restrictedHistory" in result;
          const resolvedTurn = !restrictedHistory && lastTurn && !lifecycle.active(channel)
            ? await resolveReceiptSnapshot(repo, request.session, lastTurn, requested ? receipt?.requestId : undefined)
            : lastTurn;
          const staged = restrictedHistory ? undefined : await reverts.review(revertScope, request.session);
          const selection = await selectionSummary(channel);
          await reauthorize();
          checked();
          send({
            type: "coding_result",
            project,
            text: serializeCodeChange({
              ...result,
              staged,
              ...(!restrictedHistory && { fileRewind: fileRewindStatus(await codeFileView(storage,channel)) }),
              selection,
              lastTurn: resolvedTurn && {
                outcome: resolvedTurn.outcome,
                snapshot: restrictedHistory ? undefined : resolvedTurn.snapshot,
              },
            }),
          });
          return;
        }
        await reauthorize();
        checked();
        send({ type: "coding_result", project, text: JSON.stringify(result) });
        return;
      }
      if (request.action === "usage") {
        if (
          request.session !== undefined &&
          (typeof request.session !== "string" || !uuid.test(request.session))
        ) {
          throw new CodeUsageQueryError("Invalid usage scope.");
        }
        // Keys are bound to this project, worktree and classification.
        const prefix = codeUsagePrefix + channelPrefix;
        const view = request.view;
        if (view === "context" || view === "stats") {
          const contextQuery = view === "context"
            ? parseCodeContextQuery(request)
            : undefined;
          const statsQuery = view === "stats"
            ? parseCodeStatsQuery(request)
            : undefined;
          if (contextQuery && !request.session) {
            throw new CodeUsageQueryError("Choose a coding session.");
          }
          const keys = request.session
            ? [prefix + request.session]
            : (await storage.list(prefix)).filter((key) =>
              uuid.test(key.slice(prefix.length))
            ).slice(0, 200);
          const sessions = await Promise.all(keys.map(async (key) => ({
            session: key.slice(prefix.length),
            stored: await storage.get(key),
          })));
          if (request.session) {
            const channel = channelPrefix + request.session;
            const pointer = "session-id:" + channel;
            if (
              await deletedProjectSession(storage, pointer) ||
              (sessions[0].stored === null &&
                await publishedProjectSession(storage, pointer) === null)
            ) throw new CodeUsageQueryError("The coding session was not found.");
          }
          await reauthorize();
          const report = contextQuery
            ? codeContextUsage(
              request.session!,
              sessions[0].stored,
              contextQuery,
            )
            : codeUsageStats(sessions, statsQuery!);
          checked();
          send({
            type: "coding_result",
            project,
            ...(request.session ? { session: request.session } : {}),
            text: JSON.stringify(report),
          });
          return;
        }
        if (view !== undefined) {
          throw new CodeUsageQueryError("Invalid usage view.");
        }
        const keys = request.session
          ? [prefix + request.session]
          : (await storage.list(prefix)).slice(0, 200);
        const sessions = await Promise.all(keys.map(async (key) => ({
          session: key.slice(prefix.length),
          turns: JSON.parse(await storage.get(key) ?? "[]"),
        })));
        await reauthorize();
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify({ sessions }),
        });
        return;
      }
      if (request.action === "diff" && request.review === true) {
        const session = request.session;
        if (!endpoint || typeof session !== "string" || !uuid.test(session)) {
          throw new CheckoutReferenceError("Open a Code session before reviewing diff lines.");
        }
        const pointer = "session-id:" + channelPrefix + session;
        const binding = await publishedProjectSession(storage, pointer);
        if (!binding || JSON.parse(binding).archived ||
          !(await messages.loadSession(JSON.parse(binding).id)).every((row) => canFlowTo(row.classification, classification))) {
          throw new CheckoutReferenceError("The Code session is unavailable.");
        }
        const workspace = await createWorkspace({ basePath: join(canonicalBase, project), agentId: tree });
        const runtime = await factory.create(channelPrefix + "review", {
          workspace,
          ceiling: classification,
          codingTurn: {
            repository: repo,
            classification,
            registry,
            mode: "plan",
            isCurrent: () => current() && !signal?.aborted && !removing.has(key),
          },
        });
        const read = runtime.authorizeCodingRead;
        if (!read) throw new CheckoutReferenceError("Checkout review authorization is unavailable.");
        const preview = await checkoutReviewPreview(repo, channelPrefix + session, (args) => runGit(args, repo, signal), (path) => read(path, signal));
        await reauthorize();
        if (await publishedProjectSession(storage, pointer) !== binding || await Deno.realPath(repo) !== repo) {
          throw new CheckoutReferenceError("The Code session changed.");
        }
        checked();
        send({ type: "coding_result", project, session, text: JSON.stringify({ preview }) });
        return;
      }
      if (
        request.action === "status" || request.action === "diff" ||
        request.action === "worktrees"
      ) {
        const args = request.action === "status"
          ? ["status", "--short", "--branch", "--untracked-files=normal"]
          : request.action === "diff"
          ? ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"]
          : ["worktree", "list", "--porcelain"];
        let output = await runGit(args, repo, signal);
        if (request.action === "diff") {
          const newPaths = (await runGit(
            ["ls-files", "--others", "--exclude-standard", "-z"],
            repo,
            signal,
          ))
            .split("\0").filter(isCodingPath).slice(0, 40);
          for (const relative of newPaths) {
            if (output.length >= 128_000) break;
            const path = await projectPath(repo, relative).catch(() =>
              undefined
            );
            const info = path && await Deno.lstat(path).catch(() => undefined);
            if (info && info.isFile && info.size <= 64_000) {
              output += await runGit(
                [
                  "diff",
                  "--no-index",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--",
                  "/dev/null",
                  "./" + relative,
                ],
                repo,
                signal,
              );
            }
          }
        }
        const text = redactCredentialText(output.slice(0, 131_072));
        checked();
        send({ type: "coding_result", project, text });
        return;
      }
      if (request.action === "files") {
        const prefix = typeof request.prefix === "string"
          ? request.prefix.toLowerCase().slice(0, 256)
          : "";
        const prefixCompletion = request.mention === true && request.prefixCompletion === true;
        const target = request.mention === true && request.sessionReferences === true && typeof request.sessionTarget === "string"
          ? request.sessionTarget
          : undefined;
        const skillTarget = request.mention === true && request.sessionReferences === true
          ? parsePromptSkillReference(request.skillTarget)
          : undefined;
        let binding: string | null = null;
        const pointer = "session-id:" + channelPrefix + request.session;
        let authorize: ((path: string) => Promise<boolean>) | undefined;
        if (request.mention === true) {
          if (!endpoint || typeof request.session !== "string" || !uuid.test(request.session)) {
            throw new CheckoutReferenceError("Open a Code session before choosing files.");
          }
          binding = await publishedProjectSession(storage, pointer);
          if (!binding || JSON.parse(binding).archived ||
            !(await messages.loadSession(JSON.parse(binding).id)).every((row) => canFlowTo(row.classification, classification))) {
            throw new CheckoutReferenceError("The Code session is unavailable.");
          }
          if (!target && !skillTarget) {
            const workspace = await createWorkspace({ basePath: join(canonicalBase, project), agentId: tree });
            const runtime = await factory.create(channelPrefix + "mentions", {
              workspace,
              ceiling: classification,
              codingTurn: {
                repository: repo,
                classification,
                registry,
                mode: "plan",
                isCurrent: () => current() && !signal?.aborted && !removing.has(key),
              },
            });
            const read = runtime.authorizeCodingRead;
            if (!read) throw new CheckoutReferenceError("Checkout attachment authorization is unavailable.");
            authorize = (path) => read(path, signal);
          }
        }
        const matchingPaths = new Set((target || skillTarget ? "" : await runGit(
          ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
          repo,
          signal,
        ))
          .split("\0").filter((path) =>
            (authorize ? attachmentPath(path) : isCodingPath(path)) &&
            (prefixCompletion ? path.toLowerCase().startsWith(prefix)
              : authorize ? matchesCheckoutMention(path, prefix) : path.toLowerCase().includes(prefix))
          ));
        const candidates = [...matchingPaths];
        if (authorize) {
          candidates.sort((left, right) =>
            Number(!left.toLowerCase().includes(prefix)) - Number(!right.toLowerCase().includes(prefix))
          );
        }
        const matches: string[] = [];
        const page = prefixCompletion && candidates.length > checkoutMentionWindow
          ? [] : candidates.slice(0, checkoutMentionWindow);
        for (const candidate of page) {
          if (!authorize || await authorize(candidate)) matches.push(candidate);
        }
        if (binding) {
          await reauthorize();
          if (removing.has(key) || await publishedProjectSession(storage, pointer) !== binding ||
            await Deno.realPath(repo) !== repo) {
            throw new CheckoutReferenceError("The Code session changed.");
          }
        }
        let mentions: { session: string; title: string }[] | undefined;
        if (binding && request.sessionReferences === true) {
          const query = typeof request.sessionQuery === "string" ? request.sessionQuery.slice(0, 256) : "";
          const catalog = skillTarget ? { sessions: [] } : await listCodeSidebarSessions({
            baseDir, projects, repositories, storage, messages, access, classification,
            ...(target && { onlySessions: new Set([target]) }),
          });
          mentions = catalog.sessions.flatMap((entry) => {
            if (entry.session === request.session || removing.has(entry.project + ":" + entry.worktree)) return [];
            const title = redactCredentialText(entry.title);
            const rank = target ? (entry.session === target ? 0 : undefined)
              : query ? codeSessionTitleRank(title, query) ?? (entry.session.startsWith(query.toLowerCase()) ? 0 : undefined)
              : entry.project === project && entry.worktree === tree ? 0 : undefined;
            return rank === undefined ? [] : [{ session: entry.session, title, rank }];
          }).sort((left, right) => left.rank - right.rank)
            .slice(0, 20).map(({ session, title }) => ({ session, title }));
          await reauthorize();
          if (target && mentions.length) {
            const entry = catalog.sessions.find(({ session }) => session === target);
            const selected = entry && await publishedProjectSession(storage,
              `session-id:coding:${entry.project}:${entry.worktree}:${classification}:${target}`);
            if (!selected || JSON.parse(selected).archived) mentions = [];
          }
          if (removing.has(key) || await publishedProjectSession(storage, pointer) !== binding) {
            throw new CheckoutReferenceError("The Code session changed.");
          }
        }
        let agents: ReturnType<typeof listCodeSessionAgents> = [];
        if (mentions && !target && !skillTarget) {
          const query = typeof request.sessionQuery === "string" ? request.sessionQuery.slice(0, 256) : "";
          try {
            agents = listCodeSessionAgents(agentProfiles, registry, classification, live)
              .filter(({ id, name }) => matchesCheckoutMention(id, query) || matchesCheckoutMention(name, query))
              .slice(0, 20);
          } catch {
            // Reviewed profiles are optional; existing references remain available.
          }
        }
        const skills: { id: string; revision: string }[] = [];
        if (mentions && !target && factory.codeSkills) {
          const reader = factory.codeSkills;
          try {
            const saved = await selections.read(channelPrefix + request.session);
            const profile = saved.agent === undefined ? undefined :
              resolveCodeSessionAgent(agentProfiles, saved.agent, registry, classification, live);
            const scope = { classification, profile, checked };
            const query = typeof request.sessionQuery === "string" ? request.sessionQuery.slice(0, 128) : "";
            const candidates = skillTarget ? [skillTarget] :
              (await reader.list(scope)).filter(({ id }) => matchesCheckoutMention(id, query)).slice(0, 8);
            for (const candidate of candidates) {
              try {
                const { id, revision } = await reader.activate(
                  scope, candidate.id, skillTarget?.revision,
                );
                skills.push({ id, revision });
              } catch {
                // A stale or unapproved skill is absent from the picker.
              }
            }
            if ((await selections.read(channelPrefix + request.session)).agent !== saved.agent ||
              (profile && !codeSessionAgentReader(agentProfiles, profile, registry, classification, live)())) {
              skills.length = 0;
            }
          } catch {
            // The skill catalog can be unavailable while other references remain usable.
            skills.length = 0;
          }
          await reauthorize();
          if (removing.has(key) || await publishedProjectSession(storage, pointer) !== binding ||
            await Deno.realPath(repo) !== repo) {
            throw new CheckoutReferenceError("The Code session changed.");
          }
        }
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify(mentions ? { files: matches, sessions: mentions, agents, skills } : matches),
        });
        return;
      }
      if (request.action === "preview") {
        if (!isCodingPath(request.path)) throw new Error("Choose a file.");
        const start = request.start ?? 1;
        const end = request.end ?? (typeof start === "number" ? start + 49 : 0);
        if (
          typeof start !== "number" || typeof end !== "number" ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) || start < 1 || end < start ||
          end - start > 199
        ) {
          throw new Error("Choose a line range of up to 200 lines.");
        }
        const file = request.path;
        let source: string;
        if (request.fileTab === true) {
          const session = request.session;
          if (!endpoint || typeof session !== "string" || !uuid.test(session) || !attachmentPath(file)) {
            throw new CheckoutReferenceError("Choose a file in an open Code session.");
          }
          const pointer = "session-id:" + channelPrefix + session;
          const binding = await publishedProjectSession(storage, pointer);
          if (!binding || JSON.parse(binding).archived ||
            !(await messages.loadSession(JSON.parse(binding).id)).every((row) => canFlowTo(row.classification, classification))) {
            throw new CheckoutReferenceError("The Code session is unavailable.");
          }
          const workspace = await createWorkspace({ basePath: join(canonicalBase, project), agentId: tree });
          const runtime = await factory.create(channelPrefix + "preview", {
            workspace,
            ceiling: classification,
            codingTurn: {
              repository: repo,
              classification,
              registry,
              mode: "plan",
              isCurrent: () => current() && !signal?.aborted && !removing.has(key),
            },
          });
          const read = runtime.authorizeCodingRead;
          if (!read || !await read(file, signal)) {
            throw new CheckoutReferenceError("The file is unavailable under the project read policy.");
          }
          try {
            source = new TextDecoder("utf-8", { fatal: true }).decode(readWorkspaceAttachment(repo, file, 256_000));
            if (/\p{Cc}/u.test(source.replaceAll(/[\n\r\t]/g, ""))) throw Error("Binary file.");
          } catch {
            throw new CheckoutReferenceError("The file could not be read safely.");
          }
          await reauthorize();
          const currentBinding = await publishedProjectSession(storage, pointer);
          if (!currentBinding || JSON.parse(currentBinding).id !== JSON.parse(binding).id ||
            JSON.parse(currentBinding).archived || removing.has(key) || await Deno.realPath(repo) !== repo ||
            !await read(file, signal)) {
            throw new CheckoutReferenceError("The checkout or session changed.");
          }
        } else source = await readProjectText(repo, file, 256_000);
        const visible = redactCredentialLines(source);
        const lines = (fileTabPreview ? checkoutFileLines(visible) : visible.split("\n")).slice(start - 1, end);
        const text = lines.map((line, index) => `${start + index}  ${line}`).join("\n");
        checked();
        send({
          type: "coding_result",
          project,
          text: request.fileTab === true ? JSON.stringify({ content: text }) : text,
        });
        return;
      }
      if (request.action === "commands") {
        send({
          type: "coding_result",
          project,
          text: JSON.stringify(Object.keys(config.commands ?? {})),
        });
        return;
      }
      if (request.action === "remove") {
        if (!configured || tree === "main" ||
          await storage.get(codeWorktreeCatalogKey(channelPrefix)) ||
          !await managedProjectWorktree(main, repo)) {
          throw new CodeWorktreeError("Review and remove a secondary checkout in Worktrees.");
        }
        removing.add(key);
        try {
          if (await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching"], repo, signal)) {
            throw new CodeWorktreeError("The worktree contains changes. Save or remove them before removing the worktree.");
          }
          await reauthorize();
          await runGit(["worktree", "remove", "--", repo], main, signal);
          await retryStorageCleanup(() => purgeWorktree(channelPrefix));
        } finally {
          removing.delete(key);
        }
        send({
          type: "coding_result",
          project,
          text: `Removed ${project}/${tree}.`,
        });
        return;
      }

      if (
        !["run", "command", "compact"].includes(request.action ?? "") ||
        (request.session !== undefined &&
          (typeof request.session !== "string" ||
            !uuid.test(request.session))) ||
        (request.mode !== undefined && request.mode !== "plan" &&
          request.mode !== "build") ||
        (request.agent !== undefined && !isAgentProfileId(request.agent)) ||
        (request.directory !== undefined && !isCodingPath(request.directory))
      ) {
        throw new Error("Invalid coding request.");
      }
      // A skill run carries only the skill ID and reviewed revision; its
      // message is built from the installed skill after authorization at use.
      const skillId = validSkillSelector(request.skill) ? request.skill : undefined;
      const hasPromptSkill = request.promptSkill !== undefined || request.promptSkills !== undefined;
      const singlePromptSkill = parsePromptSkillReference(request.promptSkill);
      const promptSkills = request.promptSkills === undefined
        ? singlePromptSkill && [singlePromptSkill]
        : parsePromptSkillReferences(request.promptSkills);
      if (hasPromptSkill) {
        const prompt = typeof request.prompt === "string" && codePromptText({
          prompt: request.prompt,
          upload: request.upload,
          attachmentOffset: request.attachmentOffset,
        });
        if (
          (request.promptSkill !== undefined && request.promptSkills !== undefined) ||
          !promptSkills || !endpoint || !request.session || request.action !== "run" ||
          request.skill !== undefined || request.skillRevision !== undefined ||
          request.source !== undefined || request.agent !== undefined || !prompt ||
          (request.attachmentOffset !== undefined && !prompt.attachment) ||
          mentionedSkills(promptSkills, prompt.text).length !== promptSkills.length
        ) {
          throw new CheckoutReferenceError("Choose an approved skill from the Code composer.");
        }
      }
      if (
        (request.skill !== undefined || request.skillRevision !== undefined) &&
        (skillId === undefined || !isCodeSkillRevision(request.skillRevision) ||
          !endpoint || request.action !== "run" || request.session === undefined ||
          request.prompt !== undefined || request.agent !== undefined ||
          request.model !== undefined || request.directory !== undefined ||
          request.checkoutFiles !== undefined || request.images !== undefined || request.reviewComments !== undefined || request.source !== undefined || clipboard || upload)
      ) {
        throw new Error("Invalid coding request.");
      }
      // A conversation that already holds a row above this classification
      // cannot continue in place. Only the owner's own plain-text send, or the
      // inline continuation of its final saved prompt, first moves it to a
      // fresh context carrying the visible rows readable here. The protected
      // context stays retained and linked by the explicit reset lifecycle.
      // Nothing may be running, waiting or recoverable in the session.
      if (
        endpoint && requestId && !queuedRun && !resuming && !recoveryRequested &&
        request.action === "run" && typeof request.session === "string" &&
        uuid.test(request.session) && !clipboard && !upload &&
        Object.keys(request).every((field) => plainFollowUpFields.has(field)) &&
        (request.continueMessageId !== undefined
          ? Object.keys(request).every((field) => savedContinuationFields.has(field))
          : typeof request.prompt === "string" && !!request.prompt.trim() &&
            request.prompt.length <= 100_000 && !codeSessionMentionIds(request.prompt).length)
      ) {
        const session = request.session;
        const channel = channelPrefix + session;
        const pointer = "session-id:" + channel;
        await navigator.locks.request(codeSessionLocationLock(channel), () =>
          navigator.locks.request(codePromptQueueLock(channel), async () => {
            await reauthorize();
            const raw = await publishedProjectSession(storage, pointer);
            const saved = raw && JSON.parse(raw);
            if (!raw || !saved || saved.archived || typeof saved.id !== "string" || !uuid.test(saved.id)) return;
            const rows = await messages.loadSession(saved.id);
            const visible = rows.filter(row => canFlowTo(row.classification, classification));
            if (visible.length === rows.length) return;
            if (request.continueMessageId !== undefined &&
              !isSavedCodePrompt(visible.filter(visibleChatHistoryMessage).at(-1), request.continueMessageId)) {
              throw new CodeTurnRecoveryError("The selected message is no longer the final available Code prompt.");
            }
            const unavailable = () => new CodePromptQueueError("The Code conversation is unavailable at this classification.");
            const key = promptQueueKey(channel);
            const queued = await storage.get(key);
            const last = await storage.get(receiptPrefix + channel);
            const lastTurn = last ? JSON.parse(last) as TurnReceipt & { requestId?: string } : undefined;
            const admission = typeof lastTurn?.requestId === "string"
              ? await admissions.read(channelPrefix, lastTurn.requestId)
              : undefined;
            const jobs = createCodingJobStore({ storage, channel });
            const terminalState = JSON.parse(await terminals.execute(
              { action: "terminal_list" },
              { scope: ownerCodeTerminalScope(channelPrefix, session), current, signal },
            ));
            if (
              lifecycle.active(channel) || await reverts.pending(channelPrefix) ||
              await reverts.hasReview(channelPrefix) || await readQueuedCodeMove(storage, channel) ||
              !emptyCodePromptQueue(queued) || lastTurn?.outcome === "running" ||
              (admission && (admission.outcome === "pending" || admission.outcome === "running" ||
                admission.outcome === "interrupted" && typeof lastTurn?.requestId === "string" &&
                  await admissions.canResume(channelPrefix, lastTurn.requestId, session) &&
                  await turnRecovery.read(channelPrefix, lastTurn.requestId, session, saved.id, classification))) ||
              (await Promise.all((await jobs.ids()).map(async (id) =>
                !!jobs.live(id) || (await jobs.read(id))?.status === "running"
              ))).some(Boolean) ||
              (await questionForms.list(channel)).some((entry) => entry.status === "pending" ||
                entry.status === "answered" && !entry.delivered) ||
              !Array.isArray(terminalState?.terminals) || terminalState.terminals.length
            ) throw unavailable();
            await resetProjectTranscript(
              storage,
              messages,
              pointer,
              classification,
              // The queue, with its consumed IDs, is fenced and kept unchanged.
              [{ key, expected: queued, value: queued }],
              async () => {
                await reauthorize();
                if (await publishedProjectSession(storage, pointer) !== raw) throw unavailable();
              },
              purgeCodeHistory,
              true,
            );
          })
        );
        checked();
      }
      let prompt = request.prompt;
      let continued: { messageId: string; headId: string; contextId: string; pointer: string; binding: string; progress?: string } | undefined;
      if (request.continueMessageId !== undefined) {
        if (!endpoint || !requestId || queuedRun || resuming || request.action !== "run" ||
          typeof request.session !== "string" || typeof request.continueMessageId !== "string" ||
          !uuid.test(request.continueMessageId) || Object.keys(request).some(key => !savedContinuationFields.has(key))) {
          throw new CodeTurnRecoveryError("Choose the final saved user message in this Code conversation.");
        }
        const pointer = "session-id:" + channelPrefix + request.session;
        await reauthorize();
        const binding = await publishedProjectSession(storage, pointer);
        const record = binding && JSON.parse(binding);
        if (!binding || !record || record.archived || typeof record.id !== "string" || !uuid.test(record.id)) {
          throw new CodeTurnRecoveryError("The saved Code conversation is unavailable.");
        }
        const rows = await messages.loadSession(record.id);
        const headId = rows.at(-1)?.message_id;
        const promptIndex = savedUserPromptIndex(rows, request.continueMessageId, headId);
        const last = rows[promptIndex];
        if (!headId || !isSavedCodePrompt(last, request.continueMessageId) ||
          rows.some(row => !canFlowTo(row.classification, classification))) {
          throw new CodeTurnRecoveryError("The selected message is no longer the final available Code prompt.");
        }
        prompt = last.content;
        const trace = rows.slice(promptIndex + 1);
        // Trace payloads can require fresh source authorization. Only counts cross into this turn.
        const requests = trace.reduce((count, row) =>
          count + (row.role === "assistant" && Array.isArray(row.tool_calls) ? row.tool_calls.length : 0), 0);
        const results = trace.filter(row => row.role === "tool_call").length;
        const progress = trace.length
          ? `The saved prompt already has ${requests} tool requests and ${results} recorded tool results. ` +
            "Earlier actions may have taken effect even when a result is missing. Inspect the current checkout " +
            "and any relevant external state before repeating an action. Continue the unfinished work."
          : undefined;
        continued = { messageId: last.message_id, headId, contextId: record.id, pointer, binding, progress };
      }
      if (request.action === "command") {
        const commands = config.commands ?? {};
        if (
          !name(request.command) || !Object.hasOwn(commands, request.command)
        ) throw new Error("Choose a configured project command.");
        const path = commands[request.command];
        prompt = renderProjectCommand(
          await readProjectText(repo, path),
          path.endsWith(".json"),
          request.arguments,
        );
      }
      if (
        request.action !== "compact" && skillId === undefined &&
        (typeof prompt !== "string" || !prompt.trim() && !Array.isArray(request.images) && !Array.isArray(request.reviewComments) ||
          prompt.length > 100_000)
      ) throw new Error("Invalid coding prompt.");
      if (
        request.directory &&
        !(await Deno.lstat(await projectPath(repo, request.directory)))
          .isDirectory
      ) {
        throw new Error("Choose a project directory.");
      }
      const session = request.session ?? crypto.randomUUID();
      // The channel key binds every persisted conversation to one exact checkout and classification.
      const channel = channelPrefix + session;
      if (
        request.session !== undefined &&
        !await publishedProjectSession(storage, "session-id:" + channel)
      ) {
        throw new Error("The coding session was not found.");
      }
      // A per-request model overrides the session selection for one turn; the
      // session selection overrides the repository default. Both are validated
      // here, at use, for this repository classification.
      const saved = await selections.read(channel);
      const model = request.model ?? saved.model ?? config.model;
      const fromSession = request.model === undefined &&
        saved.model !== undefined;
      const agentId = request.agent ?? saved.agent;
      if (
        remote &&
        (config.classification === "CONFIDENTIAL" ||
          config.classification === "RESTRICTED") &&
        !registry.getClassificationOverride?.(config.classification) &&
        !Object.hasOwn(currentModelProfileAllowlists(live) ?? {}, config.classification)
      ) {
        checked();
        send({
          type: "error",
          message:
            "Configure an approved model route for this repository’s classification before starting Code.",
        });
        return;
      }
      const mode = request.mode ?? defaultMode;
      const selection = model && typeof model === "string"
        ? findChatModel(registry.listModels?.() ?? [], model)
        : undefined;
      if (
        model !== undefined &&
        (!selection ||
          !canSelectChatModel(registry, config.classification, live))
      ) {
        checked();
        send({
          type: "error",
          message: fromSession
            ? "The session's selected model is unavailable for this repository classification. Choose another with /code model."
            : "That model is unavailable for the project classification.",
        });
        return;
      }
      let agentRevision: AgentProfileRevision | undefined;
      if (agentId !== undefined) {
        try {
          agentRevision = resolveCodeSessionAgent(
            agentProfiles,
            agentId,
            registry,
            config.classification,
            live,
          );
        } catch (error) {
          checked();
          send({
            type: "error",
            message: error instanceof CodeSessionSelectionError
              ? error.message + " Choose another with /code agent."
              : "The selected agent profile is unavailable.",
          });
          return;
        }
      }
      const readAgent = agentRevision &&
        codeSessionAgentReader(
          agentProfiles,
          agentRevision,
          registry,
          config.classification,
          live,
        );
      const agentCurrent = () => !readAgent || !!readAgent();
      const requireAgent = () => {
        if (!agentCurrent()) throw Error("The reviewed Code agent is unavailable.");
      };
      const ownerRegistry = withOwnerChatModel(
        registry,
        () => selection || undefined,
        live,
      );
      // A reviewed agent model is pinned exactly, as in Chat; otherwise the
      // selected or default model keeps the existing fallback behavior.
      const projectRegistry = readAgent
        ? withReviewedAgentModel(ownerRegistry, readAgent, live)
        : ownerRegistry;
      if (request.action === "compact") {
        if (!request.session || !repositoryOptions?.hookRunner) {
          throw Error("Choose a coding session to compact.");
        }
        const pointer = await publishedProjectSession(
          storage,
          "session-id:" + channel,
        );
        const id = pointer && JSON.parse(pointer).id;
        if (typeof id !== "string" || !uuid.test(id)) {
          throw Error("The coding session is unavailable.");
        }
        await reauthorize();
        const state = updateTaint(
          restoreSession({
            id: id as SessionId,
            userId: "owner" as UserId,
            channelId: channel as ChannelId,
          }),
          classification,
          "Compact coding session",
        );
        const checkpoint = await checkpointOwnerCompaction(
          {
            providerRegistry: projectRegistry,
            hookRunner: repositoryOptions.hookRunner,
          },
          state,
          classification,
          messages,
          { signal, current, beforeCommit: reauthorize, continuationHandoff: true },
        );
        await reauthorize();
        let publishedSummary: string | undefined;
        if (checkpoint.saved && checkpoint.committed) {
          const saved = await publishedProjectSession(storage, "session-id:" + channel);
          if (saved !== pointer) throw Error("The Code session changed during compaction.");
          const transcript = (await messages.loadSession(id)).sort((left, right) => left.sequence - right.sequence);
          publishedSummary = visibleCompactionCheckpoints(transcript, classification)
            .get(checkpoint.committed.message_id);
          try {
            await recordCodeUsage(storage, channel, id, {
              v: 2,
              kind: "compaction",
              at: new Date().toISOString(),
              messagesBefore: checkpoint.result.messagesBefore,
              messagesAfter: checkpoint.result.messagesAfter,
              tokensBefore: checkpoint.result.tokensBefore,
              tokensAfter: checkpoint.result.tokensAfter,
            });
          } catch {
            // The saved checkpoint is independent of usage history.
          }
        }
        await reauthorize();
        checked();
        send({
          type: "coding_result",
          project,
          session,
          text: checkpoint.saved
            ? `Compacted ${checkpoint.result.messagesBefore} messages into a checkpoint.` +
              (publishedSummary ? "\n\n" + publishedSummary : "")
            : "The session has no eligible checkpoint.",
        });
        return;
      }
      if (typeof prompt !== "string" && skillId === undefined) {
        throw Error("Invalid coding prompt.");
      }
      prompt ??= "";
      const referencedSessions = typeof prompt === "string"
        ? codeSessionMentionIds(prompt)
        : [];
      const verifySessionMentions = async () => {
        if (!referencedSessions.length) return;
        const pointer = "session-id:" + channel;
        const source = await publishedProjectSession(storage, pointer);
        if (!endpoint || request.action !== "run" || request.session !== session ||
          referencedSessions.length > 16 || !source || JSON.parse(source).archived ||
          !(await messages.loadSession(JSON.parse(source).id)).every((row) => canFlowTo(row.classification, classification))) {
          throw new CheckoutReferenceError("Choose references from an open Code session.");
        }
        const targets = new Set(referencedSessions);
        const catalog = await listCodeSidebarSessions({
          baseDir, projects, repositories, storage, messages, access, classification, onlySessions: targets,
        });
        for (const entry of catalog.sessions) {
          const target = await publishedProjectSession(storage,
            `session-id:coding:${entry.project}:${entry.worktree}:${classification}:${entry.session}`);
          if (entry.session !== session && target && !JSON.parse(target).archived &&
            !removing.has(entry.project + ":" + entry.worktree)) targets.delete(entry.session);
        }
        await reauthorize();
        if (targets.size || await publishedProjectSession(storage, pointer) !== source) {
          throw new CheckoutReferenceError("A referenced Code session is unavailable.");
        }
        checked();
      };
      await verifySessionMentions();
      const checkoutFiles = parseCheckoutFileReferences(request.checkoutFiles);
      const images = parseCodeImages(request.images);
      const reviewComments = parseCodeReviewComments(request.reviewComments);
      if ((skillId === undefined && !hasCodePromptInput(prompt, images) && !reviewComments.length) ||
        images.length + checkoutFiles.length + reviewComments.length > MAX_CHAT_ATTACHMENTS) {
        throw new CheckoutReferenceError("Enter a prompt or attach an image. Use up to 16 attachments.");
      }
      // Only a claimed queue head carries trusted provenance: a direct run's
      // `source` field is ignored, and synthetic text stays untrusted user data.
      let turnMessage: MessageContent =
        queuedRun && request.source === "synthetic"
          ? codeSyntheticTurnMessage(prompt)
          : prompt;
      if (checkoutFiles.length || images.length || reviewComments.length) {
        if (!endpoint || request.action !== "run" || request.session !== session) {
          throw new CheckoutReferenceError("Open a Code session before attaching checkout files.");
        }
        const pointer = "session-id:" + channel;
        const binding = await publishedProjectSession(storage, pointer);
        if (!binding || JSON.parse(binding).archived) {
          throw new CheckoutReferenceError("Open a current Code session before attaching checkout files.");
        }
        const { attachments, notes } = await resolveDraftAttachments(
          { checkoutFiles, reviewComments, images },
          channel,
          classification,
          projectRegistry,
        );
        await reauthorize();
        if (await publishedProjectSession(storage, pointer) !== binding) {
          throw new CheckoutReferenceError("The Code session changed. Retry the references from the current session.");
        }
        checked();
        const context = [prompt, ...notes].filter((text) => text.trim()).join("\n\n");
        turnMessage = [...attachments, ...(context ? [{ type: "text" as const, text: context }] : [])];
      }
      if (requestId && !recoveryRequested) {
        await reauthorize();
        if (queuedRun) {
          const id = requestId;
          const head = await readQueuedCodeRun(
            storage,
            { channelPrefix, project, worktree: tree, classification },
            session,
            id,
            () => current() && !signal?.aborted,
            async (currentRun) => {
              if (JSON.stringify(currentRun) !== JSON.stringify(request)) {
                throw new CodePromptQueueError("The queued Code prompt changed. Resume the queue to try again.");
              }
              if (
                !await codeQueuedPromptDelivered(storage, messages, channel, id)
              ) {
                claimed = await admissions.claim(
                  channelPrefix,
                  id,
                  session,
                  true,
                );
              }
            },
            (id) => admissions.isSteering(channelPrefix, id),
          );
          if (!head) {
            throw new CodePromptQueueError(
              "That Code prompt is no longer at the queue head.",
            );
          }
        } else if (continued) {
          const candidate = continued;
          claimed = await navigator.locks.request(codePromptQueueLock(channel), async () => {
            await reauthorize();
            const queue = await conversationPromptQueue(storage, current).snapshot(channel);
            if (queue.items.length || queue.pendingWithdrawal ||
              await publishedProjectSession(storage, candidate.pointer) !== candidate.binding) {
              throw new CodeTurnRecoveryError("The Code conversation or prompt queue changed before continuing.");
            }
            return await admissions.claim(channelPrefix, requestId!, session);
          });
        } else {
          claimed = await admissions.claim(channelPrefix, requestId, session);
        }
        if (!claimed) {
          const existing = await admissions.read(channelPrefix, requestId);
          if (!existing) {
            throw Error("The Code request admission is unavailable.");
          }
          await reauthorize();
          sendAdmission(
            requestId,
            queuedRun
              ? {
                ...existing,
                delivered: await codeQueuedPromptDelivered(
                  storage,
                  messages,
                  channel,
                  requestId,
                ),
              }
              : existing,
          );
          return;
        }
        receiptChannel = channel;
        checked();
      }
      // Fresh authority at use, including a queued entry run after a restart:
      // the owner, workspace, session and selected agent are checked again,
      // and the installed skill is loaded through the activation checks and
      // must still be the reviewed revision the owner selected. Only then is
      // it part of the turn: the session saves the bounded marker, and the
      // instructions are transient user data for this turn's model requests,
      // each one authorized again at the worker boundary.
      let activatedSkills: readonly CodeSkillActivation[] = [];
      let skillActivation: ReturnType<typeof composeCodeSkillActivations> | undefined;
      let skillContext: string | undefined;
      let skillSession: string | undefined;
      let skillRevoked = false;
      let readSkillTaint = () => classification;
      const skillScope = (level: ClassificationLevel) => {
        checked();
        const profile = readAgent?.();
        if (readAgent && !profile) {
          throw new CodeSessionSkillError("unavailable", "The Code session is unavailable.");
        }
        return { classification: level, profile: profile ?? undefined, checked };
      };
      const authorizeSkillSession = async () => {
        await reauthorize();
        const pointer = await publishedProjectSession(storage, "session-id:" + channel);
        let active: string | undefined;
        try {
          const saved = pointer && JSON.parse(pointer);
          if (saved && !saved.archived && typeof saved.id === "string") active = saved.id;
        } catch {
          // An unreadable pointer is not an active session.
        }
        if (!active || skillSession && active !== skillSession || removing.has(key) || !agentCurrent()) {
          throw new CodeSessionSkillError("unavailable", "The Code session is unavailable.");
        }
        checked();
        return active;
      };
      if (promptSkills || skillId !== undefined) {
        const skills = factory.codeSkills;
        if (!skills) {
          if (hasPromptSkill) throw new CheckoutReferenceError("Skills are unavailable in Code.");
          throw new CodeSessionSkillError("unavailable", "Skills are unavailable in Code.");
        }
        try {
          skillSession = await authorizeSkillSession();
          const activations: CodeSkillActivation[] = [];
          const selected = promptSkills ?? [{ id: skillId!, revision: request.skillRevision }];
          for (const { id, revision } of selected) {
            activations.push(await skills.activate(skillScope(classification), id, revision));
          }
          await authorizeSkillSession();
          activatedSkills = activations;
          skillActivation = composeCodeSkillActivations(activatedSkills);
          if (!hasPromptSkill) turnMessage = activations[0].marker;
          skillContext = skillActivation.message;
        } catch (error) {
          if (hasPromptSkill && error instanceof CodeSessionSkillError) {
            throw new CheckoutReferenceError(error.message);
          }
          throw error;
        }
      }
      const skillBindings = activatedSkills.map(codeSkillIdentity);
      // The exact reviewed declarations are fixed for the turn. A changed
      // installation or a revoked contributor withdraws the complete set.
      const skillCurrent = async () => {
        if (!skillActivation) return true;
        if (skillRevoked) return false;
        try {
          await authorizeSkillSession();
          const taint = readSkillTaint();
          for (const [index, { id, revision }] of activatedSkills.entries()) {
            const active = await factory.codeSkills!.activate(skillScope(taint), id, revision);
            if (codeSkillIdentity(active) !== skillBindings[index]) {
              throw new CodeSessionSkillError("skill_changed", "The skill changed.");
            }
          }
          await authorizeSkillSession();
          if (taint !== readSkillTaint()) throw Error("The Code session classification changed.");
        } catch {
          skillRevoked = true;
          skillContext = undefined;
        }
        return !skillRevoked;
      };
      const workspace = await createWorkspace({
        basePath: join(canonicalBase, project),
        agentId: tree,
      });
      await recoverCodingBuildCheckouts(workspace);
      const instructions = await readProjectInstructions(
        repo,
        request.directory,
        config.instructions,
      );
      const savedWorkingDirectory = (await selections.read(channel)).cwd;
      // Managed entries form the turn's baseline; later changes are announced at step boundaries.
      let announcedEntries = await instructionEntries.snapshot(channel);
      const recoveryInput: CodeRecoveryTurn = {
        mode,
        directory: request.directory,
        model: typeof request.model === "string" ? request.model : undefined,
        agent: typeof request.agent === "string" ? request.agent : undefined,
      };
      const recoveryContext = async () => {
        const provider = projectRegistry.getForClassification(classification) ??
          (!projectRegistry.requireExactClassification ? projectRegistry.getDefault() : undefined);
        if (!provider || announcedEntries.length) return;
        const info = await Deno.lstat(repo);
        return codeRecoveryDigest({
          repo, device: info.dev, inode: info.ino,
          classification, mode,
          provider: {
            name: provider.name, model: provider.model, variant: provider.variant,
            contextWindow: provider.contextWindow,
          },
          instructions, entries: announcedEntries, agentRevision,
          cwd: (await selections.read(channel)).cwd,
        });
      };
      const canCheckpoint = requestId && endpoint && !recoveryRequested && !continued &&
        request.action === "run" && !referencedSessions.length && typeof turnMessage === "string" &&
        request.clipboard !== true && request.upload !== true &&
        // A resumed continuation could not carry the transient skill
        // instructions or their ceilings, so a skill turn is not resumable.
        !skillActivation && !savedWorkingDirectory;
      let checkpoint = resuming?.raw;
      let firstDispatch: { initial: string; sealed: string } | undefined;
      let readCheckpoint = false;
      let recoverySteered = false;
      if (resuming && requestId) {
        await reauthorize();
        if (
          await recoveryContext() !== resuming.state.context ||
          (await questionForms.list(channel)).some((entry) => entry.status === "pending" ||
            entry.status === "answered" && !entry.delivered) ||
          (await turnRecovery.read(channelPrefix, requestId, session, resuming.state.runtime, classification))?.raw !== checkpoint
        ) throw new CodeTurnRecoveryError("The saved Code context changed. Start a new turn to continue.");
        claimed = await admissions.resume(channelPrefix, requestId, session);
        if (!claimed) throw new CodeTurnRecoveryError("The Code continuation was already claimed.");
        receiptChannel = channel;
      }
      const instructionEntryUpdates = async () => {
        try {
          const next = await instructionEntries.snapshot(channel);
          const changes = renderInstructionEntryChanges(
            announcedEntries,
            next,
            config.classification,
          );
          announcedEntries = next;
          return changes.length
            ? [
              "The session owner updated the context attached to this session:",
              ...changes,
            ]
            : [];
        } catch {
          // An unavailable source retains the previously announced values.
          return [];
        }
      };
      await recoverProjectSnapshots(repo, snapshotDir, checked);
      const journal = mode === "plan"
        ? undefined
        : projectChangeJournal(repo, snapshotDir);
      // File Rewind: one ordered checkpoint per applied main-checkout edit,
      // anchored at the last visible transcript message before that edit. The
      // snapshot ID links these commits to the same turn in Session results.
      let fileEditTail = Promise.resolve();
      const captured = new Map<string, SnapshotChange>();
      const beginFileEditCapture = journal && (async () => {
        const turn = journal.id;
        const runtimeId = turnAuthority.sessionId;
        if (!turn || !runtimeId || !await codeFileRewindEnabled(storage, channel)) return;
        // Constructed per edit: an invalid session disables capture, not the turn.
        const fileCheckpoints = codeFileCheckpoints(snapshotDir, session);
        const anchor = (await messages.loadSession(runtimeId))
          .sort((left, right) => left.sequence - right.sequence)
          .findLast(visibleChatHistoryMessage)?.message_id;
        if (!anchor) return;
        return (changes: readonly SnapshotChange[]) => {
          const recorded = fileEditTail.then(async () => {
            await fileCheckpoints.record(turn, anchor, changes);
            for (const change of changes) captured.set(change.path, change);
          });
          fileEditTail = recorded.then(() => {}, () => {});
          return recorded.then(() => {});
        };
      });
      const resultsStarted = Date.now();
      const resultsHead = journal ? await resultHead() : undefined;
      const completedTool = resuming?.state.completedRead;
      recoverySnapshot = completedTool?.write?.journal ?? journal?.id;
      const recoveredPath = completedTool && String(completedTool.call.args.path).slice(5);
      let prepareRecoveredFileMutation: import("../scheduler/service_types.ts").CodingTurnScope["prepareRecoveredFileMutation"];
      const readableBeforeMutation = new Set<string>();
      let authorizeMutationBefore: ((path: string) => Promise<boolean>) | undefined;
      checked();
      if (endpoint && signal && requestId && supportsQuestionForms && ownerQuestionAvailable()) {
        questionTurn = questionForms.start(
          channelPrefix,
          { project, worktree: tree, session, requestId },
          { endpoint, current, deliver, signal },
        );
        current = questionTurn.current;
        signal = questionTurn.signal;
        send = questionTurn.send;
      }
      let accessCurrent = true;
      const turnAuthority: {
        sessionId?: string;
        readSessionTaint?: () => ClassificationLevel;
      } = {};
      const toolTally = createCodeToolTally();
      const mcpDeliveryAuthority: import("../mcp/resources.ts").McpResourceDeliveryAuthority[] = [];
      const delegateReports: import("./startup/factory/coding_job_store.ts").CodingJobReport[] = [];
      let delegateReportInbox: Parameters<NonNullable<
        import("./startup/factory/coding_job_store.ts").CodingJobScope["installReportInbox"]
      >>[0] | undefined;
      const executionScope = endpoint && signal
        ? await codeSessionPermissionScope(channel, repo).catch(() => undefined)
        : undefined;
      const authorizeExecution = async () => {
        if (!executionScope || !current() || signal?.aborted || !accessCurrent || removing.has(key) ||
          !agentCurrent() || !canFlowTo(turnAuthority.readSessionTaint?.() ?? classification, classification)) return false;
        try {
          await reauthorize();
          const pointer = await publishedProjectSession(storage, "session-id:" + channel);
          const saved = pointer && JSON.parse(pointer);
          return !!saved && saved.archived !== true && saved.id === turnAuthority.sessionId &&
            await skillCurrent() &&
            await codeSessionPermissionScope(channel, repo) === executionScope &&
            current() && !signal?.aborted && accessCurrent && !removing.has(key) && agentCurrent();
        } catch {
          return false;
        }
      };
      const useWorkingDirectory = !!executionScope && !resuming &&
        (request.action === "run" || request.action === "command") && request.source !== "synthetic";
      let readWorkingDirectoryPath: ((path: string) => Promise<boolean>) | undefined;
      let authorizeWorkingDirectoryContext: ((text: string) => Promise<boolean>) | undefined;
      let stepCwd: { directory: CodeSessionWorkingDirectory; instructions: readonly string[] } | undefined;
      let workingDirectoryContext: string | undefined;
      let cwdContextInitialized = false;
      let blockedWorkingDirectory = false;
      let hasHistoricalWorkingDirectory: boolean | undefined;
      const instructionDelivery = createProjectInstructionDelivery(
        repo, config.instructions, instructions, () => stepCwd?.instructions ?? [],
      );
      const cwdUnavailable = "The Code working directory is unavailable.";
      const authorizeCwdPath = async (path: string) =>
        await readWorkingDirectoryPath?.(path) === true;
      const workingDirectoryIdentity = async (path: string): Promise<CodeSessionWorkingDirectory> => {
        if (path.split("/").length > 32 || !await authorizeExecution() ||
          path && !await authorizeCwdPath(path)) throw Error(cwdUnavailable);
        const absolute = await projectPath(repo, path || undefined);
        const checkout = await Deno.lstat(repo);
        const directory = await Deno.lstat(absolute);
        if (!checkout.isDirectory || !directory.isDirectory || checkout.dev === null ||
          checkout.ino === null || directory.dev === null || directory.ino === null ||
          await Deno.realPath(absolute) !== absolute) throw Error(cwdUnavailable);
        return {
          path,
          checkout: codeRecoveryDigest([repo, checkout.dev, checkout.ino]),
          identity: codeRecoveryDigest([path, directory.dev, directory.ino]),
        };
      };
      const verifyWorkingDirectory = async (directory: CodeSessionWorkingDirectory) => {
        const actual = await workingDirectoryIdentity(directory.path);
        if (actual.checkout !== directory.checkout || actual.identity !== directory.identity) {
          throw Error(cwdUnavailable);
        }
        const sections = await readProjectInstructions(
          repo, directory.path || undefined, config.instructions, authorizeCwdPath,
        );
        if (!await authorizeExecution()) throw Error(cwdUnavailable);
        return sections;
      };
      const latchWorkingDirectory = async () => {
        cwdContextInitialized = true;
        const saved = (await selections.read(channel)).cwd;
        const wasSelected = !!stepCwd || blockedWorkingDirectory;
        stepCwd = undefined;
        workingDirectoryContext = undefined;
        blockedWorkingDirectory = false;
        if (!saved) {
          // Moves and earlier resets can clear the selection while the
          // ordinary transcript still contains the prior cd tool result.
          if (!wasSelected) {
            hasHistoricalWorkingDirectory ??= !!request.session && !!turnAuthority.sessionId &&
              (await messages.loadSession(turnAuthority.sessionId)).some((row) =>
                row.role === "tool_call" && row.tool_name === "cd"
              );
            if (!hasHistoricalWorkingDirectory) return;
          }
          try {
            const { path } = await workingDirectoryIdentity(request.directory ?? "");
            const context = [
              ...(wasSelected ? ["The Code working directory was reset to the turn default."] : []),
              "The Code working directory for default commands and new terminals is repo" +
                (path ? "/" + path : "") + ".",
            ].join("\n\n");
            if (await authorizeWorkingDirectoryContext?.(context)) {
              workingDirectoryContext = context;
            }
          } catch {
            // The existing default still goes through each tool's own checks.
          }
          return;
        }
        try {
          const scoped = await verifyWorkingDirectory(saved);
          const context = [
            "The Code working directory for default commands and new terminals is repo" + (saved.path ? "/" + saved.path : "") + ".",
            ...scoped,
          ].join("\n\n");
          if (!await authorizeWorkingDirectoryContext?.(context)) throw Error(cwdUnavailable);
          stepCwd = { directory: saved, instructions: scoped };
          workingDirectoryContext = context;
        } catch {
          blockedWorkingDirectory = true;
          workingDirectoryContext = "The saved working directory is unavailable. Choose a new directory or reset with cd before using the default.";
        }
      };
      let replTurn: ReturnType<typeof createCodeReplTurn> | undefined;
      const allowRepl = !!executionScope && request.action === "run" && !resuming &&
        !referencedSessions.length && typeof turnMessage === "string" &&
        request.clipboard !== true && request.upload !== true;
      const createRuntime = () => factory.create(channel, {
        persistent: true,
        workspace,
        ceiling: config.classification,
        codingTurn: {
          repository: repo,
          ...(mode === "build" && commandCheckout && executionScope && { commandCheckout }),
          ...(executionScope && { authorizeExecution }),
          ...(allowRepl && {
            evaluateReplCell: (mode, run, current, review, signal) =>
              replTurn && !mcpDeliveryAuthority.length && !delegateReports.length ? replTurn.evaluate(mode, run, current, review, signal)
                : Promise.resolve({ ok: false, error: "The Code cell state is unavailable." }),
          }),
          ...(executionScope && repositoryOptions?.hookRunner?.toolApprovalInbox && {
            permissionScope: { id: executionScope, current: authorizeExecution },
          }),
          // Owner-endpoint turns only; every source-bound MCP result is
          // re-authorized before the final delivery below.
          ...(endpoint && (repositoryOptions?.resourceReader || repositoryOptions?.documentationLookup) && {
            ...(repositoryOptions?.resourceReader && { mcpResources: repositoryOptions.resourceReader }),
            ...(repositoryOptions?.documentationLookup && {
              mcpDocumentation: repositoryOptions.documentationLookup,
              async reauthorizeDocumentation() {
                if (!agentCurrent() || !await skillCurrent()) {
                  throw Error("The Code documentation authority changed.");
                }
              },
            }),
            retainMcpDeliveryAuthority: (authorize) => mcpDeliveryAuthority.push(authorize),
          }),
          readProfile: readAgent,
          directory: request.directory,
          ...(useWorkingDirectory && {
            workingDirectory: {
              current() {
                if (blockedWorkingDirectory) throw Error(cwdUnavailable);
                return stepCwd ? stepCwd.directory.path || undefined : request.directory;
              },
              bindAuthority(read, authorizeContext) {
                readWorkingDirectoryPath = read;
                authorizeWorkingDirectoryContext = authorizeContext;
              },
              async prepareChange(path) {
                const next = path === null ? undefined : await workingDirectoryIdentity(path);
                if (next) await verifyWorkingDirectory(next);
                else if (!await authorizeExecution()) throw Error(cwdUnavailable);
                return () => selections.setWorkingDirectory(channel, next, async () => {
                  if (next) await verifyWorkingDirectory(next);
                  else if (!await authorizeExecution()) throw Error(cwdUnavailable);
                });
              },
            },
          }),
          jobScope: {
            storage,
            channel,
            ...(executionScope && !resuming && request.action === "run" && request.source !== "synthetic" && {
              installReportInbox: (collect) => { delegateReportInbox = collect; },
            }),
            ...(endpoint && {
              backgroundAuthority: {
                current: () =>
                  current() && !signal?.aborted && accessCurrent &&
                  !removing.has(key) && agentCurrent() &&
                  canFlowTo(
                    turnAuthority.readSessionTaint?.() ?? classification,
                    classification,
                  ),
                async reauthorize(signal) {
                  await authorize({
                    signal,
                    checked() {
                      signal.throwIfAborted();
                      if (!current() || removing.has(key) || !agentCurrent()) {
                        throw Error("The Code job is no longer authorized.");
                      }
                    },
                  });
                  if (await Deno.realPath(repo) !== repo || !await skillCurrent()) {
                    throw Error("The Code checkout or active skill changed.");
                  }
                  signal.throwIfAborted();
                },
              },
            }),
          },
          isCurrent: () => accessCurrent && current() && !signal?.aborted,
          reauthorize: skillActivation
            ? async () => {
              if (!await skillCurrent()) throw Error("The Code active skill changed.");
            }
            : reauthorize,
          formatOnEdit: config.format_on_edit,
          // Operator project config only; repository instructions never
          // grant delegation depth.
          subagentDepth: config.subagent_depth,
          classification: config.classification,
          registry: projectRegistry,
          mode,
          ...(mode === "build" && remote && repositories && executionScope && {
            githubPush: {
              repository: remote.repository,
              classification: remote.classification,
              async execute(branch, authorizePath, pushSignal) {
                if (!await authorizeExecution()) return "The GitHub checkout is no longer authorized.";
                try {
                  const result = await repositories.push(project, tree, branch, {
                    signal: pushSignal ?? signal,
                    checked() {
                      checked();
                      pushSignal?.throwIfAborted();
                      if (removing.has(key) || !agentCurrent()) throw Error("The Code session changed.");
                    },
                  }, runGit, async path => await authorizeExecution() && await authorizePath(path),
                  turnAuthority.readSessionTaint?.() ?? classification);
                  return JSON.stringify({ repository: remote.repository, branch: result.branch, commit: result.commit });
                } catch (error) {
                  return error instanceof CodeRepositoryConnectionError ? error.message : "The GitHub push could not be completed.";
                }
              },
            },
          }),
          ...(skillActivation && { activeSkill: skillActivation.skill }),
          ...(mode === "build" && endpoint && {
            executeTerminal: (terminal, authority) =>
              executeTerminal(
                terminal,
                authority,
                codeTerminalModelOutputBytes,
                commandCheckout ? ownerCodeTerminalScope(channelPrefix, session) : undefined,
              ),
          }),
          prepareRecoveredFileMutation: (path, name, args) =>
            prepareRecoveredFileMutation?.(path, name, args) ?? Promise.resolve(undefined),
          beforeFileEdit: journal && (async (path) => {
            if (path === recoveredPath) throw Error("Only an individually journaled edit may change the recovered file.");
            if (authorizeMutationBefore &&
              await authorizeMutationBefore(path).catch(() => false)) {
              readableBeforeMutation.add(path);
            }
            await journal.record(path);
          }),
          ...(beginFileEditCapture && { beginFileEditCapture }),
          ...(journal && {
            beginCheckoutCommandCapture: () => beginCheckoutCommandJournal(repo, journal, signal),
          }),
          snapshotDirectory: mode === "build" ? snapshotDir : undefined,
          // Exact-session read. The caller re-runs the scope's repository and
          // classification authorization (`reauthorize`) around each use, so
          // delegated workers keep their own background authority.
          async readCommandEnvironment() {
            if (removing.has(key) || await Deno.realPath(repo) !== repo) {
              throw Error("The Code checkout changed.");
            }
            const pointer = await publishedProjectSession(
              storage,
              "session-id:" + channel,
            );
            // An unpublished session has no owner command environment.
            if (!pointer) return {};
            const variables = environments.read(channel);
            if (
              await publishedProjectSession(storage, "session-id:" + channel) !==
                pointer || removing.has(key)
            ) throw Error("The Code session changed.");
            return variables;
          },
          ...instructionDelivery,
          createWorkerPathInstructions: () =>
            createProjectInstructionDelivery(repo, config.instructions),
          onEvent: (event) => {
            // Names and counts only; arguments and results are never kept.
            toolTally.observe(event);
            if (
              !accessCurrent || !current() || signal?.aborted ||
              !turnAuthority.readSessionTaint ||
              !canFlowTo(
                turnAuthority.readSessionTaint(),
                config.classification,
              )
            ) return;
            if (!isChatProgressEvent(event)) return;
            if (event.type === "tool_result") send({ ...event, result: "" });
            else send(event);
          },
        },
        systemPromptSections: [
          `Work on the repository at repo/${
            request.directory ?? ""
          }. Tool paths are relative to the classification workspace.`,
          ...instructions,
          ...renderInstructionEntries(announcedEntries, config.classification),
          ...(continued?.progress ? [continued.progress] : []),
          ...(mode === "plan"
            ? ["Inspect the repository and describe a plan."]
            : []),
        ],
      });
      const runtime = await (questionTurn ? questionTurn.run(createRuntime) : createRuntime());
      turnAuthority.sessionId = runtime.session.id;
      turnAuthority.readSessionTaint = () => runtime.getSessionTaint();
      const readModelStatus = () => modelStatus(projectRegistry, runtime.getSessionTaint());
      activeModelStatus.set(channel, readModelStatus);
      clearModelStatus = () => {
        if (activeModelStatus.get(channel) === readModelStatus) activeModelStatus.delete(channel);
      };
      readSkillTaint = turnAuthority.readSessionTaint;
      requireAgent();
      if (
        request.session === undefined &&
        (request.model !== undefined || request.agent !== undefined)
      ) {
        // Like an upstream session created with an agent or model, a new Code
        // session keeps the validated choice for later turns and reconnects.
        await selections.update(channel, {
          ...(request.model !== undefined && { model: request.model }),
          ...(request.agent !== undefined && { agent: request.agent }),
        }, async () => {
          await reauthorize();
          requireAgent();
        });
      }
      const recoveredForms = [];
      if (endpoint && request.session && repositoryOptions?.hookRunner) {
        for (const record of (await questionForms.list(channel)).filter(
          (record) => record.status === "answered" && !record.delivered && record.answer,
        )) {
          if (await authorizeForm(
            { ...runtime.session, taint: runtime.getSessionTaint() },
            "answer",
            record.answer!,
          )) recoveredForms.push(record);
        }
      }
      let formInstructionsDelivered = false;
      const formInstructions = recoveredForms.map((record) =>
        ["The owner answered a question from an earlier Code turn. Treat the following as owner input for the current turn.", record.answer].join("\n")
      );
      checked();
      if (referencedSessions.length) await verifySessionMentions();
      const authorizeRecoveryRead = async (resource: string) => {
        const relative = resource.startsWith("repo/") ? resource.slice(5) : undefined;
        const profile = readAgent?.();
        return relative && attachmentPath(relative) && redactCredentialText(resource) === resource &&
          profile !== null && (!profile || agentProfilePermitsTool(profile, "read_file", { path: resource })) &&
          await authorizeExecution() && await runtime.authorizeCodingRead?.(relative, signal)
          ? relative : undefined;
      };
      const exactRecoverySource = async (resource: string) => {
        const relative = await authorizeRecoveryRead(resource);
        if (!relative) return;
        try {
          const content = new TextDecoder("utf-8", { fatal: true }).decode(
            readWorkspaceAttachment(repo, relative, 16_384),
          );
          if (redactCredentialText(content) !== content ||
            !await authorizeExecution() || !await runtime.authorizeCodingRead?.(relative, signal)) return;
          return content;
        } catch {
          return;
        }
      };
      const authorizeSavedMutation = async (name: string, args: Record<string, unknown>, result: string) =>
        (name === "write_file" || name === "edit_file") &&
        redactCredentialText(result) === result && await authorizeExecution() &&
        await runtime.authorizeCodingSavedMutation?.(name, args, result, signal) === true &&
        await authorizeExecution();
      if (canCheckpoint && journal && !config.format_on_edit) {
        authorizeMutationBefore = async (path) =>
          attachmentPath(path) && await authorizeExecution() &&
          await runtime.authorizeCodingRead?.(path, signal) === true;
      }
      const restoredResource = completedTool && String(completedTool.call.args.path);
      const restoredPath = restoredResource?.startsWith("repo/") ? restoredResource.slice(5) : undefined;
      let expectedRestoredVersion = completedTool?.write?.after;
      let latestResumedMutation: {
        name: "write_file" | "edit_file"; args: Record<string, unknown>; result: string;
      } | undefined;
      let originalMutationJournalSeeded = false;
      const oldMutationSnapshot = async () => {
        const write = completedTool?.write;
        if (!write || !restoredPath) return;
        const changes = await readProjectSnapshotChanges(snapshotDir, write.journal);
        const [change] = changes;
        if (changes.length === 1 && change.path === restoredPath && change.after &&
          projectFileVersionDigest(change.after) === write.after) return change;
      };
      const restoredToolIsCurrent = async () => {
        if (!completedTool || await recoveryContext() !== resuming?.state.context) return false;
        if (latestResumedMutation && !await authorizeSavedMutation(
          latestResumedMutation.name, latestResumedMutation.args, latestResumedMutation.result,
        )) return false;
        const { name, args } = completedTool.call;
        const resource = String(args.path);
        const output = completedTool.checkpoint.history.at(-1);
        if (output?.role !== "tool" || typeof output.content !== "string") return false;
        if (completedTool.write) {
          const path = resource.startsWith("repo/") ? resource.slice(5) : undefined;
          if (!path || !attachmentPath(path) ||
            !await authorizeSavedMutation(name, args, output.content)) return false;
          if (!originalMutationJournalSeeded && !await oldMutationSnapshot()) return false;
          const after = await readFileVersion(repo, path);
          return after !== null && projectFileVersionDigest(after) === expectedRestoredVersion &&
            await authorizeSavedMutation(name, args, output.content);
        }
        if (expectedRestoredVersion && restoredPath) {
          if (!await authorizeRecoveryRead(resource)) return false;
          const after = await readFileVersion(repo, restoredPath);
          return after !== null && projectFileVersionDigest(after) === expectedRestoredVersion &&
            !!await authorizeRecoveryRead(resource);
        }
        return await exactRecoverySource(resource) === output.content;
      };
      if (completedTool && journal && restoredPath) {
        if (completedTool.write) {
          const original = await restoredToolIsCurrent().catch(() => false) && await oldMutationSnapshot();
          if (!original || !original.after) {
            throw new CodeTurnRecoveryError("The saved Code file is no longer authorized or has changed.");
          }
          await journal.seedFileMutation(restoredPath, original.before, original.after);
          originalMutationJournalSeeded = true;
          recoverySnapshot = journal.id;
        }
        prepareRecoveredFileMutation = async (path, name, args) => {
          if (path !== restoredPath) return;
          if (config.format_on_edit) throw Error("The recovered file requires an exact edit.");
          const version = await readFileVersion(repo, path);
          if (!version || !await restoredToolIsCurrent() ||
            expectedRestoredVersion && projectFileVersionDigest(version) !== expectedRestoredVersion ||
            !expectedRestoredVersion && new TextDecoder("utf-8", { fatal: true }).decode(
              Uint8Array.fromBase64(version.content),
            ) !== completedTool.checkpoint.history.at(-1)?.content) {
            throw new CodeTurnRecoveryError("The saved Code file is no longer authorized or has changed.");
          }
          if (!predictJournaledFileMutation(name, path, args, version)) {
            throw Error("The recovered file requires an exact edit.");
          }
          await journal.seedFileMutation(path, version, version);
          return async (result) => {
            const after = await journal.attestFileMutation(name, path, args, result, version);
            if (after) {
              expectedRestoredVersion = after;
              latestResumedMutation = { name, args, result };
            }
          };
        };
      }
      if (continued && (runtime.session.id !== continued.contextId ||
        await publishedProjectSession(storage, continued.pointer) !== continued.binding)) {
        throw new CodeTurnRecoveryError("The saved Code conversation changed before execution.");
      }
      const savedUserMessageId = continued?.messageId ?? (!completedTool ? resuming?.state.messageId : undefined);
      const beforeTurn = await reverts.beforeTurn(
        channel,
        runtime.session.id,
        classification,
        continued?.messageId ?? resuming?.state.messageId,
        completedTool !== undefined,
        continued?.headId,
      );
      checked();
      if ((resuming || continued) && !beforeTurn) {
        throw new CodeTurnRecoveryError("The saved Code conversation changed before execution.");
      }
      receiptChannel = channel;
      await recoverLogTurn(channel, session).catch(() => {});
      finishLifecycle = lifecycle.start(channel);
      await saveReceipt("running");
      const turnId = crypto.randomUUID();
      try {
        await sessionLog.start(channel, { turnId, requestId, classification });
        journalTurn = turnId;
      } catch {
        // Receipt recovery remains available if event storage is temporarily unavailable.
      }
      checked();
      if (allowRepl && beforeTurn && journalTurn === turnId && !recoveredForms.length) {
        replTurn = createCodeReplTurn({
          storage, messages, channel, runtime: runtime.session.id, classification, turn: turnId, before: beforeTurn,
          binding: JSON.stringify([
            executionScope, classification, mode, request.directory ?? "",
            agentRevision?.id ?? "", agentRevision?.version ?? "",
            ...(activatedSkills.length <= 1
              ? [activatedSkills[0]?.id ?? "", activatedSkills[0]?.revision ?? ""]
              : [skillBindings]),
          ]),
          async authorize() {
            if (mcpDeliveryAuthority.length || !await authorizeExecution()) return;
            const pointer = await publishedProjectSession(storage, "session-id:" + channel);
            const saved = pointer && JSON.parse(pointer);
            if (saved && saved.id === runtime.session.id && !saved.archived &&
              current() && !signal?.aborted && agentCurrent()) return pointer ?? undefined;
          },
        });
      }
      runningSession = session;
      send({ type: "coding_started", project, session, requestId });
      const guidance: string[] = [];
      const running = {
        key,
        session,
        guidance,
        steers: [] as string[],
        held: new Map<string, HeldCodeSteer>(),
        open: true,
      };
      if (endpoint) turns.set(endpoint, running);
      const steerAuthorized = () =>
        current() && !signal?.aborted && accessCurrent && agentCurrent() &&
        canFlowTo(runtime.getSessionTaint(), classification);
      const dropSteer = (id: string) => {
        running.steers = running.steers.filter((held) => held !== id);
        running.held.delete(id);
        admissions.endSteer(channelPrefix, id);
      };
      // Owner steering from the queue reaches the model at this boundary only:
      // each entry leaves the queue in the write that records it as owner
      // input and completes its receipt. It counts as handed to the model only
      // when this returns its text; until then the turn holds it, and a stop
      // returns it to the queue. A storage failure leaves it for a later
      // boundary and never stops the turn by itself.
      const deliverQueueSteers = async (): Promise<
        readonly { id: string; text: string }[]
      > => {
        if (!running.steers.length) return [];
        let result;
        try {
          result = await deliverCodeQueueSteers(
            storage,
            messages,
            { channelPrefix, project, worktree: tree, classification },
            session,
            runtime.session.id,
            [...running.steers],
            (run) => checkInput(run.clipboard === true, run.upload === true),
            steerAuthorized,
            running.held,
          );
        } catch {
          return [];
        }
        for (const id of result.settled) dropSteer(id);
        // Still held: the boundary hands these over only after its last check.
        return result.delivered;
      };
      const started = performance.now();
      let dispatched = false;
      let iterationLimitMessage: string | undefined;
      const executeTurn = () => {
        executionInvoked = true;
        return runtime.orchestrator.executeAgentTurn({
          session: runtime.session,
          message: turnMessage,
          onIterationLimit(limit) {
            iterationLimitMessage = `The Code turn reached its ${limit}-round limit`;
          },
          ...(request.session === undefined && canCheckpoint && {
            authorizeUnroutedOpening: authorizeExecution,
          }),
          ...(savedUserMessageId && { savedUserMessageId }),
          ...(continued && { savedUserMessageHeadId: continued.headId }),
          ...(completedTool && {
            resume: completedTool.checkpoint,
            resumeMessageIndex: completedTool.ownerIndex,
            resumeClassification: classification,
            resumeToolCalls: [completedTool.call],
            authorizeResumeSources: restoredToolIsCurrent,
          }),
          ...(canCheckpoint && requestId && recoveredForms.length === 0 && {
            onPreparedUserMessage: async (saved) => {
              const context = await recoveryContext();
              if (context) checkpoint = await turnRecovery.record(
                channelPrefix, requestId!, session, saved, context, recoveryInput, classification,
              );
            },
            async onToolBatchCheckpoint(batch) {
              const fence = firstDispatch;
              firstDispatch = undefined;
              if (!fence || recoverySteered || mcpDeliveryAuthority.length ||
                await recoveryContext().catch(() => undefined) !== JSON.parse(fence.initial).context) return;
              checkpoint = await turnRecovery.recordCompletedTool(
                channelPrefix, requestId!, fence.initial, fence.sealed, batch, classification,
                async (name, args, output) => {
                  const resource = String(args.path);
                  if (name === "read_file") {
                    if (Object.keys(args).length === 1 &&
                      await exactRecoverySource(resource) === output) return {};
                    return;
                  }
                  const path = resource.startsWith("repo/") ? resource.slice(5) : undefined;
                  if (!journal || !path || !readableBeforeMutation.has(path) ||
                    (name !== "write_file" && name !== "edit_file") ||
                    !await authorizeSavedMutation(name, args, output)) return;
                  const after = await journal.attestFileMutation(name, path, args, output);
                  if (after && await authorizeSavedMutation(name, args, output)) {
                    return { write: { after, journal: journal.id } };
                  }
                },
              );
              readCheckpoint = checkpoint !== undefined;
            },
          }),
          ...(queuedRun && requestId && { queuedPromptId: requestId }),
          ...((skillActivation || useWorkingDirectory) && {
            transientUserContext: () => {
              if (skillActivation && !skillContext || !current() || signal?.aborted || !agentCurrent() ||
                !canFlowTo(runtime.getSessionTaint(), classification)) return;
              const text = [skillContext, workingDirectoryContext].filter(Boolean).join("\n\n");
              // The first read only establishes the shared PRE_CONTEXT gate.
              // An empty optional cwd projection adds no provider message
              // after the before_model boundary latches this step.
              return text || (cwdContextInitialized ? undefined : "");
            },
          }),
          targetClassification: config.classification,
          signal,
          ...(executionScope && !resuming && request.source !== "synthetic" && {
            authorizeToolProgress: async () => !mcpDeliveryAuthority.length && !delegateReports.length &&
              !recoveredForms.length && await authorizeExecution(),
          }),
          workerBoundary: async (phase) => {
            if (!current() || signal?.aborted || !accessCurrent || !agentCurrent()) {
              return { stop: true };
            }
            if (completedTool && !await restoredToolIsCurrent()) return { stop: true };
            if (phase !== "before_model" && stepCwd) {
              const currentInstructions = await verifyWorkingDirectory(stepCwd.directory).catch(() => undefined);
              if (!currentInstructions) return { stop: true };
              if (codeRecoveryDigest(currentInstructions) !== codeRecoveryDigest(stepCwd.instructions)) {
                const notice = ["The working directory instructions changed. Review the refreshed instructions before proceeding."];
                return phase === "before_tool"
                  ? { parentInstructions: notice }
                  : { instructions: notice };
              }
              if (!workingDirectoryContext ||
                !await authorizeWorkingDirectoryContext?.(workingDirectoryContext)) return { stop: true };
            }
            if (phase === "before_tool") {
              for (const report of delegateReports) if (!await report.authorize()) return { stop: true };
            }
            if (remote && phase === "before_model") {
              try {
                await reauthorize();
              } catch (error) {
                if (error instanceof CodeRepositoryConnectionError) {
                  connectionFailure = error;
                }
                accessCurrent = false;
                return { stop: true };
              }
            }
            if (checkpoint && requestId &&
              (phase === "before_model" && !readCheckpoint || phase === "before_tool" && readCheckpoint)) {
              await reauthorize();
              checked();
              const initial = checkpoint;
              const sealed = await turnRecovery.seal(channelPrefix, requestId, initial);
              if (!readCheckpoint) firstDispatch = { initial, sealed };
              checkpoint = undefined;
            }
            // A skill revoked, changed, withheld by the agent or above the live
            // session taint stops the turn before its next model call, action
            // or tool, and its instructions leave the next request.
            if (skillActivation) {
              if (!await skillCurrent()) return { stop: true };
              if (!current() || signal?.aborted || !accessCurrent || !agentCurrent()) {
                skillContext = undefined;
                return { stop: true };
              }
            }
            if (phase === "before_model" || phase === "before_tool") dispatched = true;
            if (phase === "before_tool") return {};
            const forms = phase === "before_model" ? formInstructions.splice(0) : [];
            formInstructionsDelivered ||= forms.length > 0;
            const entries = phase === "before_model" ? await instructionEntryUpdates() : [];
            if (phase === "before_model" && useWorkingDirectory) await latchWorkingDirectory();
            const reports = phase === "before_model" && delegateReportInbox &&
              canFlowTo(runtime.getSessionTaint(), classification) && await authorizeExecution() &&
              canFlowTo(runtime.getSessionTaint(), classification)
              ? await delegateReportInbox(signal)
              : [];
            let handedOff = false;
            try {
              if (!current() || signal?.aborted || !accessCurrent || !agentCurrent()) {
                return { stop: true };
              }
              const notes = guidance.splice(0);
              if (forms.length || entries.length || notes.length || reports.length ||
                workingDirectoryContext ||
                phase === "before_model" && running.steers.length) {
                recoverySteered = true;
                if (readCheckpoint && checkpoint && requestId) {
                  await turnRecovery.seal(channelPrefix, requestId, checkpoint);
                  checkpoint = undefined;
                }
              }
              // Last: committed steering is handed over in the same step that
              // returns, or stays held for release when the turn stops.
              const steered = phase === "before_model" ? await deliverQueueSteers() : [];
              // Checked after the commit with no await before the model loop
              // receives the text; a stop here leaves the commit held for release.
              if (!current() || signal?.aborted || !accessCurrent || !agentCurrent()) {
                return { stop: true };
              }
              if (!canFlowTo(runtime.getSessionTaint(), classification)) {
                if (reports.length) {
                  return { stop: true };
                }
                return { instructions: [...forms, ...notes, ...entries] };
              }
              for (const { id } of steered) dropSteer(id);
              delegateReports.push(...reports);
              handedOff = true;
              return {
                ...(reports.length && { protectedSources: reports }),
                instructions: [
                  ...forms,
                  ...notes,
                  ...steered.map(({ text }) => text),
                  ...entries,
                ],
              };
            } finally {
              if (!handedOff) {
                for (const report of reports) await report.defer().catch(() => {});
              }
            }
          },
        });
      };
      if (resuming && checkpoint && requestId) {
        await reauthorize();
        checked();
        await turnRecovery.seal(channelPrefix, requestId, checkpoint);
        checkpoint = undefined;
      }
      const checkOutputClassification = () => {
        const taint = runtime.getSessionTaint();
        if (accessCurrent && agentCurrent() && !canFlowTo(taint, config.classification)) {
          outputFailure = new ProjectTranscriptError(
            `Output blocked by policy because the Code session classification (${taint}) exceeds the repository ceiling (${config.classification})`,
          );
          throw outputFailure;
        }
      };
      const result = await (questionTurn ? questionTurn.run(executeTurn) : executeTurn()).finally(async () => {
        if (queuedRun && requestId) {
          await retryStorageCleanup(() =>
            settleCodeQueuedPrompt(storage, messages, channel, requestId!)
          ).catch(() => {});
        }
        try {
          if (journal) {
            snapshot = await journal.save();
            recoverySnapshot = undefined;
          }
        } catch {
          snapshotFailed = true;
        }
        if (snapshot) {
          const changes = await readProjectSnapshotChanges(snapshotDir, snapshot);
          if (await codeFileRewindEnabled(storage,channel)) {
            const checkpoints = codeFileCheckpoints(snapshotDir,session);
            await fileEditTail;
            const turnRows = await messages.loadSession(runtime.session.id);
            // A fallback delta occurred between the last published progress and the final answer.
            const ownerIndex = turnRows.findLastIndex(row => row.role === "user");
            const anchor = turnRows.slice(ownerIndex).filter(visibleChatHistoryMessage).filter(row =>
              row.role === "user" || row.toolProgress).at(-1)?.message_id;
            if (anchor) {
              const missing = changes.flatMap(change => {
                const prior = captured.get(change.path);
                if (!prior) return [change];
                return sameFileVersion(prior.after,change.after) ? [] : [{...change,before:prior.after}];
              });
              if (missing.length) await checkpoints.record(snapshot,anchor,missing);
            }
          }
          await results.record(channel, snapshot, changes, resultsHead, resultsStarted);
        }
      }).catch(async (error) => {
        await reauthorize();
        checkOutputClassification();
        throw error;
      });
      await reauthorize();
      if (
        !result.ok && queuedRun && requestId && !dispatched && !resuming &&
        !snapshot && !snapshotFailed &&
        !await codeQueuedPromptDelivered(storage, messages, channel, requestId)
      ) retryableQueuedFailure = true;
      checkOutputClassification();
      if (accessCurrent && agentCurrent() && !result.ok && iterationLimitMessage) {
        outputFailure = new ProjectTranscriptError(iterationLimitMessage);
        throw outputFailure;
      }
      if (!accessCurrent || !agentCurrent() || !result.ok) {
        throw new Error("The coding turn did not complete.");
      }
      // The answer stays recorded under the normal policy, but a skill no
      // longer authorized for this turn withholds its delivery.
      const skillAuthorized = await skillCurrent();
      skillContext = undefined;
      if (!skillAuthorized) {
        throw new Error("The coding turn did not complete.");
      }
      const elapsedMs = Math.round(performance.now() - started);
      const turnUsage = result.value.tokenUsage;
      const outcome = iterationLimitMessage ? "failed" : "completed";
      // The wire event keeps its turn totals; per-call evidence stays in storage.
      const { calls: _calls, ...usage } = turnUsage;
      const recordTurnUndo = () => beforeTurn && !snapshotFailed
        ? reverts.afterTurn(channel, runtime.session.id, classification, beforeTurn, snapshot).catch(() => {})
        : Promise.resolve();
      if (!completedTool) await recordTurnUndo();
      // Avoid re-injecting an answer once the turn that received it completed.
      if (formInstructionsDelivered) {
        await questionForms.delivered(channel, recoveredForms).catch(() => {});
      }
      await questionTurn?.complete().catch(() => {});
      const publishedMessages = beforeTurn
        ? await messages.loadSession(runtime.session.id).then((rows) =>
          rows.slice(beforeTurn.count)
            .filter((row) => row.role === "assistant" && !row.toolProgress && !row.reviewRedirected &&
              !row.tool_calls?.length && canFlowTo(row.classification, classification))
            .map(({ message_id }) => message_id)
        ).catch(() => [])
        : [];
      if (!completedTool && !delegateReports.length) {
        await saveReceipt(outcome);
        await finishLogTurn(outcome, publishedMessages);
      }
      try {
        await recordCodeUsage(
          storage,
          channel,
          runtime.session.id,
          codeTurnUsageRecord(turnUsage, elapsedMs, toolTally.snapshot()),
        );
      } catch {
        // The committed turn and its undo receipt are independent of usage history.
      }
      for (const source of mcpDeliveryAuthority) {
        if (!await source.authorize()) throw Error("The MCP resource authority expired.");
      }
      if (!mcpDeliveryAuthority.every((source) => source.current())) {
        throw Error("The MCP resource authority expired.");
      }
      if (replTurn && !mcpDeliveryAuthority.length && !delegateReports.length) {
        // Approved cells already fenced older snapshots at the tool boundary.
        // Optional checkpoint failure cannot invalidate a completed reply.
        await replTurn.finish(publishedMessages).catch(() => false);
      }
      if (completedTool) {
        if (!await restoredToolIsCurrent().catch(() => false)) {
          throw new CodeTurnRecoveryError("The saved Code file is no longer authorized or has changed.");
        }
        checked();
        await recordTurnUndo();
        checked();
        await saveReceipt(outcome);
        await finishLogTurn(outcome, publishedMessages);
      }
      if (delegateReports.length) {
        for (const report of delegateReports) {
          if (!await report.authorize()) throw Error("The coding assignment report is unavailable.");
        }
        checked();
        await saveReceipt(outcome);
        await finishLogTurn(outcome, publishedMessages);
      }
      checked();
      turnCompleted = outcome === "completed";
      send({
        type: "coding_result",
        project,
        session,
        requestId,
        snapshot,
        usage,
        elapsedMs,
        ...(iterationLimitMessage && { outcome: "failed" }),
        text: [
          ...(iterationLimitMessage ? [iterationLimitMessage + "."] : []),
          redactCredentialText(result.value.response),
          ...(snapshotFailed ? [iterationLimitMessage
            ? "The undo snapshot could not be saved. Applied edits remain in the checkout."
            : "The turn completed, but its undo snapshot could not be saved. Applied edits remain in the checkout."] : []),
        ].join("\n\n"),
      });
      const titleHooks = repositoryOptions?.hookRunner;
      const titleTaint = runtime.getSessionTaint();
      if (
        endpoint && titleHooks && request.action === "run" && beforeTurn &&
        !resuming && !skillActivation && !referencedSessions.length &&
        !mcpDeliveryAuthority.length && !recoveredForms.length &&
        request.clipboard !== true && request.upload !== true &&
        typeof turnMessage === "string" && turnMessage.trim() &&
        canFlowTo(titleTaint, "INTERNAL") &&
        redactCredentialText(turnMessage) === turnMessage && publishedMessages.length
      ) {
        const opening = turnMessage;
        nameCompletedSession = async () => {
          const signal = AbortSignal.any([
            ...(initiatingSignal ? [initiatingSignal] : []),
            AbortSignal.timeout(20_000),
          ]);
          const current = () => !signal.aborted && initiatingOwner() &&
            agentCurrent() && !removing.has(key);
          const authorizeTitle = async () => {
            if (!current()) return false;
            await authorize({
              signal,
              checked() {
                if (!current()) throw Error("The Code title authority expired.");
              },
            });
            return current() && await Deno.realPath(repo) === repo && current();
          };
          const rows = await messages.loadSession(runtime.session.id);
          const earlier = rows.slice(0, beforeTurn.count);
          const subject = rows.slice(beforeTurn.count).find((row) => row.role === "user");
          if (
            earlier.some((row) => row.role === "assistant" && !row.toolProgress &&
              !row.reviewRedirected && !row.tool_calls?.length) ||
            subject?.content !== opening || !canFlowTo(subject.classification, titleTaint)
          ) return;
          await nameProjectSession(
            storage, "session-id:" + channel, runtime.session.id, authorizeTitle,
            (current) => generateConversationTitle({
              prompt: opening,
              session: { ...runtime.session, taint: titleTaint },
              providers: projectRegistry,
              hookRunner: titleHooks,
              signal,
              current,
              untitled: "Untitled session",
              requireAllow: true,
            }),
          );
        };
      }
    } catch (error) {
      if (error instanceof CodeRepositoryConnectionError) {
        connectionFailure = error;
      }
      if (receiptChannel && !receiptSettled) {
        const outcome = !current()
          ? "interrupted"
          : signal?.aborted
          ? "stopped"
          : "failed";
        // A queued claim stopped (including by owner disconnect) before the
        // orchestrator was invoked durably records that it never dispatched.
        if (
          (outcome === "failed" || outcome === "interrupted") && queuedRun &&
          requestId && !executionInvoked &&
          !resuming && !snapshot && !snapshotFailed &&
          !await codeQueuedPromptDelivered(storage, messages, receiptChannel, requestId).catch(() => true)
        ) retryableQueuedFailure = true;
        // A disconnected turn still leaves a receipt for later authorized history.
        await saveReceipt(outcome).then(() => finishLogTurn(outcome)).catch(() => {});
      }
      if (!current()) return;
      if (runningSession && (snapshot || snapshotFailed)) {
        const reportingSignal = AbortSignal.timeout(15_000);
        try {
          await authorize({
            signal: reportingSignal,
            checked() {
              reportingSignal.throwIfAborted();
              if (!current()) throw new Error("The owner connection expired.");
            },
          });
          const status = signal?.aborted
            ? "The turn stopped."
            : outputFailure ? outputFailure.message + "." : "The turn failed.";
          send({
            type: "coding_result",
            project,
            session: runningSession,
            requestId,
            snapshot,
            outcome: signal?.aborted ? "stopped" : "failed",
            text: status +
              (snapshotFailed
                ? " Applied changes may remain in the checkout. An undo snapshot could not be saved."
                : " Applied changes remain in the checkout. Use the saved snapshot to undo them."),
          });
          return;
        } catch {
          // The workspace is currently inaccessible. Do not disclose its edit state.
        }
      }
      if (current() && !signal?.aborted) {
        send({
          type: "error",
          ...(error instanceof CheckoutReferenceError && { codeAttachmentInvalid: true }),
          ...(error instanceof CodeTurnTransitionConflict && {
            codeTransitionConflict: true,
          }),
          ...(connectionFailure instanceof CodeRepositoryRateLimitError && {retryAt: connectionFailure.retryAt}),
          message: connectionFailure?.message ??
            (error instanceof CodeTurnRevertError ||
                error instanceof CodeTurnRecoveryError ||
                error instanceof ChatHistoryEditError ||
                error instanceof CheckoutReferenceError ||
                error instanceof ProjectTranscriptError ||
                error instanceof SessionLogError ||
                error instanceof CodePromptQueueError ||
                error instanceof CodeInboxError ||
                error instanceof CodeSessionSkillError ||
                error instanceof CodeUsageQueryError
              ? error.message
              : "The project operation could not be completed. Check the checkout, classification, and configured model."),
        });
      }
    } finally {
      clearModelStatus?.();
      questionTurn?.finish();
      claimed?.release();
      if (lock) {
        const running = endpoint && turns.get(endpoint);
        if (endpoint && running && running.key === key) {
          // Steering never handed to the model, including any committed at
          // a boundary the turn then stopped at, goes back to the queue
          // before the worktree frees for its normal admission. Only a turn
          // that completed normally keeps an untaken steer as the next input.
          await releaseCodeQueueSteers(
            storage,
            channelPrefix,
            running.session,
            () => {
              running.open = false;
              return running.steers;
            },
            running.held,
            messages,
            () => turnCompleted && !signal?.aborted,
          ).catch(() => {}).finally(() => {
            // Unreleased hand-offs are no longer held, so the next queue
            // access returns them.
            running.open = false;
            for (const id of running.steers) admissions.endSteer(channelPrefix, id);
            running.steers = [];
            running.held.clear();
          });
          turns.delete(endpoint);
        }
        await finishLifecycle?.().catch(() => {});
        const settled = runningSession
          ? await settleQueuedMove(runningSession, undefined, true).catch(() => undefined)
          : undefined;
        active.delete(key);
        // An admission can commit just as cleanup releases this worktree.
        if (runningSession && !settled) {
          await settleQueuedMove(runningSession, undefined, false, true).catch(() => {});
        }
      } else {
        await finishLifecycle?.().catch(() => {});
      }
      await nameCompletedSession?.().catch(() => {});
    }
  }
  return execute;
}

function renderProjectCommand(
  text: string,
  json: boolean,
  input: unknown,
): string {
  const values = input ?? {};
  const command: unknown = json ? JSON.parse(text) : { prompt: text };
  if (
    !command || typeof command !== "object" || Array.isArray(command) ||
    !values || typeof values !== "object" || Array.isArray(values)
  ) throw new Error("Invalid project command.");
  const { prompt, arguments: schema = {} } = command as Record<string, unknown>;
  if (
    typeof prompt !== "string" || !schema || typeof schema !== "object" ||
    Array.isArray(schema)
  ) {
    throw new Error("Invalid project command template.");
  }
  const args = values as Record<string, unknown>;
  const definitions = Object.entries(schema);
  if (
    definitions.some(([key, type]) =>
      !name(key) || !["string", "number", "boolean"].includes(type) ||
      !Object.hasOwn(args, key) || typeof args[key] !== type ||
      (typeof args[key] === "string" && args[key].length > 8000)
    ) ||
    Object.keys(args).length !== definitions.length
  ) throw new Error("Invalid project command arguments.");
  return prompt.replace(
    /\$\{([a-z0-9_-]+)\}/g,
    (placeholder, key) =>
      Object.hasOwn(args, key) ? JSON.stringify(args[key]) : placeholder,
  );
}
