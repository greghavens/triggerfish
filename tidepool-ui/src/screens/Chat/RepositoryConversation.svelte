<script module lang="ts">
  import type { Snippet as ViewSnippet } from "svelte";

  export interface ManagementCodingView {
    projects: readonly { id: string; classification: string }[];
    project: string;
    worktree: string;
    pendingAction?: string;
    guidanceStatus: string;
    problem: string;
    usage: string;
    receiptText?: string;
    response: string;
    selectProject: (value: string) => void;
    setWorktree: (value: string) => void;
    changeCheckout: () => void;
    request: (action: string) => void;
    sessions: ViewSnippet;
    composer: ViewSnippet;
    tools: ViewSnippet;
  }
</script>

<script lang="ts">
  import type { OwnerQuestionForm } from "../../../../src/core/types/owner_question.ts";
  import { CODE_DRAFT_TEXT_CHARS, CODE_PROMPT_CHARS, CODE_TEXT_UPLOAD_BYTES, codePromptText, codeQueuedDraft, codeQueuedSteerText, codeTextUploadSuffix, restorableCodeTextUpload } from "../../../../src/core/conversation/code_prompt_text.ts";
  import { FULL_TRANSCRIPT_LIMIT } from "../../../../src/core/conversation/transcript_limits.ts";
  import { formatCodeChanges } from "../../../../src/core/types/code_changes.ts";
  import { onDestroy, onMount, tick, untrack, type Snippet } from "svelte";
  import { repositorySlug } from "../../../../src/core/coding_git_ref.ts";
  import CodeRepositoryPicker, { type CodeRepositorySelection } from "../Management/CodeRepositoryPicker.svelte";
  import CodeTerminal from "../Management/CodeTerminal.svelte";
  import CodePermissions from "../Management/CodePermissions.svelte";
  import ChatScreen from "./ChatScreen.svelte";
  import StatusBar from "./StatusBar.svelte";
  import SessionStarter from "../../lib/components/SessionStarter.svelte";
  import { getProvider, getModel, getTaint } from "../../lib/stores/session.svelte.js";
  import { getSelectedChat, getThread, OWNER_CHAT } from "../../lib/stores/chats.svelte.js";
  import CloseableTabs from "../../lib/components/CloseableTabs.svelte";
  import { chatCommandName } from "../../lib/chat_submit.js";
  import type { ComposerHost } from "./ChatInput.svelte";
  import ChatIconButton from "../../lib/components/ChatIconButton.svelte";
  import PendingPrompts from "../../lib/components/PendingPrompts.svelte";
  import { attachmentBytes, chatAttachments, chatImageMediaType, MAX_CHAT_ATTACHMENTS, MAX_IMAGE_BYTES, parseChatContent, validAttachmentName, type ChatAttachmentPreview, type ImageContentBlock } from "../../../../src/core/image/content.ts";
  import { chatFileSource, droppedNativeFile, readChatImages } from "../../lib/chat_attachments.js";
  import { recentModelReferences, rememberRecentModel } from "../../lib/model_recents.js";
  import { isNativeApp, pickChatFiles } from "../../lib/tauri.js";
  import CodeDiffReview from "../Management/CodeDiffReview.svelte";
  import UnifiedDiff from "../../lib/components/UnifiedDiff.svelte";
  import CodeReviewCommentEditor from "../Management/CodeReviewCommentEditor.svelte";
  import { parseCodeReviewComments, reviewCommentLabel, type CodeReviewComment, type CodeReviewPreview } from "../../../../src/core/conversation/code_review_comment.ts";
  import AttachmentRow from "../../lib/components/AttachmentRow.svelte";
  import { MAX_PROMPT_SKILLS, mentionedSkills, parsePromptSkillReference, parsePromptSkillReferences, type PromptSkillReference } from "../../../../src/core/conversation/skill_activation.ts";
  import { codeSessionMention, codeSessionMentionIds } from "../../../../src/core/conversation/code_session_mentions.ts";
  import { checkoutMention, checkoutMentionQuery, checkoutMentionReference } from "../../../../src/core/conversation/checkout_mentions.ts";
  import { checkoutFileLabel, parseCheckoutFileReferences, type CheckoutFileReference } from "../../../../src/core/conversation/checkout_file_references.ts";
  import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
  import type { PromptEdit, QueueDraft } from "../../lib/stores/prompt_queue.svelte.js";
  import Modal from "../../lib/components/Modal.svelte";
  import SectionHeading from "../../lib/components/SectionHeading.svelte";
  import { applyChatProgress, emptyChatProgress } from "../../lib/stores/chat_progress.js";
  import type { ClassificationLevel, ToolCall } from "../../lib/types.js";
  import { allowsCodeLocationReopen, approveCodeImageInput, codeFirstTurnSession, codeSessionHistory, findCodePrompts, searchCodeRepositories, readOlderCodeTranscript, readCodeFileTab, listCodeCheckoutMentions, markCodeSessionViewed, refreshCodeSessions, reportCodeView, requestCodePromptQueue, selectOpenCodeSession, type CodeMention, type CodeSessionIdentity, type CodeSessionSummary, type CodeTranscriptPage } from "../../lib/stores/code_sessions.svelte.js";
  import { forgetCodeConversation, forgetCodeConversations, listCodeQuestions, rememberCodeConversation, selectCodeConversation } from "../../lib/stores/code_sessions.svelte.js";
  import { holdQueueDraft, queueDraftKey, readQueueDraft } from "../../lib/stores/code_queue_draft.js";
  import { conversationQueue } from "../../lib/stores/prompt_queue.svelte.js";
  import { forgetCodeReceipt, rememberCodeLocation, saveCodeReceipt, savedCodeLocation, savedCodeReceipts, type CodeReceiptScope } from "../../lib/stores/code_receipts.js";
  import { getConnectionState, isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";
  import { openCodeConversation } from "../../lib/stores/conversation_history.svelte.js";

  let { management, active = true, viewId, target }: {
    management?: Snippet<[ManagementCodingView]>;
    active?: boolean;
    /** The Code tab view this conversation reports to; each open session has its own. */
    viewId?: string;
    /** The listed session this view opens when it is first shown. */
    target?: CodeSessionSummary;
  } = $props();
  const repositoryMode = $derived(management === undefined);

  type Repository = { name: string };
  type Workspace = { project: string; worktree: string; repository: string; classification?: ClassificationLevel };
  type ForkDestination = { repository: string; branch: string; status: "pending" | "ready" };
  type ForkLaunch = { source: string; branch: string; destination?: ForkDestination };
  const forkPollInterval = 1000;
  const maxForkChecks = 30;
  type Entry = { role: "user" | "assistant"; content: string; attachments?: readonly ChatAttachmentPreview[]; messageId?: string; toolProgress?: boolean; reviewRedirected?: boolean; compaction?: boolean; toolCalls?: ToolCall[] };
  type StagedRevert = {
    messageId: string;
    files: boolean;
    paths: string[];
    preview: { path: string; diff?: string }[];
    pending?: boolean;
  };
  type SessionSelection = {
    defaultMode?: "build" | "plan";
    model?: string;
    agent?: string;
    problem?: string;
    models?: string[];
    agents?: { id: string; name: string }[];
    /** The gateway's resolved route for this session's next turn. */
    status?: { provider?: string; model?: string; taint?: ClassificationLevel };
    nextStatus?: { provider?: string; model?: string; taint?: ClassificationLevel };
    provider?: string;
    classification?: ClassificationLevel;
  };
  type SessionActivity = { type: "running" | "idle"; idle?: number; viewed?: number };
  type FileRewind = { enabled: boolean; fileCursor: string | null };
  type SessionHistory = {
    entries: Entry[];
    older?: string;
    lastTurn?: LastTurn;
    headId?: string;
    staged?: StagedRevert;
    selection?: SessionSelection;
    activity?: SessionActivity;
    fileRewind?: FileRewind;
  };
  let openingHistory: AbortController | undefined;
  let readingQuestions: AbortController | undefined;
  type OpenedTimeline = Pick<SessionHistory, "entries" | "older" | "headId" | "fileRewind"> & { preview?: boolean };

  type SessionMetadata = {
    id: string;
    title: string;
    createdAt: string | null;
    updatedAt: string | null;
    archived: boolean;
  };
  type Project = { id: string; classification: string };
  type Request = { action: string; [key: string]: unknown };
  type TurnRevision = {
    action: "revert_turn" | "redo_turn";
    token: string;
    messageCount: number;
    files: { path: string; action: string }[];
    preview?: { path: string; diff?: string }[];
    conflicted?: { path: string; reason: string }[];
  };
  type TransitionRecovery = {
    applied: boolean;
    token: string;
    message: string;
    pointer: "source" | "target" | "changed" | "missing";
    files: { path: string; state: "source" | "target" | "changed" | "unavailable" }[];
  };
  const transitionStates = {
    source: "Before transition",
    target: "At intended version",
    changed: "Changed",
    missing: "Missing",
    unavailable: "Unavailable",
  };
  type Attachment = { name: string; contents: string };
  type LastTurn = { outcome: "pending" | "completed" | "failed" | "stopped" | "running" | "interrupted"; snapshot?: string };
  type Admission = { requestId: string; receipt: (LastTurn & { session?: string; delivered?: boolean }) | null };
  const turnMessages: Record<LastTurn["outcome"], string> = {
    pending: "The last turn is waiting to start.",
    completed: "The last turn completed.",
    failed: "The last turn failed.",
    stopped: "The last turn stopped.",
    running: "The last turn has no recorded result yet.",
    interrupted: "The last turn was interrupted. It may have changed files in the workspace.",
  };
  type PromptSubmission = { request: Request; text: string; attachment?: Attachment };
  type CodeQueuedPrompt = CodeSessionIdentity & {
    action: "run";
    prompt: string;
    clipboard?: boolean;
    upload?: boolean;
    attachmentOffset?: number;
    checkoutFiles?: CheckoutFileReference[];
    promptSkill?: PromptSkillReference;
    promptSkills?: readonly PromptSkillReference[];
    images?: ImageContentBlock[];
    imagePreviews?: ChatAttachmentPreview[];
    reviewComments?: CodeReviewComment[];
    mode?: string;
    model?: string;
    directory?: string;
    requestId?: string;
  };
  type CodeQueue = { scope: CodeSessionIdentity; store: ReturnType<typeof conversationQueue<CodeQueuedPrompt>> };
  type Draft = {
    text: string;
    pasted: boolean;
    attachment?: Attachment;
    checkoutFiles: CheckoutFileReference[];
    promptSkills: readonly PromptSkillReference[];
    images: ImageContentBlock[];
    reviewComments: CodeReviewComment[];
    queueId?: ReturnType<typeof crypto.randomUUID>;
    queueValue?: CodeQueuedPrompt;
    mode: string;
    model: string;
    directory: string;
  };
  let projects = $state<Project[]>([]);
  let project = $state("");
  let worktree = $state("main");
  let mode = $state("");
  let model = $state("");
  let modelPicker = $state<HTMLInputElement>();
  // The open Code session's saved agent and model (session.switchAgent / session.switchModel).
  let agent = $state("");
  let selection = $state<SessionSelection>();
  let rememberModelSelection = false;
  let directory = $state("");
  let prompt = $state("");
  let pastedPrompt = $state(false);
  let attachment = $state<Attachment>();
  let checkoutFiles = $state<CheckoutFileReference[]>([]);
  // Skills explicitly chosen in the @ picker for this draft. Only those whose
  // exact mention remains in the text are kept; a typed @ string never adds one.
  let promptSkills = $state.raw<readonly PromptSkillReference[]>([]);
  function keepMentionedSkills(text: string) {
    const kept = mentionedSkills(promptSkills, text);
    if (kept.length !== promptSkills.length) promptSkills = kept;
  }

  // One selection keeps the original promptSkill field; two or more use promptSkills.
  function skillSelection(text: string): { promptSkill: PromptSkillReference } | { promptSkills: readonly PromptSkillReference[] } | undefined {
    const kept = mentionedSkills(promptSkills, text);
    if (kept.length === 1) return { promptSkill: kept[0] };
    if (kept.length > 1) return { promptSkills: kept };
  }
  let reviewComments = $state.raw<CodeReviewComment[]>([]);
  let editedReview = $state.raw<{ comment: CodeReviewComment; scope: string; control?: HTMLElement }>();
  let reviewEditText = $state("");
  let reviewEditPasted = $state(false);
  let reviewEditEditor = $state<HTMLTextAreaElement>();

  let reviewPreview = $state.raw<CodeReviewPreview[]>([]);
  let checkoutFileProblem = $state("");
  let draftImages = $state.raw<ImageContentBlock[]>([]);
  let imagePicker = $state<HTMLInputElement>();
  let readingImages = $state(false);
  let session = $state("");
  let sessions = $state<string[]>([]);
  let sessionMetadata = $state<Record<string, SessionMetadata>>({});
  let sessionQuery = $state("");
  let searchedQuery = $state("");
  type CatalogRow = CodeSessionSummary & { archived: boolean };
  type SessionPage = { cursor?: { previous?: unknown; next?: unknown }; metadata?: SessionMetadata[]; sessions: unknown[] };
  function isCatalogRow(row: unknown): row is CatalogRow {
    if (!row || typeof row !== "object") return false;
    const r = row as Partial<CatalogRow>;
    return typeof r.session === "string" && typeof r.project === "string" && typeof r.worktree === "string" &&
      typeof r.repository === "string" && typeof r.title === "string" && typeof r.archived === "boolean" &&
      (typeof r.updatedAt === "string" || r.updatedAt === null) &&
      (r.classification === "PUBLIC" || r.classification === "INTERNAL" ||
        r.classification === "CONFIDENTIAL" || r.classification === "RESTRICTED");
  }
  let catalogRows = $state.raw<CatalogRow[]>();
  const listedSessions = $derived(catalogRows ?? sessions.map(id => ({
    project, worktree, repository: workspace?.repository ?? "", session: id,
    title: sessionMetadata[id]?.title, archived: sessionMetadata[id]?.archived, updatedAt: sessionMetadata[id]?.updatedAt ?? null,
  })));
  let includeArchived = $state(false);
  // The opened Sessions panel pages through the scope-bound listing with its opaque cursors;
  // the sidebar and Management list keep the full, unpaginated response.
  const sessionPageLimit = 20;
  const sessionCursorPattern = /^[A-Za-z0-9_-]{1,8192}$/;
  let sessionPages = $state<{ previous?: string; next?: string }>({});
  let sessionPageCursor: string | undefined;
  // The page request whose reply may still update the list; cleared when the query or scope changes.
  let sessionPageRequest: { project: string; worktree: string; cursor?: string } | undefined;
  let renaming = $state(false);
  let titleDraft = $state("");
  let snapshot = $state("");
  let snapshots = $state<string[]>([]);
  let response = $state("");
  let problem = $state("");
  let usage = $state("");
  let files = $state<string[]>([]);
  type FileTab = { id: string; path: string; start?: number; end?: number };
  let fileTabs = $state<FileTab[]>([]);
  let selectedFileTab = $state<string>();
  let filePreview = $state<string>();
  let filePreviewProblem = $state("");
  let previewControl = $state<HTMLButtonElement>();
  let previewText = $state<HTMLPreElement>();
  let filePreviewRequest: AbortController | undefined;
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  let path = $state("");
  let from = $state<number | undefined>(untrack(() => repositoryMode ? undefined : 1));
  let to = $state<number | undefined>(untrack(() => repositoryMode ? undefined : 50));
  let command = $state("");
  let availableCommands = $state<string[]>([]);
  let checks = $state<string[]>([]);
  let jobs = $state<{ id: string; status: string; result?: { text: string; snapshot?: string } }[]>([]);
  let patch = $state<unknown[]>();
  let argumentsJson = $state("{}");
  let pending = $state<Request>();
  let received = false;
  let refreshBoundaries = false;
  let queue = $state<PromptSubmission[]>([]);
  let codeQueue = $state.raw<CodeQueue>();
  let queueOperations = $state(0);
  let queueReady = $state(false);
  let queueVerifiedScope = $state<string>();
  let pausedQueueScope = $state<string>();
  // The gateway listed an empty queue for a history with rows above this
  // classification: only an idle plain-text send may run; nothing is queued.
  let queueHistoryOnly = $state(false);
  let queueLoading = $state(false);
  let queueProblem = $state("");
  let drainAfterQueueOperation = false;
  let queuedRunId = $state<string>();
  let queueSendNow = $state.raw<{
    id: string;
    binding: CodeQueue;
    resolve: () => void;
    reject: (error: Error) => void;
    committed: boolean;
  }>();
  let editingQueue = $state(false);
  let restoringQueueDraft = $state(false);
  let drainAfterDeliveredReceipt = false;
  let draftQueueId = $state<ReturnType<typeof crypto.randomUUID>>();
  let draftQueueValue: CodeQueuedPrompt | undefined;
  const drafts = new Map<string, Draft>();
  let pendingPrompt: PromptSubmission | undefined;
  let attachmentRejected = false;
  let retryPrompt = $state<PromptSubmission>();
  let editReceipt = $state<{ text: string; snapshot?: string; feedback?: "alert" | "status" }>();
  let recoveryPending = $state(false);
  let receiptScope: CodeReceiptScope | undefined;
  let recoverAfterHistory = false;
  let recoveredAdmission: Admission | undefined;
  let rejectedPrompt: PromptSubmission | undefined;
  let recoveryError = $state("");
  let recoveredTurn = $state(false);
  let missingRecoveredHistory = $state(false);
  let turnRevision = $state<TurnRevision>();
  let transitionProblem = $state("");
  let transitionStatus = $state("");
  let transitionPreview = $state<TransitionRecovery>();
  let turnOutcome = $state<"failed" | "stopped">();
  let repositories = $state<Repository[]>([]);
  const knownRepositories = $derived.by(() => {
    const known = new Map(repositories.map(row => [row.name.toLowerCase(), row]));
    for (const { repository } of codeSessionHistory.rows) {
      if (repositorySlug(repository) && !known.has(repository.toLowerCase())) known.set(repository.toLowerCase(), { name: repository });
    }
    return [...known.values()];
  });
  let repositorySelection = $state<CodeRepositorySelection>();
  let forkLaunch: ForkLaunch | undefined;
  let forkStarting = $state(false);
  let forkChecks = 0;
  let forkTimer: ReturnType<typeof setTimeout> | undefined;
  let openingPrompt = $state("");
  let openingPaste = $state(false);
  let openingModel = $state("");
  let openingInventory = $state.raw<{
    repository: string;
    models: readonly string[];
    modelStatus?: { provider: string; model: string };
  }>();
  const repoModels = $derived(openingInventory?.repository === repositorySelection?.repository ? openingInventory : undefined);
  const activeChat = $derived(getSelectedChat());
  const chatThread = $derived(activeChat && activeChat !== OWNER_CHAT ? getThread(activeChat) : undefined);
  const chatRoute = $derived(activeChat && activeChat !== OWNER_CHAT
    ? { provider: chatThread?.provider ?? "", model: chatThread?.model ?? "" }
    : { provider: getProvider(), model: getModel() });
  function routeReference(route: { provider: string; model: string }) {
    return route.model && route.provider ? route.provider + "/" + route.model : route.provider;
  }
  let startingModel = $state("");
  const openingRoute = $derived.by(() => {
    const choice = startingModel && (forkStarting || pending?.action === "code_start")
      ? startingModel
      : openingModel && (!repoModels || repoModels.models.includes(openingModel)) ? openingModel : "";
    if (choice) {
      const slash = choice.indexOf("/");
      return slash < 0 ? { provider: choice, model: "" } :
        { provider: choice.slice(0, slash), model: choice.slice(slash + 1) };
    }
    if (repoModels && !repoModels.models.includes(routeReference(chatRoute))) {
      return repoModels.modelStatus ?? { provider: "", model: "" };
    }
    return chatRoute;
  });
  const openingReference = $derived(routeReference(openingRoute));
  // The authorized first-run model shown in the status bar until the session's saved selection loads.
  let launchedModel = $state("");
  let statusBar = $state<{ openModels?: () => void }>();
  let openingWorkspace: Workspace | undefined;
  let reopening: AbortController | undefined;
  let workspace = $state<Workspace>();
  // Older gateways omit the new field. The GitHub checkout's default is
  // always Build. A configured local project's default must come from history.
  const effectiveCodeMode = $derived(
    mode || selection?.defaultMode || (workspace?.repository.includes("/") ? "build" : undefined),
  );
  let entries = $state<Entry[]>([]);
  let timelineCursor = $state<string>();
  let fileRewind = $state<FileRewind>();
  let verifiedHistory = $state(false);
  let resultRevision = $state(0);
  let fileNavigationFocus: HTMLElement | undefined;
  let historyHead = $state<string>();
  let olderHistory = $state<string>();
  let historyLoading = $state(false);
  let findingHistory = $state(false);
  let historySearching = $state(false);
  let historyQuery = $state("");
  let historyMatches = $state<{ id: string; text: string }[]>([]);
  let historyProblem = $state("");
  let historySearchField = $state<HTMLInputElement>();
  let pageRequest: AbortController | undefined;
  let revealingMessage = false;
  let searchRequest: AbortController | undefined;
  let searchTimer: ReturnType<typeof setTimeout> | undefined;
  let stagedRevert = $state<StagedRevert>();
  let stageBoundary = $state<Entry>();
  let stageFiles = $state(true);
  let focusAfterRevert = false;
  let sessionActivity = $state<SessionActivity>();
  let stopping = $state(false);
  let steering = $state<string>();
  // One queued prompt handed to the running turn, awaiting the gateway's answer.
  let queueSteer = $state.raw<{ resolve: () => void; reject: (reason: Error) => void }>();
  // A steered entry may have left the queue; reload it before draining.
  let queueSteered = false;
  let unknownSteerScope = $state("");
  let guidanceStatus = $state("");
  let progress = $state(emptyChatProgress());
  type Question = { nonce: string; form: OwnerQuestionForm; live: boolean; error?: string };
  let question = $state<Question>();
  let nextQuestions = $state<Question[]>([]);
  let questionAnswers = $state<{ choices: string[]; custom: string; clipboard: boolean }[]>([]);
  let questionForm = $state<HTMLFormElement>();
  let submittingAnswer = $state(false);
  let focusAfterAnswer = false;
  const answersReady = $derived(questionAnswers.length > 0 && questionAnswers.every(
    (field) => field.choices.length > 0 || field.custom.trim().length > 0,
  ));
  let admitted = $state(false);
  let continuation: Request | undefined;
  let codeRouteId: string | undefined;
  let initializedConnection = false;
  let repositoryListProblem = $state("");
  let browseRepositories: (() => void) | undefined;
  let transcript = $state<HTMLDivElement>();
  let composer = $state<HTMLTextAreaElement>();
  let mention = $state<ReturnType<typeof checkoutMention>>();
  let mentionFiles = $state<CodeMention[]>([]);
  let mentionIndex = $state(0);
  let mentionScope = $state("");
  let mentionRequest: AbortController | undefined;
  let mentionTimer: ReturnType<typeof setTimeout> | undefined;
  let mentionSearch = "";
  const instanceId = $props.id();
  const mentionListId = instanceId + "-checkout-files";

  let followTranscript = true;
  let sessionsOpen = $state(false);
  type WorktreeReview = { token: string; worktree: string; sessions: number };
  let worktreesOpen = $state(false);
  let worktrees = $state<{ worktree: string; branch?: string }[]>([]);
  let worktreeBranches = $state<string[]>([]);
  let selectedWorktree = $state("");
  let worktreeName = $state("");
  let worktreeBranch = $state("");
  let worktreeReview = $state<WorktreeReview>();
  let worktreeDestination: string | undefined;
  let toolsOpen = $state(false);
  let terminalOpen = $state(false);
  let shellDraft = $state<{ scope: string; text: string; clipboard: boolean }>();
  let shellProblem = $state("");
  let shellLaunch = $state.raw<{
    id: number;
    scope: string;
    input: string;
    clipboard?: true;
  }>();
  let terminalLaunchId = $state(0);
  // Session whose PTYs the terminal attaches to. A first turn creating a session keeps
  // an already open sessionless terminal; explicit switches and reopening follow `session`.
  let terminalSession = $state("");
  $effect(() => {
    const next = session;
    const open = terminalOpen;
    untrack(() => {
      if (!open || terminalSession || !next) terminalSession = next;
    });
  });
  let confirmation = $state<{ title: string; apply: () => void }>();

  const connected = $derived(getConnectionState() === "connected");
  const questionDisabled = $derived(!connected || stopping || submittingAnswer ||
    (!!pending && (!question?.live || pending.action !== "run")));
  const currentSession = $derived(sessionMetadata[session]);
  const generating = $derived(pending?.action === "run" || pending?.action === "command" && !pending.background);
  const clearingSession = $derived(pending?.action === "session.clear");
  const resultScope = $derived(repositoryMode && workspace && session && active && connected && !clearingSession
    ? { project, worktree, session } : undefined);
  const timelineIds = $derived(entries.map((entry, index) => entry.messageId ?? `unpublished-${index}`));
  const reviewingHistory = $derived(timelineCursor !== undefined && timelineIds.at(-1) !== timelineCursor &&
    (timelineIds.includes(timelineCursor) || fileRewind?.fileCursor === timelineCursor));
  const queueLength = $derived(repositoryMode ? codeQueue?.store.items.length ?? 0 : queue.length);
  const queueBusy = $derived(queueOperations > 0 || !!queueSendNow);
  const navigationDisabled = $derived(!connected || !!pending || queueBusy || queueLength > 0 ||
    !verifiedHistory || historyLoading || !!fileRewind && !currentSession?.archived && (recoveryPending || !!stagedRevert ||
      !!transitionProblem || !historyHead && !!entries.length || !!fileRewind.fileCursor && !timelineIds.includes(fileRewind.fileCursor)));
  const resumeDisabled = $derived(!connected || !!pending || recoveryPending || !queueReady || queueBusy || queueLength > 0 ||
    !!retryPrompt || !!transitionProblem || !session || !historyHead || entries.findLast(entry => !entry.compaction)?.messageId !== historyHead);
  // Every open Code tab stays mounted; only the shown one carries the page-level ids.
  const idPrefix = $derived(repositoryMode ? active ? "code" : instanceId + "-code" : "project");
  const openingFormId = $derived(idPrefix + "-opening-form");

  const classificationLevels: readonly string[] = ["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"];
  function classificationLevel(value: unknown): ClassificationLevel | undefined {
    return typeof value === "string" && classificationLevels.includes(value) ? value as ClassificationLevel : undefined;
  }
  /** Splits a provider/model reference the session may use; undefined when it is not on the authorized list. */
  function authorizedRoute(reference: string | undefined, authorized: readonly string[]) {
    const base = reference?.split("#", 1)[0] ?? "";
    const slash = base.indexOf("/");
    if (!reference || slash <= 0 || slash === base.length - 1 ||
      !(authorized.includes(reference) || authorized.includes(base))) return undefined;
    return { provider: base.slice(0, slash), model: reference.slice(slash + 1) };
  }
  // The open Code session's route, only from this session's gateway data.
  const codeStatus = $derived.by(() => {
    if (!repositoryMode || !active || !workspace || !session) return undefined;
    const fallbackTaint = workspace.classification;
    const status = selection?.nextStatus ?? selection?.status;
    if (status && typeof status.provider === "string") {
      const taint = classificationLevel(selection?.status?.taint) ?? classificationLevel(status.taint) ?? fallbackTaint;
      return taint && { provider: status.provider, model: typeof status.model === "string" ? status.model : "", taint };
    }
    if (selection && typeof selection.provider === "string" && selection.provider) {
      const taint = classificationLevel(selection.classification) ?? fallbackTaint;
      const reference = selection.model ?? "";
      const model = reference.startsWith(selection.provider + "/") ? reference.slice(selection.provider.length + 1) : reference;
      return taint && { provider: selection.provider, model, taint };
    }
    const savedRoute = codeSessionHistory.rows.find(row =>
      row.project === project && row.worktree === worktree && row.session === session &&
      row.classification === fallbackTaint
    )?.modelStatus;
    if (savedRoute && typeof savedRoute.provider === "string" && typeof savedRoute.model === "string") {
      const taint = classificationLevel(savedRoute.taint) ?? fallbackTaint;
      if (taint) return { provider: savedRoute.provider, model: savedRoute.model, taint };
    }
    const route = selection
      ? authorizedRoute(selection.model ?? routeReference(chatRoute), selection.models ?? [])
      : authorizedRoute(launchedModel, launchedModel ? [launchedModel] : []);
    return fallbackTaint && { provider: route?.provider ?? "", model: route?.model ?? "", taint: fallbackTaint };
  });

  function selectOpeningModel(reference: string, newlyConnected = false) {
    if (newlyConnected && repoModels && !repoModels.models.includes(reference)) {
      // A connected route is checked against the selected checkout when the turn starts.
      openingInventory = { ...repoModels, models: [...repoModels.models, reference] };
    }
    openingModel = reference;
  }

  function selectCodeModel(reference: string, newlyConnected = false) {
    // The gateway reauthorizes a newly configured route against this session before applying it.
    if (!codeStatus || (!newlyConnected && !selection?.models?.includes(reference))) return;
    switchSelection("model", reference);
  }

  function transmit(message: Record<string, unknown>) {
    if (!repositoryMode || codeRouteId) send(repositoryMode ? { ...message, codeRouteId } : message);
  }

  function interrupted() {
    verifiedHistory = false;
    fileNavigationFocus = undefined;
    queueVerifiedScope = undefined;
    catalogRows = undefined;
    resetSessionPages();
    drainAfterDeliveredReceipt = false;
    reopening?.abort();
    openingHistory?.abort();
    readingQuestions?.abort();
    // Nothing opened through the dropped Code connection is reselected from memory.
    forgetCodeConversations();
    openingWorkspace = undefined;
    if (repositoryMode && generating && receiptScope) {
      if (!queuedRunId) rejectedPrompt = pendingPrompt ?? rejectedPrompt;
      recoveryPending = true;
      recoveryError = "";
      recoveredTurn = false;
      editReceipt = undefined;
      drainAfterQueueOperation = false;
    }
    pending = undefined;
    pendingPrompt = undefined;
    queuedRunId = undefined;
    stopForkWait();
    continuation = undefined;
    if (!repositoryMode) queue = [];
    stopping = false;
    steering = undefined;
    loseQueueSteer();
    failSendNow("The connection closed. Check the Code prompt queue.");
    submittingAnswer = false;
    guidanceStatus = "";
    if (repositoryMode) {
      progress = emptyChatProgress();
      problem = "Gateway disconnected.";
    }
  }

  function stopForkWait() {
    clearTimeout(forkTimer);
    forkTimer = undefined;
    forkStarting = false;
  }

  function startSession() {
    const selected = repositorySelection;
    if (!openingPrompt.trim() || !selected?.branch || !connected || pending || forkStarting) return;
    reopening?.abort();
    startingModel = !repoModels || repoModels.models.includes(openingReference) ? openingReference : "";
    const { repository, branch, mode } = selected;
    if (mode === "clone") {
      dispatch({ action: "code_start", repository, branch });
      return;
    }
    const existing = forkLaunch?.source === repository && forkLaunch.branch === branch
      ? forkLaunch.destination : undefined;
    forkLaunch = { source: repository, branch, destination: existing };
    forkStarting = true;
    forkChecks = 0;
    dispatch(existing
      ? { action: "code_fork_status", repository: existing.repository, branch }
      : { action: "code_fork", repository, branch });
  }

  function continueForkLaunch() {
    const launch = forkLaunch;
    const destination = launch?.destination;
    if (problem || !launch || !destination || !connected) {
      stopForkWait();
      return;
    }
    if (destination.status === "ready") {
      stopForkWait();
      dispatch({ action: "code_start", repository: destination.repository, branch: launch.branch });
      return;
    }
    if (++forkChecks >= maxForkChecks) {
      stopForkWait();
      problem = "The fork is still being prepared. Press Enter to check it again.";
      return;
    }
    forkTimer = setTimeout(() => {
      if (forkStarting && connected) dispatch({ action: "code_fork_status", repository: destination.repository, branch: launch.branch });
    }, forkPollInterval);
  }

  $effect(() => {
    if (!connected) {
      repositories = [];
      repositorySelection = undefined;
      openingInventory = undefined;
      repositoryListProblem = "";
      return;
    }
    if (!repositoryMode || !active || workspace || target) return;
    const controller = new AbortController();
    let inventoryRead = 0;
    let lastApplied = 0;
    let refreshing = false;
    let refreshed = false;
    async function readCached() {
      const request = ++inventoryRead;
      try {
        const rows = await searchCodeRepositories(undefined, controller.signal, true);
        if (!controller.signal.aborted && request > lastApplied) {
          lastApplied = request;
          repositories = rows;
        }
      } catch {
        // An interrupted local read does not remove the options already shown on this connection.
      }
    }
    async function refresh() {
      if (refreshing || refreshed || controller.signal.aborted) return;
      refreshing = true;
      try {
        const rows = await searchCodeRepositories(undefined, controller.signal);
        if (controller.signal.aborted) return;
        lastApplied = ++inventoryRead;
        repositories = rows;
        repositoryListProblem = "";
        refreshed = true;
      } catch (error) {
        if (controller.signal.aborted) return;
        repositoryListProblem = error instanceof Error ? error.message : "GitHub is unavailable.";
        // A definitive denial may have withdrawn a cached entry. A transient failure
        // leaves the last confirmed inventory intact.
        await readCached();
      } finally {
        refreshing = false;
      }
    }
    void readCached();
    browseRepositories = refresh;
    return () => {
      controller.abort();
      browseRepositories = undefined;
    };
  });

  function attachQuestion() {
    if (!receiptScope) return;
    request("code_question_attach", {
      requestId: receiptScope.requestId,
      session: receiptScope.session,
    });
  }

  function reloadTurnState() {
    recoveryError = "";
    missingRecoveredHistory = false;
    if (receiptScope) {
      recoveredAdmission = undefined;
      request("turn_receipt", { requestId: receiptScope.requestId });
    } else request(session ? "history" : "sessions");
  }

  function selectOpenedReceipt(selected: string, requestId?: string) {
    receiptScope = undefined;
    recoveredAdmission = undefined;
    rejectedPrompt = undefined;
    recoveryPending = false;
    recoveryError = "";
    recoverAfterHistory = false;
    missingRecoveredHistory = false;
    const receipts = savedCodeReceipts().filter(receipt =>
      receipt.project === project && receipt.worktree === worktree &&
      (receipt.session === selected || (requestId === receipt.requestId && !receipt.session))
    );
    const scope = receipts.find(receipt => receipt.requestId === requestId) ?? receipts.at(-1);
    if (scope) {
      receiptScope = scope;
      recoverAfterHistory = true;
    }
  }

  function timelineKey() {
    return workspace?.classification && session
      ? JSON.stringify([project, worktree, workspace.classification, session])
      : undefined;
  }

  /** The open conversation's authorized transcript, kept in Chat's shared owner-connection memory. */
  function cacheTimeline(data: SessionHistory) {
    const classification = workspace?.classification;
    if (!repositoryMode || !classification || !session || !isConnected()) return;
    rememberCodeConversation({ project, worktree, session, classification },
      { entries: $state.snapshot(data.entries), older: data.older, headId: data.headId,
        fileRewind: data.fileRewind && { ...data.fileRewind } } satisfies OpenedTimeline);
  }

  function forgetTimeline() {
    const classification = workspace?.classification;
    if (classification && session) forgetCodeConversation({ project, worktree, session, classification });
  }

  /** Saved owner questions are read beside the turn socket, so selecting another conversation never waits on them. */
  function loadCodeQuestions() {
    readingQuestions?.abort();
    queueVerifiedScope = undefined;
    if (!repositoryMode || !session || !connected) return;
    const controller = new AbortController();
    readingQuestions = controller;
    const scope = { project, worktree, session };
    const key = timelineKey();
    const current = () => !controller.signal.aborted && readingQuestions === controller && connected &&
      scope.project === project && scope.worktree === worktree && scope.session === session && key === timelineKey();
    return listCodeQuestions<Question>(scope, controller.signal).then(forms => {
      if (!current()) return;
      for (const form of forms) if (!form.live) showQuestion(form);
      queueVerifiedScope = key;
    }).catch(error => {
      if (!current()) return;
      problem = error instanceof Error ? error.message : "The saved questions could not be loaded.";
    }).finally(() => {
      if (readingQuestions === controller) readingQuestions = undefined;
    });
  }

  function afterOpenedHistory() {
    rememberActiveCodeLocation();
    if (pending || !active) return;
    if (recoverAfterHistory && receiptScope) {
      recoverAfterHistory = false;
      recoveryPending = true;
      attachQuestion();
    } else loadCodeQuestions();
  }

  function loadOpenedHistory() {
    openingHistory?.abort();
    verifiedHistory = false;
    readingQuestions?.abort();
    const classification = workspace?.classification;
    const scope = { project, worktree, session, classification };
    const controller = new AbortController();
    openingHistory = controller;
    const current = () => !controller.signal.aborted && openingHistory === controller &&
      scope.project === project && scope.worktree === worktree && scope.session === session &&
      classification === workspace?.classification && connected && isConnected();
    // Always reopen through the owner connection: it re-checks authorization and brings the latest turn.
    const open = () => void openCodeConversation<SessionHistory>(scope, controller.signal).then(history => {
      if (!current()) return;
      if (!Array.isArray(history.entries)) throw Error("The Code session history could not be read.");
      applySessionHistory(history);
      afterOpenedHistory();
    }).catch(error => {
      if (!current()) return;
      if (classification) forgetCodeConversation({ project: scope.project, worktree: scope.worktree, session: scope.session, classification });
      entries = [];
      olderHistory = undefined;
      historyHead = undefined;
      timelineCursor = undefined;
      selection = undefined;
      historyProblem = error instanceof Error ? error.message : "The Code session could not be opened.";
    }).finally(() => {
      if (openingHistory === controller) openingHistory = undefined;
    });
    selectCodeConversation<OpenedTimeline>(scope, opened => {
      entries = structuredClone(opened.entries);
      olderHistory = opened.older;
      historyHead = opened.preview ? undefined : opened.headId;
      fileRewind = opened.fileRewind;
      timelineCursor = fileRewind?.fileCursor ?? undefined;
      scrollTranscript();
      open();
    }, open);
  }

  function openSavedWorkspace(entry: Workspace, selected: string, requestId?: string) {
    if (workspace && project === entry.project && worktree === entry.worktree &&
      workspace.classification === entry.classification && session === selected) return;
    openWorkspace(entry);
    session = selected;
    restoreDraft();
    selectOpenedReceipt(selected, requestId);
    rememberActiveCodeLocation();
    loadOpenedHistory();
  }

  async function reopenCodeLocation() {
    if (!active || !connected || workspace || pending || openingPrompt.trim() || reopening) return;
    const saved = savedCodeLocation();
    const view = viewId;
    // Only the load-time starter reopens; open tabs restore their own sessions.
    if (!saved || !view || !allowsCodeLocationReopen(view)) return;
    const controller = new AbortController();
    reopening = controller;
    try {
      const selected = saved.session ?? (saved.requestId
        ? await codeFirstTurnSession({ project: saved.project, worktree: saved.worktree, requestId: saved.requestId }, controller.signal)
        : undefined);
      if (!selected) return;
      const sessions = await codeSessionHistory.read(controller.signal);
      const exact = sessions.find(entry =>
        entry.session === selected && entry.project === saved.project && entry.worktree === saved.worktree
      );
      if (exact && !controller.signal.aborted && active && connected &&
        !workspace && !pending && !openingPrompt.trim() && allowsCodeLocationReopen(view) &&
        !selectOpenCodeSession(exact, view)) {
        openSavedWorkspace(exact, selected, saved.requestId);
      }
    } catch { /* Keep the locator for the next authorized connection. */ }
    finally {
      if (reopening === controller) reopening = undefined;
    }
  }

  function rememberActiveCodeLocation() {
    if (repositoryMode && workspace && session) {
      rememberCodeLocation({ project, worktree, session, requestId: receiptScope?.requestId });
    }
  }

  function displayReceipt(lastTurn: LastTurn) {
    // Recovery reads both the admission and history. Keep the gateway's specific
    // live failure while those reads return a summary or the preceding turn.
    if (!recoveryPending || !editReceipt?.feedback) {
      editReceipt = {
        text: turnMessages[lastTurn.outcome],
        snapshot: lastTurn.snapshot,
        feedback: lastTurn.outcome === "failed" || lastTurn.outcome === "interrupted" ? "alert"
          : lastTurn.outcome === "stopped" ? "status" : undefined,
      };
    }
    if (lastTurn.snapshot) snapshot = lastTurn.snapshot;
  }

  function clearReceipt() {
    if (receiptScope) forgetCodeReceipt(receiptScope.requestId);
    receiptScope = undefined;
    question = undefined;
    nextQuestions = [];
    recoveredAdmission = undefined;
    rejectedPrompt = undefined;
    rememberActiveCodeLocation();
  }

  function confirmAction(title: string, apply: () => void) {
    if (repositoryMode) confirmation = { title, apply };
    else if (confirm(title)) apply();
  }

  function focusComposer() {
    void tick().then(() => { if (active) composer?.focus(); });
  }

  function draftKey() {
    return `${project}:${worktree}:${session}`;
  }

  function closeMention() {
    clearTimeout(mentionTimer);
    mentionRequest?.abort();
    mention = undefined;
    mentionFiles = [];
    mentionSearch = "";
    mentionScope = "";
    mentionIndex = 0;
  }

  $effect(() => {
    if (mentionScope && (mentionScope !== draftKey() || !active || !connected)) closeMention();
  });
  $effect(() => () => {
    clearTimeout(mentionTimer);
    mentionRequest?.abort();
  });

  function updateMention(input: HTMLTextAreaElement) {
    if (!repositoryMode || !session || !connected || input.selectionStart !== input.selectionEnd) {
      closeMention();
      return;
    }
    const next = checkoutMention(input.value, input.selectionStart, !!mention);
    if (!next) {
      closeMention();
      return;
    }
    const scope = draftKey();
    const prefix = checkoutMentionQuery(next.query).path;
    const sessionQuery = next.query;
    const search = JSON.stringify([scope, prefix, sessionQuery]);
    if (search === mentionSearch) {
      mention = next;
      return;
    }
    closeMention();
    mention = next;
    mentionScope = scope;
    mentionSearch = search;
    const controller = new AbortController();
    mentionRequest = controller;
    const identity = { project, worktree, session };
    mentionTimer = setTimeout(async () => {
      try {
        const files = await listCodeCheckoutMentions(identity, prefix, sessionQuery, controller.signal);
        if (!controller.signal.aborted && scope === draftKey()) {
          if (!files.length) closeMention();
          else {
            mentionFiles = files;
            mentionIndex = 0;
          }
        }
      } catch {
        if (!controller.signal.aborted && scope === draftKey()) closeMention();
      }
    }, 150);
  }

  async function selectMention(candidate: CodeMention) {
    if (!mention || !composer || mentionScope !== draftKey()) return;
    const input = composer;
    const current = checkoutMention(input.value, input.selectionStart, !!mention);
    if (!current || current.start !== mention.start || current.query !== mention.query) return;
    const { start, end, query } = current;
    try {
      let label: string;
      if (candidate.kind === "session" || candidate.kind === "skill") {
        const controller = mentionRequest;
        if (!controller) return;
        const scope = mentionScope;
        const text = input.value;
        const results = await listCodeCheckoutMentions(
          { project, worktree, session }, "", "", controller.signal,
          candidate.kind === "session" ? { sessionTarget: candidate.session } :
            { skillTarget: { id: candidate.id, revision: candidate.revision } },
        );
        if (controller.signal.aborted || scope !== draftKey() || input !== composer ||
          input.value !== text || input.selectionStart !== end) return;
        if (candidate.kind === "session") {
          if (!results.some((item) => item.kind === "session" && item.session === candidate.session)) {
            closeMention();
            throw Error("The referenced Code session is unavailable.");
          }
          label = codeSessionMention(candidate.session);
        } else {
          if (!results.some((item) => item.kind === "skill" && item.id === candidate.id && item.revision === candidate.revision)) {
            closeMention();
            throw Error("The selected skill is unavailable. Select it again.");
          }
          const chosen = { id: candidate.id, revision: candidate.revision };
          label = "@" + candidate.id;
          const nextText = text.slice(0, start) + label + " " + text.slice(end);
          const selected = promptSkills.some(({ id }) => id === chosen.id)
            ? promptSkills.map((skill) => skill.id === chosen.id ? chosen : skill)
            : [...promptSkills, chosen];
          const retained = mentionedSkills(selected, nextText);
          if (retained.length > MAX_PROMPT_SKILLS) {
            throw Error("Remove a selected skill before choosing another.");
          }
          promptSkills = retained;
        }
      } else if (candidate.kind === "agent") {
        label = "@" + candidate.id;
      } else {
        const reference = checkoutMentionReference(candidate.path, query);
        if (!reference) return;
        const next = parseCheckoutFileReferences([...checkoutFiles, reference]);
        if (next.length + draftImages.length + reviewComments.length > MAX_CHAT_ATTACHMENTS) throw Error("Attach up to 16 items.");
        checkoutFiles = next;
        const file = checkoutFileLabel(reference);
        label = /\s/.test(file) ? '@"' + file + '"' : "@" + file;
      }
      checkoutFileProblem = "";
      const replacement = label + " ";
      prompt = input.value.slice(0, start) + replacement + input.value.slice(end);
      keepMentionedSkills(prompt);
      closeMention();
      void tick().then(() => {
        if (input !== composer) return;
        input.focus();
        input.setSelectionRange(start + replacement.length, start + replacement.length);
      });
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return;
      checkoutFileProblem = error instanceof Error ? error.message : "The reference is unavailable.";
    }
  }

  function composerKey(event: KeyboardEvent) {
    if (!repositoryMode || event.isComposing) return;
    if (cycleSelection(event)) return;
    if (event.key === "!" && !event.repeat && !event.ctrlKey && !event.metaKey &&
      !event.altKey && !prompt && !mention && !attachment && !draftImages.length &&
      !checkoutFiles.length && !reviewComments.length && !promptSkills.length && canSubmitShell()) {
      event.preventDefault();
      shellProblem = "";
      shellDraft = { scope: draftKey(), text: "", clipboard: false };
      focusComposer();
      return;
    }
    if (mention && mentionScope === draftKey()) {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeMention();
        return;
      }
      if (mentionFiles.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        mentionIndex = (mentionIndex + direction + mentionFiles.length) % mentionFiles.length;
        document.getElementById(mentionListId + "-" + mentionIndex)?.scrollIntoView({ block: "nearest" });
        return;
      }
      if (!event.shiftKey && (event.key === "Enter" || (event.key === "Tab" && mentionFiles.length))) {
        event.preventDefault();
        if (mentionFiles.length) void selectMention(mentionFiles[mentionIndex]);
        return;
      }
    }
  }

  function openModelPicker(event: KeyboardEvent) {
    if (event.key !== "'" || event.altKey || event.shiftKey || event.repeat ||
      event.isComposing || event.defaultPrevented || !repositoryMode || !active ||
      !workspace || !session || !connected || !selection || pending || recoveryPending ||
      reviewingHistory || currentSession?.archived || mention ||
      (event.target instanceof Element && event.target.closest('[role="dialog"]'))) return;
    const apple = /Mac|iPhone|iPad/.test(navigator.platform);
    if (apple ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    // The shared status bar supplies the open session's model control.
    if (codeStatus && statusBar?.openModels) {
      event.preventDefault();
      statusBar.openModels();
      return;
    }
    if (!modelPicker) return;
    modelPicker.focus();
    if (document.activeElement !== modelPicker) return;
    event.preventDefault();
    try {
      if (selection.models?.length) modelPicker.showPicker?.();
    } catch {
      // Engines that cannot open the datalist on a shortcut leave it focused.
    }
  }

  function cycleSelection(event: KeyboardEvent): boolean {
    if (!active || !workspace || !session || !connected || !selection || pending ||
      recoveryPending || reviewingHistory || currentSession?.archived || mention ||
      event.defaultPrevented || event.repeat || event.altKey) return false;

    const apple = /Mac|iPhone|iPad/.test(navigator.platform);
    const mod = apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
    const step = event.shiftKey ? -1 : 1;
    let field: "model" | "agent";
    let choices: string[];
    let selected: string | undefined;
    let direction = step;
    if (event.key === "F2" && !event.ctrlKey && !event.metaKey) {
      field = "model";
      const approved = new Set(selection.models);
      choices = recentModelReferences().filter((reference) => approved.has(reference));
      selected = selection.model?.split("#", 1)[0];
    } else if (mod && (event.key === "." || event.shiftKey && event.key === ">" && event.code === "Period")) {
      field = "agent";
      choices = (selection.agents ?? []).map(({ id }) => id);
      selected = selection.agent;
    } else if (mod && event.shiftKey && event.key.toLowerCase() === "d" && isNativeApp()) {
      // Web browsers reserve this chord for bookmarking all tabs.
      field = "model";
      selected = selection.model;
      const base = selected?.split("#", 1)[0];
      if (!base) return false;
      choices = (selection.models ?? []).filter((reference) =>
        reference === base || reference.startsWith(base + "#")
      );
      direction = 1;
    } else return false;

    const options = [...new Set(choices)];
    if (!options.length) return false;
    const index = selected === undefined ? -1 : options.indexOf(selected);
    const next = index < 0
      ? options[direction === 1 ? 0 : options.length - 1]
      : options[(index + direction + options.length) % options.length];
    if (next === selected || !switchSelection(field, next)) return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  function canSubmitShell() {
    return repositoryMode && active && connected && !!workspace && !!session &&
      !currentSession?.archived && !pending && !recoveryPending && !retryPrompt &&
      !reviewingHistory && !stagedRevert && !readingImages && !queueBusy &&
      queueReady && !queueLength && !queueProblem && !draftQueueId && !editingQueue;
  }

  function exitShell() {
    shellDraft = undefined;
    shellProblem = "";
    focusComposer();
  }

  function submitShell() {
    const draft = shellDraft;
    if (!draft || draft.scope !== draftKey() || !canSubmitShell()) return;
    const text = draft.text;
    if (!text.trim()) return;
    // One line of terminal input. The carriage return is the existing PTY submit gesture.
    if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
      new TextEncoder().encode(text + "\r").length > 16_384) {
      shellProblem = "Enter one line of terminal input, up to 16 KiB.";
      return;
    }
    terminalLaunchId++;
    shellLaunch = {
      id: terminalLaunchId, scope: draft.scope, input: text + "\r",
      ...(draft.clipboard && { clipboard: true }),
    };
    shellDraft = undefined;
    shellProblem = "";
    terminalSession = session;
    terminalOpen = true;
  }

  function shellLaunchCurrent(id: number, scope: string) {
    return id === terminalLaunchId && scope === draftKey() && terminalOpen &&
      active && connected && canSubmitShell();
  }

  function takeShellInput(id: number) {
    const launch = shellLaunch;
    if (!launch || launch.id !== id) return;
    shellLaunch = undefined;
    if (!shellLaunchCurrent(launch.id, launch.scope)) return;
    return {
      input: launch.input,
      clipboard: launch.clipboard,
      current: () => shellLaunchCurrent(launch.id, launch.scope),
    };
  }

  $effect(() => {
    const scope = draftKey();
    if (!active || !connected || shellDraft && shellDraft.scope !== scope) {
      shellDraft = undefined;
      shellProblem = "";
    }
    if (shellLaunch && (!active || !connected || !terminalOpen || shellLaunch.scope !== scope)) {
      shellLaunch = undefined;
    }
  });

  function saveDraft() {
    if (!repositoryMode || !workspace) return;
    const key = draftKey();
    if (prompt || attachment || checkoutFiles.length || draftImages.length || reviewComments.length) {
      drafts.set(key, {
        text: prompt, pasted: pastedPrompt, attachment, checkoutFiles, promptSkills: mentionedSkills(promptSkills, prompt), images: draftImages, reviewComments,
        queueId: draftQueueId, queueValue: draftQueueValue, mode, model, directory,
      });
    } else drafts.delete(key);
  }

  function restoreDraft() {
    if (!repositoryMode) return;
    const draft = drafts.get(draftKey());
    prompt = draft?.text ?? "";
    pastedPrompt = draft?.pasted ?? false;
    attachment = draft?.attachment;
    checkoutFiles = draft?.checkoutFiles ?? [];
    promptSkills = mentionedSkills(draft?.promptSkills ?? [], prompt);
    draftImages = draft?.images ?? [];
    reviewComments = draft?.reviewComments ?? [];
    reviewPreview = [];
    checkoutFileProblem = "";
    draftQueueId = draft?.queueId;
    draftQueueValue = draft?.queueValue;
    mode = draft?.mode ?? "";
    if (draft) {
      if (!session) model = draft.model;
      directory = draft.directory;
    }
  }

  function openWorkspace(entry: Workspace) {
    saveDraft();
    workspace = entry;
    project = entry.project;
    worktree = entry.worktree;
    checkoutChanged();
    prompt = "";
    pastedPrompt = false;
    attachment = undefined;
    checkoutFiles = [];
    promptSkills = [];
    draftImages = [];
    reviewComments = [];
    checkoutFileProblem = "";
    draftQueueId = undefined;
    draftQueueValue = undefined;
    queue = [];
    path = "";
    from = repositoryMode ? undefined : 1;
    to = repositoryMode ? undefined : 50;
    command = "";
    argumentsJson = "{}";
    directory = "";
    sessionsOpen = false;
    toolsOpen = false;
    worktreesOpen = false;
    selectedWorktree = "";
    worktreeName = "";
    worktreeBranch = "";
    worktrees = [];
    worktreeBranches = [];
    worktreeReview = undefined;
    terminalOpen = false;
    focusComposer();
  }

  function openWorktree(target: string) {
    if (!workspace || target === workspace.worktree) return;
    openWorkspace({ ...workspace, worktree: target });
    loadSessions();
  }

  function selectWorktrees() {
    worktreesOpen = !worktreesOpen;
    if (worktreesOpen) request("code_worktree", { operation: "list" });
  }

  function createWorktree() {
    if (!worktreeName.trim() || !worktreeBranch.trim()) return;
    request("code_worktree", { operation: "create", target: worktreeName.trim(), branch: worktreeBranch.trim() });
  }

  function resetSessionPages() {
    sessionPages = {};
    sessionPageCursor = undefined;
    sessionPageRequest = undefined;
  }

  function sessionPageRequestFor(cursor?: string, search = searchedQuery): Request {
    sessionPageRequest = { project, worktree, cursor };
    if (search) {
      catalogRows = [];
      return { action: "code_sessions", limit: sessionPageLimit,
        ...(cursor ? { cursor } : { search, includeArchived }) };
    }
    // A cursor carries its page's query, archive filter and order.
    return baseRequest("sessions", cursor
      ? { cursor, limit: sessionPageLimit }
      : { includeArchived, limit: sessionPageLimit });
  }

  function loadSessions(cursor?: string, search = searchedQuery) {
    if (!repositoryMode) {
      request("sessions");
      return;
    }
    if (!connected || pending) return;
    dispatch(sessionPageRequestFor(cursor, search));
  }

  function openSession(id: string) {
    if (pending || !connected || queueBusy || id && id === session) return;
    openingHistory?.abort();
    saveDraft();
    if (session !== id) {
      fileRewind = undefined;
      verifiedHistory = false;
      progress = emptyChatProgress();
      question = undefined;
      nextQuestions = [];
      selection = undefined;
      launchedModel = "";
      if (repositoryMode) model = "";
      agent = "";
    }
    terminalSession = id;
    session = id;
    restoreDraft();
    response = "";
    usage = "";
    snapshot = "";
    queue = [];
    retryPrompt = undefined;
    editReceipt = undefined;
    recoveredTurn = false;
    entries = [];
    timelineCursor = undefined;
    historyHead = undefined;
    stagedRevert = undefined;
    stageBoundary = undefined;
    sessionActivity = undefined;
    followTranscript = true;
    sessionsOpen = false;
    if (repositoryMode) {
      selectOpenedReceipt(id);
      rememberActiveCodeLocation();
      if (session) loadOpenedHistory();
    } else if (session) request("history");
    focusComposer();
  }

  function showQuestion(next: Question) {
    if (question && question.nonce !== next.nonce) {
      if (next.live && !question.live) {
        nextQuestions.unshift(question);
      } else {
        if (!nextQuestions.some((item) => item.nonce === next.nonce)) nextQuestions.push(next);
        return;
      }
    }
    if (question?.nonce !== next.nonce) {
      questionAnswers = next.form.fields.map(() => ({ choices: [], custom: "", clipboard: false }));
    }
    question = next;
    submittingAnswer = false;
    void tick().then(() => {
      if (active) questionForm?.querySelector<HTMLInputElement>("input")?.focus();
    });
  }

  function replyToQuestion(skip: boolean) {
    if (!question || !connected || stopping || submittingAnswer || (!skip && !answersReady)) return;
    if (pending && (!question.live || pending.action !== "run")) return;
    const { project, worktree, session, requestId, fields } = question.form;
    const answer = skip ? null : questionAnswers.map((field, index) => {
      const custom = field.custom.trim();
      if (!custom) return field.choices;
      return fields[index].multiSelect ? [...new Set([...field.choices, custom])] : [custom];
    });
    focusAfterAnswer = !!questionForm?.contains(document.activeElement);
    submittingAnswer = true;
    question.error = undefined;
    const request = {
      action: "code_question_reply", project, worktree, session, requestId,
      nonce: question.nonce, answer,
      clipboard: !skip && questionAnswers.some((field) => field.custom.trim() && field.clipboard),
    };
    if (pending) transmit({ topic: "chat", type: "coding", request });
    else dispatch(request);
  }

  function chooseAnswer(index: number, value: string, multiple: boolean, checked: boolean) {
    const field = questionAnswers[index];
    if (multiple) {
      field.choices = checked ? [...field.choices, value] : field.choices.filter((choice) => choice !== value);
    } else {
      field.choices = [value];
      field.custom = "";
      field.clipboard = false;
    }
  }

  function dispatchPrompt(submission: PromptSubmission, queueId?: string) {
    if (!connected || pending || recoveryPending) return;
    queuedRunId = queueId;
    recoveredTurn = false;
    transitionStatus = "";
    pendingPrompt = submission;
    attachmentRejected = false;
    if (!repositoryMode) {
      dispatch(submission.request);
      return;
    }
    receiptScope = {
      project,
      worktree,
      session: session || undefined,
      requestId: queueId ?? crypto.randomUUID(),
    };
    saveCodeReceipt(receiptScope);
    rememberCodeLocation(receiptScope);
    const { imagePreviews: _previews, ...request } = submission.request;
    dispatch({ ...request, requestId: receiptScope.requestId, queuedPromptId: queueId });
  }

  const continueMessageDisabled = $derived(!connected || !!pending || recoveryPending || reviewingHistory ||
    queueBusy || queueLength > 0 || editingQueue || !!stagedRevert || !!currentSession?.archived ||
    !!retryPrompt || !session || !!transitionProblem);

  function continueSavedMessage(message: { messageId?: string }) {
    const entry = entries.at(-1);
    if (continueMessageDisabled || entry?.role !== "user" || !message.messageId ||
      entry.messageId !== message.messageId) return;
    dispatchPrompt({
      request: baseRequest("run", { continueMessageId: message.messageId, mode: effectiveCodeMode }),
      text: entry.content,
    });
  }

  function retryOriginalPrompt() {
    if (!retryPrompt || pending || !connected) return;
    const submission = retryPrompt;
    retryPrompt = undefined;
    dispatchPrompt(submission);
  }

  const fileTabScope = $derived(repositoryMode && active && connected && session && !currentSession?.archived ? draftKey() : "");

  function clearFileTabs() {
    filePreviewRequest?.abort();
    clearTimeout(previewTimer);
    fileTabs = [];
    selectedFileTab = undefined;
    filePreview = undefined;
    filePreviewProblem = "";
  }

  $effect(() => {
    const scope = fileTabScope;
    if (scope) return clearFileTabs;
  });

  async function refreshFilePreview(tab: FileTab, initial: boolean) {
    const scope = fileTabScope;
    if (!scope) return;
    const identity = { project, worktree, session };
    filePreviewRequest?.abort();
    clearTimeout(previewTimer);
    const controller = new AbortController();
    filePreviewRequest = controller;
    if (initial) {
      filePreview = undefined;
      filePreviewProblem = "";
    }
    try {
      const content = await readCodeFileTab(identity, { path: tab.path, start: tab.start, end: tab.end },
        AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
      if (controller.signal.aborted || fileTabScope !== scope || selectedFileTab !== tab.id) return;
      if (content !== filePreview) clearPreviewSelection();
      filePreview = content;
      previewTimer = setTimeout(() => void refreshFilePreview(tab, false), 15_000);
    } catch (error) {
      if (controller.signal.aborted || fileTabScope !== scope || selectedFileTab !== tab.id) return;
      clearFileTabs();
      filePreviewProblem = error instanceof Error ? error.message : "The file preview is unavailable.";
    }
  }

  function selectFileTab(id: string) {
    const tab = fileTabs.find((item) => item.id === id);
    if (!tab) return;
    selectedFileTab = id;
    void refreshFilePreview(tab, true);
  }

  function previewFile() {
    if (!repositoryMode || !session) {
      request("preview", { path, start: from, end: to });
      return;
    }
    if (!fileTabScope || !path) return;
    const existing = fileTabs.find((tab) => tab.path === path);
    if (!existing && fileTabs.length >= 16) {
      filePreviewProblem = "Close a file before opening another.";
      return;
    }
    const tab = { id: existing?.id ?? crypto.randomUUID(), path, start: from, end: to };
    fileTabs = existing ? fileTabs.map((item) => item.id === tab.id ? tab : item) : [...fileTabs, tab];
    selectFileTab(tab.id);
  }

  function closeFileTab(id: string) {
    const index = fileTabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    fileTabs = fileTabs.filter((tab) => tab.id !== id);
    if (selectedFileTab !== id) return;
    const next = fileTabs[index] ?? fileTabs.at(-1);
    if (next) selectFileTab(next.id);
    else clearFileTabs();
  }

  function closeHistorySearch() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    if (revealingMessage) pageRequest?.abort();
    historySearching = false;
    findingHistory = false;
  }

  const historyScope = $derived(active && connected && session && !currentSession?.archived ? draftKey() : "");
  $effect(() => {
    const identity = historyScope;
    return () => {
      if (!identity) return;
      pageRequest?.abort();
      closeHistorySearch();
      historyLoading = false;
      olderHistory = undefined;
      historyProblem = "";
    };
  });
  $effect(() => () => {
    pageRequest?.abort();
    closeHistorySearch();
  });

  function rebaseTranscript(page: CodeTranscriptPage<Entry>) {
    entries = page.entries;
    historyHead = page.headId;
    olderHistory = page.older;
    if (timelineCursor !== fileRewind?.fileCursor && !entries.some(({ messageId }) => messageId === timelineCursor)) timelineCursor = undefined;
  }

  async function loadOlderTranscript(target?: string) {
    if (!olderHistory || historyLoading || !historyScope) return;
    const scope = { project, worktree, session };
    const key = historyScope;
    const controller = new AbortController();
    pageRequest = controller;
    historyLoading = true;
    historyProblem = "";
    try {
      let rebases = 0;
      while (!controller.signal.aborted && historyScope === key) {
        const before: string | undefined = olderHistory;
        if (!before || (target && entries.some(({ messageId }) => messageId === target))) break;
        const expected: string | null = historyHead ?? null;
        const page: CodeTranscriptPage<Entry> & { changed?: true } = await readOlderCodeTranscript<Entry>(scope, before, expected, controller.signal);
        if (controller.signal.aborted || historyScope !== key) break;
        if ((historyHead ?? null) !== expected || olderHistory !== before || page.changed) {
          if (page.changed && (historyHead ?? null) === expected && olderHistory === before) {
            rebaseTranscript(page);
          }
          if (++rebases >= 3) throw Error("The transcript is updating. Try again.");
          continue;
        }
        if (!Array.isArray(page.entries) || page.older === before || (page.headId ?? null) !== expected) {
          throw Error("The transcript page is unavailable.");
        }
        const first = transcript?.querySelector<HTMLElement>("[data-code-message]");
        const top = first?.getBoundingClientRect().top;
        followTranscript = false;
        const retained = new Set(entries.map(({ messageId }) => messageId));
        const older = page.entries.filter(({ messageId }) => {
          if (!messageId || retained.has(messageId)) return false;
          retained.add(messageId);
          return true;
        });
        entries = [...older, ...entries];
        olderHistory = page.older;
        await tick();
        if (transcript && first?.isConnected && top !== undefined && !target) {
          transcript.scrollTop += first.getBoundingClientRect().top - top;
        }
        if (!target) break;
      }
    } catch (error) {
      if (!controller.signal.aborted && historyScope === key) {
        historyProblem = error instanceof Error ? error.message : "Could not read the transcript.";
      }
    } finally {
      if (pageRequest === controller) historyLoading = false;
    }
  }

  function searchHistory() {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    historyMatches = [];
    historyProblem = "";
    historySearching = true;
    const key = historyScope;
    const scope = { project, worktree, session };
    const query = historyQuery;
    const controller = new AbortController();
    searchRequest = controller;
    searchTimer = setTimeout(async () => {
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const expected: string | null = historyHead ?? null;
          const results = await findCodePrompts<Entry>(scope, query, expected, controller.signal);
          if (controller.signal.aborted || key !== historyScope) return;
          if ((historyHead ?? null) !== expected) continue;
          if ("changed" in results) {
            rebaseTranscript(results);
            continue;
          }
          if ((results.headId ?? null) !== expected) continue;
          historyMatches = results.matches;
          return;
        }
        throw Error("The transcript is updating. Try again.");
      } catch (error) {
        if (!controller.signal.aborted && key === historyScope) {
          historyProblem = error instanceof Error ? error.message : "Could not search the transcript.";
        }
      } finally {
        if (searchRequest === controller) historySearching = false;
      }
    }, 150);
  }

  function openHistorySearch() {
    if (!session || currentSession?.archived) return;
    findingHistory = true;
    historyQuery = "";
    searchHistory();
    void tick().then(() => historySearchField?.focus());
  }

  async function revealHistoryMessage(id: string) {
    if (historyLoading) return;
    const key = historyScope;
    if (!key) return;
    const controller = new AbortController();
    searchRequest?.abort();
    searchRequest = controller;
    const expected = historyHead ?? null;
    try {
      const verified = await findCodePrompts<Entry>(
        { project, worktree, session }, historyQuery, expected, controller.signal,
      );
      if (controller.signal.aborted || key !== historyScope) return;
      if ((historyHead ?? null) !== expected || "changed" in verified) {
        if ((historyHead ?? null) === expected && "changed" in verified) rebaseTranscript(verified);
        searchHistory();
        return;
      }
      if (!verified.matches.some((match) => match.id === id)) {
        historyMatches = verified.matches;
        historyProblem = "The message is no longer available.";
        return;
      }
      revealingMessage = true;
      await loadOlderTranscript(id);
    } catch (error) {
      if (!controller.signal.aborted && historyScope === key) {
        historyProblem = error instanceof Error ? error.message : "Could not open the message.";
      }
      return;
    } finally {
      revealingMessage = false;
    }
    if (!findingHistory || key !== historyScope) return;
    if (!entries.some(({ messageId }) => messageId === id)) {
      historyProblem ||= "The message is no longer available.";
      return;
    }
    closeHistorySearch();
    timelineCursor = undefined;
    followTranscript = false;
    await tick();
    if (key !== historyScope) return;
    const message = transcript?.querySelector<HTMLElement>(`[data-code-message="${CSS.escape(id)}"]`);
    message?.focus({ preventScroll: true });
    message?.scrollIntoView({ block: "nearest" });
  }

  function scrollTranscript() {
    if (!followTranscript) return;
    void tick().then(() => {
      if (followTranscript && transcript) transcript.scrollTop = transcript.scrollHeight;
    });
  }

  function scrollToTimelinePosition() {
    followTranscript = true;
    if (transcript) transcript.scrollTop = transcript.scrollHeight;
  }

  function requestFileRewind(messageId: string | undefined, enabled?: boolean) {
    if (navigationDisabled || !fileRewind) return;
    if (messageId ? !entries.some(entry => entry.messageId === messageId) : enabled === undefined || entries.length) return;
    fileNavigationFocus = document.activeElement instanceof HTMLButtonElement ? document.activeElement : undefined;
    request("session.fileRewind", { messageId: messageId ?? null, headId: historyHead ?? null, cursor: fileRewind.fileCursor, enabled });
  }

  function resumeAt(entry: Entry) {
    if (resumeDisabled || !reviewingHistory || !entry.messageId || timelineCursor !== entry.messageId ||
      entry.compaction || entry.toolProgress || entry.reviewRedirected) return;
    stageBoundary = entry;
    stageFiles = stagedRevert?.files ?? true;
  }

  function displayStagedRevert(value: StagedRevert | undefined) {
    if (value?.messageId !== stagedRevert?.messageId) {
      if (value) timelineCursor = value.messageId;
      else if (timelineCursor === stagedRevert?.messageId) timelineCursor = undefined;
    }
    stagedRevert = value;
  }

  function applySessionHistory(data: SessionHistory) {
    const { entries: saved, older, lastTurn, headId, staged, selection: savedSelection, activity } = data;
    historyProblem = "";
    if (savedSelection) {
      selection = savedSelection;
      // The open session's saved choice is what its next turn uses; empty means the project default.
      model = savedSelection.model ?? "";
      agent = savedSelection.agent ?? "";
      // Shown as status: an alert here would be treated as a failed history load.
      if (savedSelection.problem) guidanceStatus = savedSelection.problem;
    }
    if (lastTurn && !recoveredAdmission?.receipt &&
      (lastTurn.snapshot || lastTurn.outcome !== "completed" || recoveryPending)) {
      displayReceipt(lastTurn);
    }
    historyHead = headId ?? saved.at(-1)?.messageId;
    displayStagedRevert(staged);
    fileRewind = data.fileRewind;
    verifiedHistory = true;
    if (!staged && fileRewind?.enabled) timelineCursor = fileRewind.fileCursor ?? undefined;
    sessionActivity = activity;
    if (focusAfterRevert) {
      focusAfterRevert = false;
      focusComposer();
    }
    const previous = saved[0]?.messageId
      ? entries.findIndex(({ messageId }) => messageId === saved[0].messageId)
      : -1;
    if (previous > 0) entries = [...entries.slice(0, previous), ...saved];
    else {
      olderHistory = older;
      if (refreshBoundaries && saved.length === entries.length &&
        saved.every((entry, index) => entry.role === entries[index].role && entry.content === entries[index].content)) {
        entries = entries.map((entry, index) => ({ ...entry, ...saved[index] }));
      } else {
        entries = saved;
        scrollTranscript();
      }
    }
    const boundary = staged?.messageId ?? fileRewind?.fileCursor;
    if (boundary && olderHistory && !entries.some(({ messageId }) => messageId === boundary)) {
      void loadOlderTranscript(boundary);
    }
    cacheTimeline(data);
  }

  function appendEntry(entry: Entry) {
    entries = [...entries, entry];
    scrollTranscript();
  }

  function baseRequest(action: string, options: Record<string, unknown> = {}): Request {
    return { action, project, worktree, session: session || undefined,
      ...(repositoryMode && session && action === "history" && { view: "timeline" }),
      ...options };

  }
  function dispatch(request: Request) {
    if (!connected) { problem = "Gateway disconnected."; return; }
    if (pending) return;
    if (["run", "command", "compact", "resume", "session.resume", "session.revert.commit", "delete_session", "archive_session"].includes(request.action)) {
      openingHistory?.abort();
      forgetTimeline();
    }
    pending = request;
    if (repositoryMode) codeRouteId = crypto.randomUUID();
    rememberModelSelection = false;
    received = false;
    admitted = false;
    refreshBoundaries = false;
    turnOutcome = undefined;
    stopping = false;
    guidanceStatus = "";
    if (repositoryMode && (request.action === "run" || request.action === "command")) {
      editReceipt = undefined;
      response = "";
      progress = emptyChatProgress();
    }
    problem = "";
    transmit({
      topic: "chat",
      type: "coding",
      request: repositoryMode && request.action === "run" ? { ...request, ownerQuestionForms: true } : request,
      supportsOwnerQuestions: repositoryMode && request.action === "run" || undefined,
    });
  }
  function request(action: string, options: Record<string, unknown> = {}) {
    dispatch(baseRequest(action, options));
  }
  /** Save a changed model or agent on the open Code session; it applies from the next turn. */
  function switchSelection(field: "model" | "agent", picked?: string): boolean {
    if (!repositoryMode || !session || pending || !connected || !selection) return false;
    const value = (picked ?? (field === "model" ? model : agent)).trim();
    if (value === (selection[field] ?? "")) return false;
    request(field === "model" ? "session.switchModel" : "session.switchAgent", { [field]: value || null });
    rememberModelSelection = field === "model" && picked === undefined;
    return true;
  }
  function checkoutChanged() {
    fileRewind = undefined;
    verifiedHistory = false;
    queueVerifiedScope = undefined;
    openingHistory?.abort();
    session = "";
    historyProblem = "";
    catalogRows = undefined;
    question = undefined;
    nextQuestions = [];
    questionAnswers = [];
    progress = emptyChatProgress();
    selection = undefined;
    launchedModel = "";
    if (repositoryMode) {
      mode = "";
      model = "";
    }
    agent = "";
    sessions = [];
    sessionMetadata = {};
    sessionQuery = "";
    searchedQuery = "";
    includeArchived = false;
    resetSessionPages();
    snapshot = "";
    editReceipt = undefined;
    recoveryPending = false;
    recoverAfterHistory = false;
    receiptScope = undefined;
    recoveredAdmission = undefined;
    rejectedPrompt = undefined;
    recoveryError = "";
    recoveredTurn = false;
    missingRecoveredHistory = false;
    turnRevision = undefined;
    transitionProblem = "";
    transitionStatus = "";
    transitionPreview = undefined;
    retryPrompt = undefined;
    snapshots = [];
    files = [];
    availableCommands = [];
    checks = [];
    jobs = [];
    patch = undefined;
    response = "";
    usage = "";
    entries = [];
    timelineCursor = undefined;
    historyHead = undefined;
    stagedRevert = undefined;
    stageBoundary = undefined;
    sessionActivity = undefined;
    followTranscript = true;
  }
  async function loadCodeQueue(binding: CodeQueue) {
    if (!connected || codeQueue !== binding || queueLoading) return;
    queueLoading = true;
    try {
      await binding.store.refresh();
      if (codeQueue !== binding) return;
      queueReady = true;
    } catch {
      if (codeQueue !== binding) return;
      queueReady = false;
      drainAfterQueueOperation = false;
    } finally {
      if (codeQueue === binding) queueLoading = false;
    }
  }

  async function performQueueOperation(binding: CodeQueue, operate: () => Promise<unknown>) {
    queueOperations++;
    try {
      await operate();
      return true;
    } catch (error) {
      if (codeQueue === binding) {
        queueProblem = error instanceof Error ? error.message : "The prompt queue could not be updated.";
      }
      return false;
    } finally {
      queueOperations--;
    }
  }

  async function queuePrompt(value: CodeQueuedPrompt) {
    const binding = codeQueue;
    if (!binding || !queueReady || queueBusy || !session) return;
    const sentDraft = { text: prompt, pasted: pastedPrompt, attachment, checkoutFiles, promptSkills, images: draftImages, reviewComments };
    const sameRequest = JSON.stringify(draftQueueValue) === JSON.stringify(value);
    const queueId = sameRequest && draftQueueId ? draftQueueId : crypto.randomUUID();
    draftQueueId = queueId;
    draftQueueValue = value;
    queueProblem = "";
    if (await performQueueOperation(binding, () => binding.store.add(value, queueId))) {
      if (codeQueue === binding) {
        if (pausedQueueScope === timelineKey()) pausedQueueScope = undefined;
        if (prompt === sentDraft.text && pastedPrompt === sentDraft.pasted && attachment === sentDraft.attachment && checkoutFiles === sentDraft.checkoutFiles && promptSkills === sentDraft.promptSkills && draftImages === sentDraft.images && reviewComments === sentDraft.reviewComments) clearDraft();
        else {
          draftQueueId = undefined;
          draftQueueValue = undefined;
        }
      }
    }
    continueQueueAfterOperation();
  }

  async function acknowledgeQueueHead(requestId: string) {
    const scope = { project, worktree, session };
    // A recovered first admission can supply the session before its queue binding exists.
    await tick();
    const binding = codeQueue;
    if (binding && binding.scope.project === scope.project && binding.scope.worktree === scope.worktree &&
      binding.scope.session === scope.session) {
      await performQueueOperation(binding, async () => {
        if (!queueReady) await binding.store.refresh();
        if (binding.store.items[0]?.id === requestId) await binding.store.take(requestId);
      });
    }
    continueQueueAfterOperation();
  }

  function continueQueueAfterOperation() {
    if (!drainAfterQueueOperation || queueBusy || pending || editingQueue) return;
    const binding = codeQueue;
    if (queueSteered && binding) {
      queueSteered = false;
      void performQueueOperation(binding, () => binding.store.refresh()).then(() => {
        if (codeQueue === binding) continueQueueAfterOperation();
      });
      return;
    }
    drainAfterQueueOperation = false;
    if (canDispatchCodeQueue()) dispatchNextPrompt();
    else if (session && connected && !recoveryPending) refreshHistoryBoundaries();
  }

  function refreshHistoryBoundaries() {
    request("history");
    refreshBoundaries = true;
  }

  async function editQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>, change: PromptEdit) {
    const binding = codeQueue;
    if (!binding || !connected || queueBusy) throw Error("Reconnect to edit the queued prompt.");
    queueOperations++;
    try {
      await binding.store.edit(item, change);
      if (codeQueue === binding) {
        queueProblem = "";
        if (pausedQueueScope === timelineKey()) pausedQueueScope = undefined;
      }
    } catch (error) {
      if (codeQueue === binding && connected) await binding.store.refresh().catch(() => {});
      throw error;
    } finally {
      queueOperations--;
    }
  }

  async function changeQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>, operate: (binding: CodeQueue) => Promise<unknown>) {
    const binding = codeQueue;
    if (!binding || !connected || queueBusy || item.id === queuedRunId) throw Error("Reconnect to change the queued prompt.");
    queueOperations++;
    try {
      await operate(binding);
    } catch (error) {
      if (codeQueue === binding && connected) await binding.store.refresh().catch(() => {});
      throw error;
    } finally {
      queueOperations--;
    }
    continueQueueAfterOperation();
  }

  function moveQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>, neighbour: QueuedPrompt<CodeQueuedPrompt>) {
    return changeQueuedPrompt(item, (binding) => {
      const position = binding.store.items.findIndex(({ id }) => id === neighbour.id);
      if (position < 0 || neighbour.id === queuedRunId) throw Error("The queued prompt changed or is already being sent.");
      return binding.store.move(item, position);
    });
  }

  function cancelQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>) {
    return changeQueuedPrompt(item, (binding) => binding.store.cancel(item));
  }

  function restorableQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>) {
    const value = item.value;
    return !!codeQueue && !codeQueue.store.pendingWithdrawal && active && connected && !!session &&
      !draftQueueId && !shellDraft && !readingImages && item.id !== queuedRunId && value.project === project &&
      value.worktree === worktree && value.session === session && !!codeQueuedDraft(value);
  }

  type ReturnedQueueDraft = {
    text: string;
    attachment?: Attachment;
    checkoutFiles: CheckoutFileReference[];
    reviewComments: CodeReviewComment[];
    /** Full images from the gateway, or only a count from listed previews. */
    images: ImageContentBlock[] | number;
  };
  const cannotReturnQueueDraft = "The queued prompt cannot return to this draft.";

  /** What a listed entry returns, read through the shared projection. Listed images are previews only. */
  function projectedQueueDraft(value: CodeQueuedPrompt): ReturnedQueueDraft {
    const projection = codeQueuedDraft(value);
    if (!projection) throw Error(cannotReturnQueueDraft);
    const upload = restorableCodeTextUpload(projection.attachment);
    if (projection.attachment !== undefined && !upload) throw Error(cannotReturnQueueDraft);
    try {
      return {
        text: projection.text,
        ...(upload && { attachment: upload }),
        checkoutFiles: parseCheckoutFileReferences(projection.checkoutFiles),
        reviewComments: parseCodeReviewComments(projection.reviewComments),
        images: projection.imagePreviews?.length ?? projection.images?.length ?? 0,
      };
    } catch {
      throw Error(cannotReturnQueueDraft);
    }
  }

  /** Validate the gateway's returned draft before any of it reaches the composer. */
  function receivedQueueDraft(draft: QueueDraft | undefined, expected?: ReturnedQueueDraft) {
    if (typeof draft?.text !== "string" || typeof draft.clipboard !== "boolean") return;
    const upload = restorableCodeTextUpload(draft.attachment);
    if (draft.attachment !== undefined && !upload) return;
    let images: ImageContentBlock[] = [];
    if (draft.images !== undefined) {
      if (!Array.isArray(draft.images)) return;
      if (draft.images.length) {
        const blocks = parseChatContent(draft.images);
        if (!Array.isArray(blocks) || blocks.length !== draft.images.length ||
          !blocks.every((block) => block.type === "image")) return;
        images = blocks as ImageContentBlock[];
      }
    }
    let returned: ReturnedQueueDraft;
    try {
      returned = {
        text: draft.text,
        ...(upload && { attachment: upload }),
        checkoutFiles: parseCheckoutFileReferences(draft.checkoutFiles),
        reviewComments: parseCodeReviewComments(draft.reviewComments),
        images,
      };
    } catch {
      return;
    }
    // The withdrawal is bound to the listed version, so its content must match what was checked.
    if (expected && (expected.text !== returned.text || expected.images !== images.length ||
      expected.attachment?.name !== returned.attachment?.name ||
      JSON.stringify(expected.checkoutFiles) !== JSON.stringify(returned.checkoutFiles) ||
      JSON.stringify(expected.reviewComments) !== JSON.stringify(returned.reviewComments))) return;
    return { draft: returned, clipboard: draft.clipboard };
  }

  /** The composer after appending a returned draft, or an error when it cannot hold all of it. */
  function combinedQueueDraft(returned: ReturnedQueueDraft, tooLong: string) {
    const text = prompt && returned.text ? prompt + "\n\n" + returned.text : prompt || returned.text;
    const upload = returned.attachment ?? attachment;
    if (text.length > CODE_DRAFT_TEXT_CHARS || text.trim().length +
      (upload ? codeTextUploadSuffix(upload.name, upload.contents).length : 0) > CODE_PROMPT_CHARS) throw Error(tooLong);
    // The composer has a single upload slot.
    if (returned.attachment && attachment) throw Error(cannotReturnQueueDraft);
    let files: CheckoutFileReference[];
    let comments: CodeReviewComment[];
    try {
      files = parseCheckoutFileReferences([...$state.snapshot(checkoutFiles), ...returned.checkoutFiles]);
      comments = parseCodeReviewComments([...reviewComments, ...returned.reviewComments]);
    } catch {
      throw Error(cannotReturnQueueDraft);
    }
    const added = typeof returned.images === "number" ? returned.images : returned.images.length;
    const bytes = [...draftImages, ...(typeof returned.images === "number" ? [] : returned.images)]
      .reduce((total, image) => total + attachmentBytes(image), 0);
    if (files.length + draftImages.length + added + comments.length > MAX_CHAT_ATTACHMENTS || bytes > MAX_IMAGE_BYTES) {
      throw Error("Attach up to 16 items and 10 MB of images.");
    }
    return {
      text, files, comments,
      images: typeof returned.images === "number" ? draftImages : [...draftImages, ...returned.images],
    };
  }

  const liveQueueDrafts = new Map<string, { token: string; merged: boolean; release: () => void }>();
  let disposedQueueDrafts = false;

  function releaseQueueDraft(key: string) {
    liveQueueDrafts.get(key)?.release();
    liveQueueDrafts.delete(key);
  }

  onDestroy(() => {
    disposedQueueDrafts = true;
    for (const key of liveQueueDrafts.keys()) releaseQueueDraft(key);
  });

  async function reconcileQueueDraft(binding: CodeQueue, item?: QueuedPrompt<CodeQueuedPrompt>) {
    const key = queueDraftKey(binding.scope);
    const current = () => codeQueue === binding && active && connected && !draftQueueId && !shellDraft;
    if (!current() || !navigator.locks) return false;
    if (!item && !readQueueDraft(key)) return false;
    return await navigator.locks.request(key, async () => {
      if (!current()) return false;
      let intent = readQueueDraft(key);
      // Checked against the listed entry before the gateway releases it.
      let expected: ReturnedQueueDraft | undefined;
      if (item) {
        if (!restorableQueuedPrompt(item)) throw Error(cannotReturnQueueDraft);
        if (intent && intent.queueId !== item.id) throw Error("Finish returning the previous queued prompt first.");
        expected = projectedQueueDraft(item.value);
        combinedQueueDraft(expected, "Shorten the current draft before returning this prompt.");
        if (!intent) {
          intent = { queueId: item.id, version: item.version ?? 0, token: crypto.randomUUID() };
          localStorage.setItem(key, JSON.stringify(intent));
        }
      }
      if (!intent) {
        releaseQueueDraft(key);
        return false;
      }
      let live = liveQueueDrafts.get(key);
      if (live?.token !== intent.token) {
        releaseQueueDraft(key);
        const release = await holdQueueDraft(key);
        if (!release) return false;
        if (disposedQueueDrafts || !current()) {
          release();
          return false;
        }
        live = { token: intent.token, merged: false, release };
        liveQueueDrafts.set(key, live);
      }
      queueOperations++;
      restoringQueueDraft = true;
      try {
        const { queueId, version, token } = intent;
        if (!live.merged) {
          const separator = prompt && (expected === undefined || expected.text) ? 2 : 0;
          const capacity = {
            imageBytes: Math.max(0, MAX_IMAGE_BYTES - draftImages.reduce((bytes, image) => bytes + attachmentBytes(image), 0)),
            textChars: Math.max(0, CODE_DRAFT_TEXT_CHARS - prompt.length - separator),
            promptChars: Math.max(0, CODE_PROMPT_CHARS - prompt.length - separator -
              (attachment ? codeTextUploadSuffix(attachment.name, attachment.contents).length : 0)),
          };
          const reply = await binding.store.withdraw(queueId, version, token, false, { includeContext: true, capacity }).catch(async (error) => {
            // A lost response can mean the gateway committed. Only a new list
            // that still has this entry proves we can discard the local intent.
            if (!intent?.applied && current()) {
              const snapshot = await binding.store.refresh().catch(() => undefined);
              if (current() && snapshot && snapshot.pendingWithdrawal !== queueId &&
                snapshot.items.some(({ id }) => id === queueId)) {
                localStorage.removeItem(key);
              }
            }
            throw error;
          });
          if (!current() || disposedQueueDrafts) return false;
          if (reply.withdrawal === "changed" || reply.withdrawal === "busy") {
            // A previous page may have received the text before an acknowledgement
            // that committed without a reply. Only the gateway can confirm this.
            if (!intent.applied) {
              localStorage.removeItem(key);
              releaseQueueDraft(key);
              throw Error(reply.withdrawal === "busy" ? "Another draft return is awaiting recovery." : "The queued prompt changed or is already being sent.");
            }
          } else {
            const received = reply.withdrawal === "returned" ? receivedQueueDraft(reply.draft, expected) : undefined;
            if (!received) throw Error("The returned draft could not be confirmed.");
            // The gateway keeps the draft unacknowledged until all of it fits; nothing is applied partially.
            if (readingImages) throw Error("The draft confirmation is pending.");
            const combined = combinedQueueDraft(received.draft, "Shorten the current draft to recover the returned prompt.");
            prompt = combined.text;
            pastedPrompt ||= received.clipboard;
            if (received.draft.attachment) attachment = received.draft.attachment;
            checkoutFiles = combined.files;
            draftImages = combined.images;
            reviewComments = combined.comments;
            saveDraft();
            live.merged = true;
            // This marker says the text reached a draft at least once. Only
            // the live lease establishes that this page still holds that draft.
            localStorage.setItem(key, JSON.stringify({ ...intent, applied: true }));
          }
        }
        const acknowledge = () => binding.store.withdraw(queueId, version, token, true).catch(() => undefined);
        let acknowledged = await acknowledge();
        if (live.merged && current() && (!acknowledged || acknowledged.withdrawal === "busy")) {
          // Retry the same acknowledgement once on this page. The live lease
          // covers both attempts, so the returned text is never merged twice.
          await new Promise(resolve => setTimeout(resolve, 1000));
          if (current() && liveQueueDrafts.get(key) === live) acknowledged = await acknowledge();
        }
        if (acknowledged?.withdrawal !== "acknowledged") throw Error("The draft confirmation is pending.");
        // Confirmation hands the text over to the ordinary in-memory draft.
        localStorage.removeItem(key);
        releaseQueueDraft(key);
        if (current()) queueProblem = "";
        return true;
      } catch (error) {
        if (current()) {
          queueProblem = error instanceof Error ? error.message : "The draft return could not be confirmed.";
          void binding.store.refresh().catch(() => {});
        }
        throw error;
      } finally {
        if (!live.merged) releaseQueueDraft(key);
        queueOperations--;
        restoringQueueDraft = false;
        continueQueueAfterOperation();
      }
    });
  }

  async function returnQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>) {
    const binding = codeQueue;
    if (!binding || queueBusy || !await reconcileQueueDraft(binding, item)) {
      throw Error("Reconnect to recover the returned draft.");
    }
  }

  /** Plain owner text queued for the session whose turn this connection runs. */
  function steerableQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>) {
    const value = item.value;
    return repositoryMode && connected && pending?.action === "run" && admitted && !stopping && !!session &&
      item.id !== queuedRunId && value.project === project && value.worktree === worktree && value.session === session &&
      !!codeQueuedSteerText(value);
  }

  function settleQueueSteer(problem?: string) {
    const waiting = queueSteer;
    queueSteer = undefined;
    if (problem) waiting?.reject(Error(problem));
    else waiting?.resolve();
  }

  function loseQueueSteer() {
    if (!queueSteer) return;
    unknownSteerScope = draftKey();
    settleQueueSteer("Steering status is unknown. The queue will refresh before the next attempt.");
  }

  function steerQueuedPrompt(item: QueuedPrompt<CodeQueuedPrompt>) {
    const binding = codeQueue;
    if (!binding || !steerableQueuedPrompt(item) || steering !== undefined || queueSteer || queueBusy) {
      return Promise.reject(Error("The running turn could not accept this guidance."));
    }
    queueSteered = true;
    unknownSteerScope = "";
    return new Promise<void>((resolve, reject) => {
      queueSteer = { resolve, reject };
      try {
        if (!isConnected() || !codeRouteId) throw Error("Socket unavailable.");
        transmit({
          topic: "chat", type: "coding",
          request: baseRequest("steer", { queueId: item.id, version: item.version ?? 0 }),
        });
      } catch {
        loseQueueSteer();
      }
    }).finally(() => {
      if (codeQueue === binding && connected) void binding.store.refresh().catch(() => {});
    });
  }

  function failSendNow(message: string) {
    const waiting = queueSendNow;
    queueSendNow = undefined;
    waiting?.reject(Error(message));
  }

  function sendQueuedPromptNow(item: QueuedPrompt<CodeQueuedPrompt>) {
    const binding = codeQueue;
    if (!binding || !queueReady || queueBusy || recoveryPending || !connected ||
      (pending && (pending.action !== "run" || !admitted || !codeRouteId)) ||
      stopping || queueSteer || binding.store.pendingWithdrawal ||
      item.id === queuedRunId || item.value.project !== project ||
      item.value.worktree !== worktree || item.value.session !== session) {
      return Promise.reject(Error("The active Code turn changed."));
    }
    return new Promise<void>((resolve, reject) => {
      const waiting = { id: item.id, binding, resolve, reject, committed: false };
      queueSendNow = waiting;
      if (!pending) {
        void binding.store.move(item, 0).then(() => {
          if (queueSendNow !== waiting) return;
          waiting.committed = true;
          return finishSendNow();
        }).catch(error => {
          if (queueSendNow === waiting) {
            failSendNow(error instanceof Error ? error.message : "The Code prompt remains queued.");
          }
        });
        return;
      }
      try {
        if (!isConnected()) throw Error("Socket unavailable.");
        transmit({
          topic: "chat", type: "coding",
          request: baseRequest("code_send_now", { queueId: item.id, version: item.version ?? 0 }),
        });
      } catch {
        failSendNow("The connection closed. Check the Code prompt queue.");
      }
    });
  }

  async function finishSendNow() {
    const waiting = queueSendNow;
    if (!waiting?.committed) return;
    const { binding, id } = waiting;
    if (!active || !connected || codeQueue !== binding) {
      failSendNow("The Code conversation changed.");
      return;
    }
    try {
      await binding.store.refresh();
      if (queueVerifiedScope !== timelineKey()) await loadCodeQuestions();
      if (queueSendNow !== waiting) return;
      if (!active || !connected || codeQueue !== binding) throw Error("The Code conversation changed.");
      if (binding.store.items[0]?.id !== id) {
        throw Error("The queued prompt changed or is already being sent.");
      }
      queueSendNow = undefined;
      pausedQueueScope = undefined;
      queueProblem = "";
      if (!canDispatchCodeQueue()) throw Error("The Code prompt is still queued.");
      dispatchNextPrompt();
      waiting.resolve();
    } catch (error) {
      if (queueSendNow === waiting) queueSendNow = undefined;
      if (codeQueue === binding) pausedQueueScope = timelineKey();
      waiting.reject(error instanceof Error ? error : Error("The Code prompt is still queued."));
    }
  }

  function setQueueEditing(value: boolean) {
    editingQueue = value;
    if (!value && active && connected) continueQueueAfterOperation();
  }

  function clearQueuedPrompts() {
    if (!repositoryMode) {
      queue = [];
      return;
    }
    const binding = codeQueue;
    if (!binding || queueBusy) return;
    const pending = binding.store.pendingWithdrawal;
    if (pending) {
      confirmAction("Clear queued prompts and discard the unconfirmed returned text?", () =>
        void clearCodeQueue(binding, pending));
    } else void clearCodeQueue(binding);
  }

  async function clearCodeQueue(binding: CodeQueue, discardWithdrawal?: string) {
    if (!active || !connected || codeQueue !== binding || queueBusy) return;
    queueProblem = "";
    if (await performQueueOperation(binding, () => binding.store.clear(discardWithdrawal)) && codeQueue === binding) {
      queueReady = true;
      draftQueueId = undefined;
      draftQueueValue = undefined;
    }
    continueQueueAfterOperation();
  }

  function clearDraft() {
    editedReview = undefined;
    prompt = "";
    pastedPrompt = false;
    attachment = undefined;
    checkoutFiles = [];
    promptSkills = [];
    draftImages = [];
    reviewComments = [];
    checkoutFileProblem = "";
    draftQueueId = undefined;
    draftQueueValue = undefined;
    followTranscript = true;
  }

  function fitsImages(files: readonly File[]) {
    return checkoutFiles.length + draftImages.length + reviewComments.length + files.length <= MAX_CHAT_ATTACHMENTS &&
      draftImages.reduce((bytes, image) => bytes + attachmentBytes(image), 0) +
        files.reduce((bytes, file) => bytes + file.size, 0) <= MAX_IMAGE_BYTES;
  }

  async function attachImages(files: readonly File[], key = draftKey()) {
    const current = () => active && connected && key === draftKey();
    if (!files.length || !current() || !session || readingImages) return;
    if (!files.every((file) => validAttachmentName(file.name) && chatImageMediaType(file.name, file.type))) {
      checkoutFileProblem = "Choose PNG, JPEG, WebP or GIF images.";
      return;
    }
    readingImages = true;
    checkoutFileProblem = "";
    try {
      if (!fitsImages(files)) throw Error("Attach up to 16 items and 10 MB of images.");
      await approveCodeImageInput({ project, worktree, session }, files.map((file) => chatFileSource(file, false)));
      if (!current()) return;
      const added = await readChatImages(files, draftImages);
      if (!current()) return;
      if (!fitsImages(files)) throw Error("Attach up to 16 items and 10 MB of images.");
      draftImages = [...draftImages, ...added];
      focusComposer();
    } catch (error) {
      if (current()) checkoutFileProblem = error instanceof Error ? error.message : "Could not read the selected images.";
    } finally {
      readingImages = false;
    }
  }

  async function chooseImages() {
    if (!isNativeApp()) { imagePicker?.click(); return; }
    const key = draftKey();
    try { await attachImages((await pickChatFiles()).map(droppedNativeFile), key); }
    catch (error) {
      if (key === draftKey()) checkoutFileProblem = error instanceof Error ? error.message : "Could not open the image picker.";
    }
  }

  function addCheckoutReference(reference: CheckoutFileReference) {
    try {
      const next = parseCheckoutFileReferences([...checkoutFiles, reference]);
      if (next.length + draftImages.length + reviewComments.length > MAX_CHAT_ATTACHMENTS) throw Error("Attach up to 16 items.");
      checkoutFiles = next;
      checkoutFileProblem = "";
      return true;
    } catch (error) {
      checkoutFileProblem = error instanceof Error ? error.message : "The checkout reference is invalid.";
      return false;
    }
  }

  function attachCheckoutFile() {
    if (!repositoryMode || !session || !path) return;
    const range = from === undefined && to === undefined ? {} : { start: from ?? to, end: to ?? from };
    if (addCheckoutReference({ path, ...range })) focusComposer();
  }

  // OpenCode context.addSelection (Mod+Shift+L): attaches the lines explicitly selected in the active file preview.
  function previewSelectionKey(event: KeyboardEvent) {
    if (event.isComposing || event.altKey || !event.shiftKey || event.key.toLowerCase() !== "l") return;
    const apple = /Mac|iPhone|iPad/.test(navigator.platform);
    if (!(apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
    const text = previewText;
    const selected = getSelection();
    if (!text || !selected || selected.isCollapsed || !selected.rangeCount) return;
    const ranges = Array.from({ length: selected.rangeCount }, (_, index) => selected.getRangeAt(index));
    if (!ranges.every((range) => text.contains(range.startContainer) && text.contains(range.endContainer))) return;
    event.preventDefault();
    event.stopPropagation();
    const tab = fileTabs.find((item) => item.id === selectedFileTab);
    const content = filePreview;
    if (!repositoryMode || !session || !connected || !fileTabScope || fileTabScope !== draftKey() || !tab ||
      content === undefined || !text.isConnected || text.textContent !== content) {
      checkoutFileProblem = "The file preview is unavailable.";
      return;
    }
    if (ranges.length !== 1) {
      checkoutFileProblem = "Select one continuous range of lines.";
      return;
    }
    const offset = (node: Node, position: number) => {
      const prefix = document.createRange();
      prefix.selectNodeContents(text);
      prefix.setEnd(node, position);
      return prefix.toString().length;
    };
    let start = offset(ranges[0].startContainer, ranges[0].startOffset);
    let end = offset(ranges[0].endContainer, ranges[0].endOffset);
    if (end > start && content[end - 1] === "\n") end--;
    if (start < end && content[start] === "\n") start++;
    const rows = content.split("\n");
    const first = content.slice(0, start).split("\n").length - 1;
    const last = content.slice(0, end).split("\n").length - 1;
    const numbers = rows.slice(first, last + 1).map((row) =>
      row.includes("[REDACTED]") ? NaN : Number(/^([1-9]\d*) {2}/.exec(row)?.[1]));
    const lowest = tab.start ?? 1;
    const highest = tab.end ?? lowest + 49;
    if (start >= end || !numbers.length || numbers.some((line, index) =>
      !Number.isSafeInteger(line) || line !== numbers[0] + index || line < lowest || line > highest)) {
      checkoutFileProblem = "Select numbered, unredacted lines in the file preview.";
      return;
    }
    addCheckoutReference({ path: tab.path, start: numbers[0], end: numbers.at(-1) });
  }

  function clearPreviewSelection() {
    const selected = getSelection();
    if (!previewText || !selected) return;
    for (let index = 0; index < selected.rangeCount; index++) {
      if (selected.getRangeAt(index).intersectsNode(previewText)) {
        selected.removeAllRanges();
        return;
      }
    }
  }

  function removeCheckoutFile(index: number) {
    checkoutFiles = checkoutFiles.filter((_, position) => position !== index);
    checkoutFileProblem = "";
  }

  const canEditReview = $derived(repositoryMode && active && connected && !!session &&
    !currentSession?.archived && !restoringQueueDraft);

  $effect(() => {
    if (editedReview && (!canEditReview || editedReview.scope !== draftKey() ||
      !reviewComments.includes(editedReview.comment))) editedReview = undefined;
  });

  function editReviewAttachment(index: number) {
    if (!canEditReview) return;
    const comment = reviewComments[index - checkoutFiles.length - draftImages.length];
    if (!comment) return;
    return (event: MouseEvent) => {
      const control = event.currentTarget instanceof HTMLElement ? event.currentTarget : undefined;
      control?.closest<HTMLElement>("[popover]:popover-open")?.hidePopover();
      editedReview = { comment, scope: draftKey(), control };
      reviewEditText = comment.text;
      reviewEditPasted = comment.clipboard === true;
      void tick().then(() => reviewEditEditor?.focus());
    };
  }

  function closeReviewEdit() {
    const edit = editedReview;
    editedReview = undefined;
    if (!edit) return;
    void tick().then(() => {
      if (edit.scope !== draftKey()) return;
      const label = "Edit " + reviewCommentLabel(edit.comment);
      const control = edit.control?.isConnected ? edit.control :
        composer?.closest(".input-area")?.querySelector<HTMLElement>(`button[aria-label="${CSS.escape(label)}"]`);
      (control?.getClientRects().length ? control : composer)?.focus();
    });
  }

  function saveReviewEdit() {
    const edit = editedReview;
    if (!edit || !canEditReview || edit.scope !== draftKey()) return;
    const index = reviewComments.indexOf(edit.comment);
    if (index < 0) return;
    try {
      // Keep the staged digest and all line coordinates. Submission
      // reauthorizes the unchanged anchor against the current checkout.
      reviewComments = parseCodeReviewComments(reviewComments.map((comment, position) =>
        position === index ? {
          ...comment, text: reviewEditText, ...(reviewEditPasted && { clipboard: true }),
        } : comment));
      checkoutFileProblem = "";
      closeReviewEdit();
    } catch (error) {
      checkoutFileProblem = error instanceof Error ? error.message : "The review comment could not be updated.";
    }
  }

  function attachReviewComment(comment: CodeReviewComment) {
    if (!repositoryMode || !session || !connected) return false;
    try {
      if (checkoutFiles.length + draftImages.length + reviewComments.length >= MAX_CHAT_ATTACHMENTS) {
        throw Error("Attach up to 16 items.");
      }
      reviewComments = parseCodeReviewComments([...reviewComments, comment]);
      checkoutFileProblem = "";
      return true;
    } catch (error) {
      checkoutFileProblem = error instanceof Error ? error.message : "The review comment could not be attached.";
      return false;
    }
  }

  function runSettings() {
    return {
      mode: repositoryMode && session ? effectiveCodeMode : mode || undefined,
      model: (!repositoryMode || !session) && model || undefined,
      directory: directory || undefined,
    };
  }

  /**
   * Send one validated diff comment as its own turn through the ordinary run
   * path, leaving the composer text and staged attachments untouched. Only an
   * idle opened session accepts it; otherwise the caller keeps the comment open.
   */
  function submitReviewComment(comment: CodeReviewComment) {
    if (!repositoryMode || !session || !project || !connected || pending || stopping || retryPrompt || recoveryPending ||
      reviewingHistory || steering !== undefined || !!queueSteer || !queueReady || queueHistoryOnly || queueBusy || queueLength > 0 ||
      queue.length > 0 || draftQueueId || queueProblem || editingQueue) return false;
    let comments: CodeReviewComment[];
    try {
      comments = parseCodeReviewComments([comment]);
      if (comments.length !== 1) throw Error("The review comment could not be sent.");
    } catch (error) {
      checkoutFileProblem = error instanceof Error ? error.message : "The review comment could not be sent.";
      return false;
    }
    checkoutFileProblem = "";
    dispatchPrompt({ request: baseRequest("run", { prompt: "", ...runSettings(), reviewComments: comments }), text: "" });
    return true;
  }

  const clearCommand = $derived(repositoryMode && !pastedPrompt &&
    prompt.trim() === "/clear" && chatCommandName(prompt) === "/clear");
  const compactCommand = $derived(repositoryMode && !pastedPrompt &&
    prompt.trim() === "/compact" && chatCommandName(prompt) === "/compact");

  function canClearCodeConversation() {
    return !!session && connected && !pending && !queueBusy && !recoveryPending &&
      !reviewingHistory && !draftQueueId && !editedReview && !attachment &&
      !draftImages.length && !checkoutFiles.length && !reviewComments.length;
  }

  function acceptPrompt(steer = false) {
    const text = prompt.trim();
    if (!steer && (clearCommand || compactCommand)) {
      if (!canClearCodeConversation()) {
        problem = compactCommand
          ? "Finish the active Code work before compacting this conversation."
          : "Finish the active Code work before clearing this conversation.";
        return;
      }
      request(compactCommand ? "compact" : "session.clear");
      return;
    }
    if ((!text && !draftImages.length && !reviewComments.length) || readingImages || !project || !connected || stopping || retryPrompt || recoveryPending || reviewingHistory || steering !== undefined || !!queueSteer ||
      repositoryMode && !!pending && !generating) return;
    // With a history-only empty queue, only an idle plain-text send runs; it
    // is never queued, and the gateway rechecks every condition before use.
    const historyOnlyBlocked = () => queueHistoryOnly && (!!pending || queueLength > 0 || queue.length > 0 ||
      !!draftQueueId || !!queueProblem || editingQueue || !text || !!attachment || pastedPrompt ||
      draftImages.length > 0 || checkoutFiles.length > 0 || reviewComments.length > 0 ||
      !!skillSelection(text) || codeSessionMentionIds(text).length > 0);
    if (repositoryMode && session && (!queueReady || historyOnlyBlocked())) {
      const message = "The queue is unavailable. Your draft is still here.";
      const binding = codeQueue;
      problem = message;
      if (binding && !queueLoading) {
        void loadCodeQueue(binding).then(() => {
          if (codeQueue === binding && queueReady && !historyOnlyBlocked() && problem === message) problem = "";
        });
      }
      return;
    }
    const message = attachment
      ? text + codeTextUploadSuffix(attachment.name, attachment.contents)
      : text;
    const clipboard = repositoryMode && pastedPrompt || undefined;
    const upload = attachment ? true : undefined;
    if (steer && pending?.action === "run" && session && !checkoutFiles.length && !draftImages.length && !reviewComments.length && !promptSkills.length && !codeSessionMentionIds(message).length && message.length <= 8000) {
      steering = prompt;
      transmit({ topic: "chat", type: "coding", request: baseRequest("steer", { prompt: message, clipboard, upload }) });
      return;
    }
    if (queueLength >= 10 || queueBusy) return;
    const options = {
      prompt: message, clipboard, upload, ...runSettings(),
      ...(repositoryMode && session && skillSelection(text)),
      ...(repositoryMode && session && checkoutFiles.length && { checkoutFiles: $state.snapshot(checkoutFiles) }),
      ...(repositoryMode && session && draftImages.length && { images: draftImages }),
      ...(repositoryMode && session && reviewComments.length && { reviewComments }),
    };
    if (repositoryMode && (pending || queueLength > 0 || draftQueueId || queueProblem)) {
      if (session) void queuePrompt({
        action: "run", project, worktree, session, ...options,
        ...(attachment && { attachmentOffset: text.length }),
      });
      return;
    }
    const submission = { request: baseRequest("run", options), text: prompt, attachment };
    clearDraft();
    if (pending || queue.length) queue = [...queue, submission];
    else dispatchPrompt(submission);
  }

  function canDispatchCodeQueue() {
    return active && connected && !pending && !retryPrompt && !recoveryPending && !reviewingHistory &&
      !queueBusy && !editingQueue && queueReady && !!queueVerifiedScope && queueVerifiedScope === timelineKey() &&
      !queueHistoryOnly && pausedQueueScope !== queueVerifiedScope && !queueProblem && !draftQueueId && !question &&
      !stagedRevert && !currentSession?.archived && !transitionProblem &&
      !codeQueue?.store.pendingWithdrawal && !!codeQueue?.store.items.length && !queueSteered;
  }

  function dispatchNextPrompt() {
    if (!connected || pending || retryPrompt || recoveryPending || reviewingHistory || queueBusy || editingQueue) return;
    if (repositoryMode) {
      if (!canDispatchCodeQueue()) return;
      const next = codeQueue?.store.items[0];
      if (!next || next.value.project !== project || next.value.worktree !== worktree || next.value.session !== session) return;
      dispatchPrompt({ request: { ...next.value }, text: next.value.prompt }, next.id);
      return;
    }
    const next = queue[0];
    if (!next) return;
    queue = queue.slice(1);
    const original = next.request;
    const followsSession = original.project === project && original.worktree === worktree;
    dispatchPrompt({
      ...next,
      request: { ...original, session: original.session ?? (followsSession ? session || undefined : undefined) },
    });
  }

  function download(text: string) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.href = url;
    link.download = `triggerfish-session-${session}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function readUpload(file: File | undefined, type: "transcript" | "patch" | "attachment") {
    if (!file) return;
    const scope = { project, worktree, session };
    try {
      if (file.size > (type === "patch" ? 128000 : type === "transcript" ? FULL_TRANSCRIPT_LIMIT : CODE_TEXT_UPLOAD_BYTES)) throw new Error("File exceeds the project upload limit.");
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (scope.project !== project || scope.worktree !== worktree || scope.session !== session) return;
      if (type === "transcript") request("import", { transcript: JSON.parse(contents), upload: true });
      else if (type === "patch") {
        const files: unknown = JSON.parse(contents);
        if (!Array.isArray(files)) throw new Error("Supply an array of file edits.");
        patch = files;
      } else attachment = { name: file.name, contents };
    } catch (error) { problem = String(error); }
  }
  function receive(event: Record<string, unknown>) {
    const current = pending;
    if (!current || (typeof event.requestId === "string" && current.requestId !== event.requestId)) return;
    if (event.type === "coding_send_now_committed" && queueSendNow &&
      event.queueId === queueSendNow.id) {
      queueSendNow.committed = true;
      stopping = true;
      drainAfterQueueOperation = false;
      return;
    }
    if (event.type === "coding_send_now_rejected") {
      failSendNow(String(event.message));
      return;
    }
    if (repositoryMode && event.type === "owner_question" && typeof event.nonce === "string" && event.form) {
      const form = event.form as OwnerQuestionForm;
      if (form.project !== project || form.worktree !== worktree ||
        form.requestId !== receiptScope?.requestId || (session && session !== form.session)) return;
      if (current.action === "code_question_attach") {
        pending = { ...current, action: "run" };
        admitted = true;
        session = form.session;
        receiptScope = { ...receiptScope, session };
        saveCodeReceipt(receiptScope);
        rememberActiveCodeLocation();
        recoveryPending = false;
      }
      showQuestion({ nonce: event.nonce, form, live: true });
      return;
    }
    if (event.type === "owner_question_invalid" && question && question.nonce === event.nonce) {
      received ||= current.action === "code_question_reply";
      submittingAnswer = false;
      question.error = String(event.message);
      if (focusAfterAnswer) void tick().then(() => {
        if (active) questionForm?.querySelector<HTMLInputElement>("input")?.focus();
      });
      return;
    }
    if (event.type === "owner_question_closed") {
      received ||= current.action === "code_question_reply";
      nextQuestions = nextQuestions.filter((item) => item.nonce !== event.nonce);
      if (question?.nonce !== event.nonce) return;
      const focused = focusAfterAnswer || questionForm?.contains(document.activeElement);
      focusAfterAnswer = false;
      question = undefined;
      submittingAnswer = false;
      const next = nextQuestions.shift();
      if (next) showQuestion(next);
      else if (focused) focusComposer();
      return;
    }
    if (event.type === "code_question_unavailable" && current.action === "code_question_attach") {
      if (question?.live) question = undefined;
      nextQuestions = nextQuestions.filter((item) => !item.live);
      submittingAnswer = false;
      received = true;
      return;
    }
    if (event.type === "coding_steer_rejected") {
      if (queueSteer) settleQueueSteer(String(event.message));
      else {
        guidanceStatus = String(event.message);
        steering = undefined;
      }
      return;
    }
    if (event.type === "error") {
      problem = String(event.message);
      if (repositoryMode && generating) progress = emptyChatProgress();
      if (repositoryMode && current.action === "run" && event.codeAttachmentInvalid === true) attachmentRejected = true;
      if (repositoryMode && event.codeTransitionConflict === true) transitionProblem = problem;
      received = true;
    }
    if (event.type === "coding_started" && typeof event.session === "string") {
      if (!admitted && repositoryMode && current.action === "run" && !current.continueMessageId) {
        const images = pendingPrompt?.request.images as ImageContentBlock[] | undefined;
        const previews = pendingPrompt?.request.imagePreviews as ChatAttachmentPreview[] | undefined;
        appendEntry({ role: "user", content: String(current.prompt), attachments: images ? chatAttachments(images) : previews });
      }
      admitted = true;
      session = event.session;
      if (repositoryMode && !current.session && !sessions.includes(session)) refreshCodeSessions();
      if (!sessions.includes(session)) sessions = [...sessions, session];
      if (repositoryMode && receiptScope && current.action === "run") {
        receiptScope = { ...receiptScope, session };
        saveCodeReceipt(receiptScope);
        rememberActiveCodeLocation();
      }
    }
    if (event.type === "coding_steered") {
      settleQueueSteer();
      if (steering !== undefined && steering === prompt) {
        prompt = "";
        pastedPrompt = false;
      }
      steering = undefined;
      guidanceStatus = "Guidance queued for the next model step.";
    }
    if (repositoryMode && generating && admitted && session && !stopping && !problem &&
      current.project === project && current.worktree === worktree && (!current.session || current.session === session)) {
      const handled = applyChatProgress(progress, event, entries, row => {
        appendEntry({
          role: "assistant", content: row.text, messageId: row.messageId,
          toolProgress: row.toolProgress, reviewRedirected: row.reviewRedirected, toolCalls: row.toolCalls,
        });
      }, { toolDetails: false, stream: false, toolLimit: 24 });
      if (handled) {
        scrollTranscript();
        return;
      }
    }
    if (event.type === "coding_result") {
      received = true;
      const text = String(event.text ?? "");
      if (repositoryMode && (current.action === "turn_receipt" || event.admission !== undefined)) {
        const admission = event.admission as Admission | undefined;
        if (!admission || admission.requestId !== receiptScope?.requestId) {
          problem = "Could not verify the coding turn receipt.";
          return;
        }
        recoveredAdmission = admission;
        if (admission.receipt) {
          if (admission.receipt.session) session = admission.receipt.session;
          // A completed admission for this request supersedes its earlier live error.
          if (admission.receipt.outcome === "completed") editReceipt = undefined;
          displayReceipt(admission.receipt);
          if (receiptScope && session) {
            receiptScope = { ...receiptScope, session };
            saveCodeReceipt(receiptScope);
            rememberActiveCodeLocation();
          }
          if (admission.receipt.delivered === true) void acknowledgeQueueHead(admission.requestId);
        }
        return;
      }
      if (typeof event.snapshot === "string") snapshot = event.snapshot;
      if (event.outcome === "failed" || event.outcome === "stopped") {
        turnOutcome = event.outcome;
        progress = emptyChatProgress();
        editReceipt = { text, snapshot: typeof event.snapshot === "string" ? event.snapshot : undefined,
          feedback: event.outcome === "failed" ? "alert" : "status" };
        return;
      }
      if (event.usage) {
        const stats = event.usage as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number; reportedCostUsd?: number };
        usage = `${stats.inputTokens ?? 0} input · ${stats.outputTokens ?? 0} output`
          + (stats.cachedInputTokens === undefined ? "" : ` · ${stats.cachedInputTokens} cached`)
          + (stats.reasoningTokens === undefined ? "" : ` · ${stats.reasoningTokens} reasoning`)
          + (stats.reportedCostUsd === undefined ? "" : ` · $${stats.reportedCostUsd.toFixed(4)} reported`)
          + (typeof event.elapsedMs === "number" ? ` · ${(event.elapsedMs / 1000).toFixed(1)}s` : "");
      }
      switch (current.action) {
        case "code_worktree": {
          const result = JSON.parse(text) as {
            worktrees?: typeof worktrees; branches?: string[];
            created?: string; removed?: string; preview?: WorktreeReview;
          };
          if (result.worktrees) {
            worktrees = result.worktrees;
            if (!worktrees.some((entry) => entry.worktree === selectedWorktree)) selectedWorktree = worktree;
          }
          if (result.branches) worktreeBranches = result.branches;
          if (result.preview) worktreeReview = result.preview;
          if (result.created) worktreeDestination = result.created;
          if (result.removed) {
            worktreeReview = undefined;
            refreshCodeSessions();
            if (result.removed === worktree) worktreeDestination = "main";
          }
          break;
        }
        case "code_fork":
        case "code_fork_status": {
          const destination = JSON.parse(text) as ForkDestination;
          if (!forkLaunch || typeof destination.repository !== "string" || destination.branch !== forkLaunch.branch ||
            (destination.status !== "pending" && destination.status !== "ready")) {
            problem = "The gateway did not return the selected fork branch.";
          } else forkLaunch.destination = destination;
          break;
        }
        case "code_start": {
          const entry = JSON.parse(text) as Workspace;
          openingWorkspace = entry;
          break;
        }
        case "run":
          if (repositoryMode) {
            if (!admitted && !current.continueMessageId) appendEntry({ role: "user", content: String(current.prompt) });
            admitted = true;
            if (text) appendEntry({ role: "assistant", content: text, toolCalls: progress.tools });
            progress = emptyChatProgress();
          } else response = text;
          break;
        case "list":
          projects = JSON.parse(text) as Project[];
          if (!project) project = projects[0]?.id ?? "";
          break;
        case "code_sessions":
        case "sessions": {
          const global = current.action === "code_sessions";
          const results = JSON.parse(text) as SessionPage;
          if (!Array.isArray(results.sessions)) throw Error("Invalid Code session list.");
          if (repositoryMode && current.limit !== undefined) {
            const cursor = typeof current.cursor === "string" ? current.cursor : undefined;
            const expected = sessionPageRequest;
            // A late page for an older query, filter or checkout must not replace the current one.
            if (!expected || !active || expected.cursor !== cursor || expected.project !== project ||
              expected.worktree !== worktree || (!global && (current.project !== project || current.worktree !== worktree))) break;
            sessionPageRequest = undefined;
            for (const entry of results.metadata ?? []) sessionMetadata[entry.id] = entry;
            if (cursor && !results.sessions.length) {
              // Every session on this page moved or was archived; start again from the first page.
              sessionPageCursor = undefined;
              continuation = sessionPageRequestFor();
              break;
            }
            if (global && results.sessions.every(isCatalogRow)) catalogRows = results.sessions;
            else if (!global && results.sessions.every(id => typeof id === "string")) {
              catalogRows = undefined;
              sessions = results.sessions;
            } else throw Error("Invalid Code session list.");
            if (!cursor) searchedQuery = String(current.search ?? current.query ?? "");
            sessionPageCursor = cursor;
            const valid = (value: unknown) =>
              typeof value === "string" && sessionCursorPattern.test(value) ? value : undefined;
            sessionPages = { previous: valid(results.cursor?.previous), next: valid(results.cursor?.next) };
            break;
          }
          if (!results.sessions.every(id => typeof id === "string")) throw Error("Invalid Code session list.");
          sessions = results.sessions;
          catalogRows = undefined;
          if (repositoryMode) {
            searchedQuery = String(current.query ?? "");
            for (const entry of results.metadata ?? []) sessionMetadata[entry.id] = entry;
            resetSessionPages();
          }
          break;
        }
        case "rename_session":
        case "archive_session":
        case "unarchive_session": {
          const { metadata } = JSON.parse(text) as { metadata: SessionMetadata };
          sessionMetadata[metadata.id] = metadata;
          if (current.action === "rename_session") renaming = false;
          continuation = current.action === "unarchive_session" && metadata.id === session
            ? baseRequest("history")
            : sessionPageRequestFor(sessionPageCursor);
          break;
        }
        case "import":
        case "fork": {
          fileRewind = undefined;
          verifiedHistory = false;
          editReceipt = undefined;
          progress = emptyChatProgress();
          session = (JSON.parse(text) as { session: string }).session;
          if (repositoryMode) mode = "";
          terminalSession = session;
          timelineCursor = undefined;
          historyHead = undefined;
          if (!sessions.includes(session)) sessions = [...sessions, session];
          response = current.action === "fork" ? "Session forked." : "Session imported.";
          if (repositoryMode) continuation = baseRequest("history");
          break;
        }
        case "history": {
          const history = JSON.parse(text) as SessionHistory;
          if (repositoryMode) {
            if (current.project === project && current.worktree === worktree && current.session === session) {
              applySessionHistory(history);
            }
          } else response = history.entries.map(({ role, content }) => `${role}\n${content}`).join("\n\n");
          break;
        }
        case "session.fileRewind": {
          if (current.project !== project || current.worktree !== worktree || current.session !== session) break;
          const state = JSON.parse(text) as FileRewind & { headId: string | null };
          const enabled = current.enabled ?? true;
          const expected = enabled && current.messageId !== current.headId ? current.messageId : null;
          if (state.headId !== (historyHead ?? null) || state.headId !== current.headId || state.enabled !== enabled || state.fileCursor !== expected) {
            problem = "Could not confirm the file rewind position.";
            break;
          }
          fileRewind = { enabled: state.enabled, fileCursor: state.fileCursor };
          if (state.enabled) timelineCursor = state.fileCursor ?? undefined;
          cacheTimeline({ entries, headId: historyHead, older: olderHistory, fileRewind });
          resultRevision++;
          void tick().then(scrollToTimelinePosition);
          break;
        }
        case "session.clear": {
          const result = JSON.parse(text) as { cleared?: boolean };
          if (!result.cleared || current.project !== project || current.worktree !== worktree ||
            current.session !== session) break;
          if (prompt.trim() === "/clear" && !pastedPrompt) clearDraft();
          timelineCursor = undefined;
          editReceipt = undefined;
          recoveredTurn = false;
          retryPrompt = undefined;
          question = undefined;
          nextQuestions = [];
          questionAnswers = [];
          reviewPreview = [];
          progress = emptyChatProgress();
          response = "";
          applySessionHistory({ entries: [] });
          const binding = codeQueue;
          if (binding) void loadCodeQueue(binding);
          refreshCodeSessions();
          continuation = baseRequest("history");
          break;
        }
        case "session.revert.stage":
        case "session.revert.clear":
        case "session.revert.commit": {
          if (current.project !== project || current.worktree !== worktree || current.session !== session) break;
          const { staged, paths } = JSON.parse(text) as { staged?: StagedRevert; paths?: string[] };
          displayStagedRevert(staged);
          if (paths?.length) response = "Retained outside changes: " + paths.join(", ");
          if (current.action === "session.revert.commit") {
            editReceipt = undefined;
            focusAfterRevert = true;
            continuation = baseRequest("history");
          }
          break;
        }
        case "resume": {
          if (current.project !== project || current.worktree !== worktree || current.session !== session) break;
          const saved = JSON.parse(text) as SessionHistory;
          entries = saved.entries;
          historyHead = saved.headId ?? entries.at(-1)?.messageId;
          olderHistory = saved.older;
          timelineCursor = undefined;
          response = "";
          editReceipt = undefined;
          recoveredTurn = false;
          followTranscript = true;
          scrollTranscript();
          break;
        }
        case "undo":
        case "redo":
        case "patch": response = formatCodeChanges(JSON.parse(text)); break;
        case "export": download(text); break;
        case "files": files = JSON.parse(text) as string[]; break;
        case "diff":
          if (current.review === true) {
            reviewPreview = (JSON.parse(text) as { preview: CodeReviewPreview[] }).preview;
            response = reviewPreview.length ? "" : "No reviewable checkout changes.";
          } else response = text;
          break;
        case "commands": availableCommands = JSON.parse(text) as string[]; break;
        case "checks": checks = JSON.parse(text) as string[]; break;
        case "snapshots": snapshots = JSON.parse(text).snapshots; break;
        case "jobs":
        case "cancel_job": jobs = JSON.parse(text).jobs; break;
        case "command":
          if (current.background) response = `Background job ${(JSON.parse(text) as { job: string }).job}`;
          else if (repositoryMode && text) {
            appendEntry({ role: "assistant", content: text, toolCalls: progress.tools });
            progress = emptyChatProgress();
          }
          else response = text;
          break;
        case "abandon_turn_transition": {
          const recovery = JSON.parse(text) as TransitionRecovery;
          if (current.apply === true) {
            if (recovery.applied) {
              transitionProblem = "";
              transitionStatus = recovery.message;
              transitionPreview = undefined;
            } else problem = recovery.message;
          } else transitionPreview = recovery;
          break;
        }
        case "revert_turn":
        case "redo_turn": {
          const revision = JSON.parse(text) as Omit<TurnRevision, "action"> & { applied: boolean };
          if (current.apply === true) {
            if (revision.applied) {
              turnRevision = undefined;
              editReceipt = undefined;
              continuation = baseRequest("history");
            } else {
              response = JSON.stringify(revision, null, 2);
              problem = "The turn could not be updated. Review the reported file conflicts.";
            }
          } else turnRevision = { ...revision, action: current.action };
          break;
        }
        case "session.switchModel":
        case "session.switchAgent": {
          const saved = JSON.parse(text) as Pick<SessionSelection, "model" | "agent" | "status" | "nextStatus">;
          if (current.project !== project || current.worktree !== worktree || current.session !== session) break;
          const route = current.action === "session.switchModel"
            ? authorizedRoute(saved.model, selection?.models ?? []) : undefined;
          const reported = saved.nextStatus ?? saved.status;
          const taint = classificationLevel(saved.status?.taint) ?? classificationLevel(reported?.taint) ?? codeStatus?.taint;
          const status = typeof reported?.provider === "string"
            ? { provider: reported.provider, model: typeof reported.model === "string" ? reported.model : "", taint }
            : { provider: route?.provider ?? "", model: route?.model ?? "", taint };
          selection = {
            ...selection, model: saved.model, agent: saved.agent, problem: undefined,
            ...(current.action === "session.switchModel" && saved.model && status.provider &&
              !selection?.models?.includes(saved.model) && { models: [...selection?.models ?? [], saved.model] }),
            status, nextStatus: undefined, provider: undefined, classification: undefined,
          };
          if (typeof reported?.provider === "string" && taint) {
            codeSessionHistory.replace(codeSessionHistory.rows.map(row =>
              row.project === project && row.worktree === worktree && row.session === session &&
                row.classification === workspace?.classification
                ? { ...row, modelStatus: { provider: status.provider, model: status.model, taint } }
                : row
            ));
          }
          model = saved.model ?? "";
          agent = saved.agent ?? "";
          const field = current.action === "session.switchModel" ? "Model" : "Agent";
          const value = current.action === "session.switchModel" ? saved.model : saved.agent;
          if (field === "Model" && rememberModelSelection && saved.model) {
            rememberRecentModel(saved.model.split("#", 1)[0]);
          }
          guidanceStatus = value ? `${field} ${value} saved for this session.` : `${field} cleared for this session.`;
          break;
        }
        case "compact":
          guidanceStatus = repositoryMode ? text.split("\n\n", 1)[0] : text;
          if (compactCommand) clearDraft();
          if (repositoryMode && session) continuation = baseRequest("history");
          break;
        case "usage": response = JSON.stringify(JSON.parse(text), null, 2); break;
        default: response = text;
      }
    }
    if (event.type === "turn_end") {
      if (queueSendNow && !queueSendNow.committed) {
        failSendNow("The active Code turn changed.");
      }
      const stopped = turnOutcome === "stopped" || stopping && !received;
      const finishedTurn = generating;
      if (finishedTurn) {
        progress = emptyChatProgress();
      }
      if (stopped) {
        problem = "";
        guidanceStatus = turnOutcome ? "" : "Turn stopped.";
      } else if (!received && !problem) problem = "Project action ended without a result.";
      const rejected = !admitted && received && !!problem && !queuedRunId ? pendingPrompt : undefined;
      const wasQueued = !!queuedRunId;
      if (repositoryMode && finishedTurn && (stopped || problem || turnOutcome)) pausedQueueScope = timelineKey();
      const failedAttachments = attachmentRejected ? pendingPrompt : undefined;
      attachmentRejected = false;
      pending = undefined;
      if (current.action === "session.fileRewind") {
        const focused = fileNavigationFocus;
        fileNavigationFocus = undefined;
        void tick().then(() => {
          if (!active || !focused || document.activeElement !== document.body || current.session !== session) return;
          if (focused.isConnected && !focused.matches(":disabled")) focused.focus();
          else transcript?.closest(".chat-main")?.querySelector<HTMLButtonElement>(".timeline button:enabled")?.focus();
        });
      }
      pendingPrompt = undefined;
      queuedRunId = undefined;
      if (finishedTurn) {
        if (question?.live) question = undefined;
        nextQuestions = nextQuestions.filter((item) => !item.live);
      }
      submittingAnswer = false;
      stopping = false;
      steering = undefined;
      loseQueueSteer();
      if (current.action === "code_worktree") {
        const next = worktreeDestination;
        worktreeDestination = undefined;
        if (next && !problem) openWorktree(next);
        else if (current.operation === "remove" && current.apply === true && !problem) {
          request("code_worktree", { operation: "list" });
        } else if (current.operation === "list" && !problem) {
          request("code_worktree", { operation: "branches" });
        }
        return;
      }
      if (current.action === "code_question_reply") return;
      if ((current.action === "session.switchModel" || current.action === "session.switchAgent") && problem && selection) {
        // A rejected switch leaves the saved choice in place; show it again.
        model = selection.model ?? "";
        agent = selection.agent ?? "";
      }
      if (current.action === "code_question_attach") {
        reloadTurnState();
        return;
      }
      if (failedAttachments) {
        clearReceipt();
        if (wasQueued) queueProblem = problem;
        else if (!prompt && !checkoutFiles.length && !draftImages.length && !reviewComments.length) {
          prompt = failedAttachments.text;
          pastedPrompt = failedAttachments.request.clipboard === true;
          checkoutFiles = parseCheckoutFileReferences(failedAttachments.request.checkoutFiles);
          // Failed requests may carry the single promptSkill field (including older
          // saved ones) or promptSkills; either way only mentioned skills return.
          const failedSkills = failedAttachments.request.promptSkills === undefined
            ? []
            : parsePromptSkillReferences(failedAttachments.request.promptSkills) ?? [];
          const failedSkill = parsePromptSkillReference(failedAttachments.request.promptSkill);
          promptSkills = mentionedSkills([...failedSkills, ...(failedSkill ? [failedSkill] : [])], prompt);
          draftImages = (failedAttachments.request.images as ImageContentBlock[] | undefined) ?? [];
          reviewComments = parseCodeReviewComments(failedAttachments.request.reviewComments);
          checkoutFileProblem = problem;
          focusComposer();
        } else retryPrompt = failedAttachments;
        return;
      }
      if (current.action === "code_fork" || current.action === "code_fork_status") {
        continueForkLaunch();
        return;
      }
      if (current.action === "code_start" && openingWorkspace) {
        const synced = openingWorkspace;
        openingWorkspace = undefined;
        if (!problem) {
          const firstModel = startingModel;
          startingModel = "";
          openWorkspace(synced);
          prompt = openingPrompt;
          pastedPrompt = openingPaste;
          openingPrompt = "";
          openingPaste = false;
          mode = "";
          // The intro's model is this first run's model; it is released only once the launch succeeds.
          model = firstModel;
          launchedModel = model;
          openingModel = "";
          acceptPrompt();
          return;
        }
      }
      if (repositoryMode && (current.action === "run" || ["rename_session", "archive_session", "unarchive_session", "fork", "import"].includes(current.action))) {
        refreshCodeSessions();
      }
      if (repositoryMode && current.action === "run" && receiptScope) {
        if (received && !problem && !recoveredAdmission && !wasQueued) clearReceipt();
        else {
          if (problem) editReceipt = { text: problem, feedback: "alert" };
          rejectedPrompt = rejected ?? rejectedPrompt;
          recoveryPending = true;
          drainAfterDeliveredReceipt = wasQueued && received && !problem && !turnOutcome && !stopped && !recoveredAdmission;
          if (!recoveredAdmission) {
            reloadTurnState();
            return;
          }
        }
      }
      if (current.action === "abandon_turn_transition" && current.apply === true && !problem && !transitionProblem) {
        if (recoveryPending) reloadTurnState();
        else if (session) request("history");
        return;
      }
      if (recoveryPending && (current.action === "turn_receipt" || current.action === "run")) {
        recoveryError = problem;
        if (!recoveryError) request(session ? "history" : "sessions");
        else if (queueSendNow?.committed) failSendNow(recoveryError);
        return;
      }
      if (continuation) {
        const next = continuation;
        continuation = undefined;
        dispatch(next);
        return;
      }
      if (current.action === "resume" && received && !problem) {
        refreshCodeSessions();
        void tick().then(() => {
          if (active && current.project === project && current.worktree === worktree && current.session === session) composer?.focus();
        });
        return;
      }
      if (recoverAfterHistory && current.action === "history" &&
        current.project === project && current.worktree === worktree && current.session === session) {
        if (!problem) {
          recoverAfterHistory = false;
          recoveryPending = true;
          attachQuestion();
        }
        return;
      }
      if (recoveryPending && (current.action === "history" || current.action === "sessions")) {
        const outcome = recoveredAdmission?.receipt?.outcome;
        if (current.action === "history" && problem && !entries.length && outcome && outcome !== "pending" && outcome !== "running") {
          missingRecoveredHistory = true;
        }
        recoveryError = problem;
        if (!recoveryError) {
          const outcome = recoveredAdmission?.receipt?.outcome;
          if (outcome !== "pending" && outcome !== "running") {
            // The saved prompt already has a Play control after history refreshes.
            if (rejectedPrompt && !rejectedPrompt.request.continueMessageId) {
              const firstTurn = rejectedPrompt.request.session === undefined;
              // A terminal receipt names the allocation, not a saved owner row.
              // Only a freshly loaded empty first session can prove this case.
              if (recoveredAdmission?.receipt === null ||
                (firstTurn && session && recoveredAdmission?.receipt?.session === session && !entries.length)) {
                retryPrompt = session && firstTurn
                  ? { ...rejectedPrompt, request: { ...rejectedPrompt.request, session } }
                  : rejectedPrompt;
              }
            }
            const continueQueued = drainAfterDeliveredReceipt && recoveredAdmission?.receipt?.delivered === true;
            drainAfterDeliveredReceipt = false;
            clearReceipt();
            recoveryPending = false;
            recoveredTurn = !retryPrompt && !continueQueued;
            if (!session) sessionsOpen = true;
            if (queueSendNow?.committed) {
              if (retryPrompt) failSendNow("The previous Code turn needs attention.");
              else void finishSendNow();
            } else if (continueQueued) {
              drainAfterQueueOperation = true;
              continueQueueAfterOperation();
            } else if (session) loadCodeQuestions();
          }
        }
        if (recoveryError && queueSendNow?.committed) failSendNow(recoveryError);
        return;
      }
      if (repositoryMode && current.action === "history" && session && !problem) {
        rememberActiveCodeLocation();
        loadCodeQuestions();
        return;
      }
      if (queueSendNow?.committed) void finishSendNow();
      else if (!repositoryMode) dispatchNextPrompt();
      else if (finishedTurn && !problem && !turnOutcome && !stopped && session) {
        drainAfterQueueOperation = true;
        continueQueueAfterOperation();
      }
    }
  }

  function stopTurn() {
    stopping = true;
    progress = emptyChatProgress();
    drainAfterQueueOperation = false;
    transmit({ topic: "chat", type: "cancel" });
  }

  $effect(() => {
    if (repositoryMode && active && connected && !initializedConnection) {
      initializedConnection = true;
      untrack(() => {
        if (recoveryPending && receiptScope) attachQuestion();
        else if (workspace && session) loadOpenedHistory();
        else void reopenCodeLocation();
      });
    }
    if (!active) {
      reopening?.abort();
      catalogRows = undefined;
      resetSessionPages();
      terminalOpen = false;
      turnRevision = undefined;
      transitionPreview = undefined;
      confirmation = undefined;
      renaming = false;
    }
  });

  $effect(() => {
    const scope = { project, worktree, session };
    queueReady = false;
    queueHistoryOnly = false;
    queueLoading = false;
    queueProblem = "";
    drainAfterQueueOperation = false;
    if (!repositoryMode || !connected || !scope.project || !scope.session) {
      codeQueue = undefined;
      return;
    }
    const binding: CodeQueue = { scope, store: conversationQueue<CodeQueuedPrompt>(async (operation, options) => {
      const reply = await requestCodePromptQueue(scope, operation, options);
      if (codeQueue === binding && Array.isArray(reply?.items)) {
        queueHistoryOnly = (reply as { restrictedHistory?: unknown }).restrictedHistory === true;
      }
      return reply;
    }) };
    codeQueue = binding;
    untrack(() => void loadCodeQueue(binding));
  });

  $effect(() => {
    const binding = codeQueue;
    if (!active || !connected || !binding || !queueReady) return;
    untrack(() => {
      void reconcileQueueDraft(binding).catch((error) => {
        if (codeQueue === binding) queueProblem = error instanceof Error ? error.message : "The draft return could not be confirmed.";
      });
    });
  });

  $effect(() => {
    if (repositoryMode && canDispatchCodeQueue()) untrack(dispatchNextPrompt);
  });

  // A tab view opens its listed session the first time it is shown. Other
  // sessions open in their own views, so this one never switches mid-turn.
  let openedTarget = false;
  $effect(() => {
    if (!repositoryMode || !active || !connected || openedTarget || !target) return;
    openedTarget = true;
    const selected = target;
    untrack(() => openSavedWorkspace(selected, selected.session));
  });

  $effect(() => {
    // The shared opened-conversation memory ends with the owner connection itself.
    if (repositoryMode && !isConnected()) untrack(() => openingHistory?.abort());
  });

  $effect(() => {
    if (!repositoryMode || !viewId) return;
    const id = viewId;
    // Until it is first shown, a tab view holds the session it will open.
    const state = {
      identity: workspace ? session ? { project, worktree, session } : undefined : target,
      running: generating || forkStarting || pending?.action === "code_start",
      busy: !!pending || forkStarting || queueBusy,
    };
    untrack(() => reportCodeView(id, state));
  });

  $effect(() => {
    const activity = sessionActivity;
    if (
      !repositoryMode || !active || !connected || !session ||
      document.visibilityState !== "visible" || reviewingHistory || activity?.type !== "idle" || activity.idle === undefined ||
      (activity.viewed ?? -1) >= activity.idle
    ) return;
    const controller = new AbortController();
    const idle = activity.idle;
    void markCodeSessionViewed({ project, worktree, session }, idle, controller.signal).then(() => {
      if (!controller.signal.aborted && sessionActivity?.idle === idle) {
        sessionActivity = { ...activity, viewed: idle };
      }
    }).catch(() => {});
    return () => controller.abort();
  });

  onMount(() => {
    const events = (event: Record<string, unknown>) => {
      if (repositoryMode ? !codeRouteId || event.codeRouteId !== codeRouteId : event.codeRouteId !== undefined) return;
      if (repositoryMode && event.type === "turn_end") codeRouteId = undefined;
      receive(event);
    };
    const shell = (event: Record<string, unknown>) => {
      if (!repositoryMode && event.type === "ws_connected") request("list");
      if (event.type === "ws_disconnected") {
        initializedConnection = false;
        codeRouteId = undefined;
        interrupted();
      }
    };
    onTopic("coding", events);
    onTopic("shell", shell);
    if (!repositoryMode && isConnected()) request("list");
    return () => {
      offTopic("coding", events);
      offTopic("shell", shell);
      if (repositoryMode) {
        if (codeRouteId) transmit({ topic: "chat", type: "cancel" });
        failSendNow("The Code conversation changed.");
        reopening?.abort();
        openingHistory?.abort();
        readingQuestions?.abort();
        stopForkWait();
      }
    };
  });
  const hasCodingDraft = $derived(!!(prompt.trim() || draftImages.length || reviewComments.length));
  const composerHost = $derived<ComposerHost>({
    thinking: generating, hasDraft: hasCodingDraft,
    queueing: !clearCommand && !compactCommand && !!(pending || queueLength || queueProblem),
    sendDisabled: clearCommand || compactCommand ? !canClearCodeConversation() : !project || !hasCodingDraft || readingImages || !connected || stopping || !!retryPrompt ||
      recoveryPending || steering !== undefined || queueBusy || queueLength >= 10 ||
      (!!pending && (!generating || !session)) || (!!session && !queueReady),
    submit: () => acceptPrompt(), stop: stopTurn, stopping,
    attach: session ? { run: chooseImages, disabled: !connected || readingImages } : undefined,
    fileDrop: session ? { scope: draftKey(), attach: attachImages } : undefined,
    barClass: "prompt-field",
    field: {
      maxlength: 75000, readonly: restoringQueueDraft,
      onpaste: () => { pastedPrompt = true; },
      "aria-autocomplete": session ? "list" : undefined,
      "aria-controls": mentionFiles.length ? mentionListId : undefined,
      "aria-activedescendant": mentionFiles.length ? mentionListId + "-" + mentionIndex : undefined,
      oninput: (event) => {
        if (!event.currentTarget.value) pastedPrompt = false;
        if (promptSkills.length) keepMentionedSkills(event.currentTarget.value);
        updateMention(event.currentTarget);
      },
      onclick: (event) => updateMention(event.currentTarget),
      onkeyup: (event) => {
        if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") updateMention(event.currentTarget);
      },
      onblur: closeMention,
      onkeydown: composerKey,
    },
  });
</script>

<svelte:window onkeydown={openModelPicker} onfocus={() => {
  if (!active || !repositoryMode || !connected || pending) return;

  else if (session && queueReady && !queueBusy && !recoveryPending) refreshHistoryBoundaries();
}} />

{#snippet sessionControls()}
  {#if repositoryMode}
    <form class="management-actions session-actions" onsubmit={(event) => {
      event.preventDefault();
      if (!connected || pending) return;
      resetSessionPages();
      loadSessions(undefined, sessionQuery.trim());
    }}>
      <label>Filter <input type="search" maxlength="512" bind:value={sessionQuery} oninput={resetSessionPages} /></label>
      <label class="archive-filter"><input type="checkbox" checked={includeArchived} disabled={!connected || !!pending} onchange={(event) => {
        includeArchived = event.currentTarget.checked;
        resetSessionPages();
        loadSessions();
      }} /> Archived</label>
      <button type="submit" disabled={!connected || !!pending}>Search</button>
      <button type="button" disabled={!connected || !!pending} onclick={() => openSession("")}>New</button>
    </form>
    {#if !listedSessions.length && !pending}
      <p class="row-meta">{searchedQuery ? `No sessions match “${searchedQuery}”.` : "No saved sessions."}</p>
    {/if}
    {#each listedSessions as row}
      {@const local = row.project === project && row.worktree === worktree}
      <button type="button" class="list-row" disabled={!!pending || !connected || queueBusy}
        aria-pressed={local && session === row.session} title={row.session} onclick={() => {
          // A session already open in another tab is shown there, never in two conversations.
          if (viewId && selectOpenCodeSession(row, viewId)) return;
          if (local) openSession(row.session);
          else openSavedWorkspace(row, row.session);
          if (catalogRows || !local) {
            sessionMetadata[row.session] = {
              id: row.session, title: row.title ?? "", archived: !!row.archived,
              updatedAt: row.updatedAt, createdAt: sessionMetadata[row.session]?.createdAt ?? null,
            };
          }
        }}>
        <span>{row.title || row.session.slice(0, 8)}</span>
        {#if !local}<span class="row-meta">{row.repository} · {row.worktree}</span>{/if}
        {#if row.archived}<span class="row-meta">Archived</span>{/if}
      </button>
    {/each}
    {#if sessionPages.previous || sessionPages.next}
      <nav class="management-actions session-actions session-pages" aria-label="Session pages">
        {#if sessionPages.previous}
          <button type="button" disabled={!connected || !!pending} onclick={() => loadSessions(sessionPages.previous)}>Previous</button>
        {/if}
        {#if sessionPages.next}
          <button type="button" disabled={!connected || !!pending} onclick={() => loadSessions(sessionPages.next)}>Next</button>
        {/if}
      </nav>
    {/if}
  {/if}
  <div class="management-actions session-actions">
    {#if repositoryMode}
      {#if session}
        <button type="button" disabled={!connected || !!pending} onclick={() => {
          titleDraft = currentSession?.title ?? "";
          renaming = true;
        }}>Rename</button>
        {#if currentSession?.archived}
          <button type="button" disabled={!connected || !!pending} onclick={() => request("unarchive_session")}>Restore</button>
        {:else}
          <button type="button" disabled={!connected || !!pending} onclick={() =>
            confirmAction("Archive this session?", () => request("archive_session"))}>Archive</button>
        {/if}
      {/if}
    {:else}
      <button type="button" disabled={!!pending || !project} onclick={() => loadSessions()}>Load sessions</button>
      <button type="button" disabled={!!pending || !project} aria-pressed={!session} onclick={() => { session = ""; response = ""; }}>New session</button>
      {#each sessions as id}
        <button type="button" disabled={!!pending} aria-pressed={session === id} title={id} onclick={() => { session = id; request("history"); }}>{id.slice(0, 8)}</button>
      {/each}
    {/if}
    <button type="button" disabled={!!pending || !session} onclick={() => request("fork")}>{repositoryMode ? "Fork" : "Fork session"}</button>
    {#if repositoryMode}
      <button type="button" disabled={!connected || !!pending || !session} onclick={() => request("compact")}>Compact</button>
      <button type="button" disabled={!connected || !!pending || !session || recoveryPending} onclick={() => request("revert_turn")}>Revert</button>
      <button type="button" disabled={!connected || !!pending || !session || recoveryPending} onclick={() => request("redo_turn")}>Redo</button>
    {/if}
    <button type="button" disabled={!!pending || !project} onclick={() => request("usage")}>{repositoryMode ? "Usage" : session ? "Session usage" : "Worktree usage"}</button>
    <button type="button" disabled={!!pending || !session} onclick={() => request("export")}>{repositoryMode ? "Export" : "Export sanitized"}</button>
    <button type="button" disabled={!!pending || !session} onclick={() => confirmAction("Export the full transcript to this browser?", () => request("export", { full: true }))}>{repositoryMode ? "Full" : "Export full"}</button>
    <label>{repositoryMode ? "Import" : "Import transcript"} <input type="file" accept=".json,application/json" disabled={!!pending || !project} onchange={(event) => {
      void readUpload(event.currentTarget.files?.[0], "transcript"); event.currentTarget.value = "";
    }} /></label>
  </div>
{/snippet}

{#snippet shellInput()}
  {#if shellDraft}
    <form class="composer chat-column" onsubmit={(event) => { event.preventDefault(); submitShell(); }}>
      <label class="prompt-field">Shell
        <textarea class="shell-input" rows="2" maxlength="16383" bind:this={composer} bind:value={shellDraft.text}
          onpaste={() => { if (shellDraft) shellDraft.clipboard = true; }}
          oninput={(event) => {
            if (shellDraft && !event.currentTarget.value) shellDraft.clipboard = false;
            shellProblem = "";
          }}
          onkeydown={(event) => {
            if (event.isComposing) return;
            if (event.key === "Escape" || event.key === "Backspace" && !shellDraft?.text) {
              event.preventDefault();
              event.stopPropagation();
              exitShell();
            } else if (event.key === "Enter" && !event.shiftKey) {
              event.preventDefault();
              submitShell();
            }
          }}></textarea>
      </label>
      {#if shellProblem}<p role="alert">{shellProblem}</p>{/if}
    </form>
  {/if}
{/snippet}

{#snippet beforeInput()}
  {#if session}
    {#key JSON.stringify([project, worktree, session])}
      <PendingPrompts items={codeQueue?.store.items.filter(item => item.id !== queuedRunId) ?? []}
        text={(item) => codePromptText(item).text}
        attachments={(item) => {
          const { attachment } = codePromptText(item);
          return attachment ? [attachment.name] : [];
        }}
        checkoutAttachments={(item) => (item.checkoutFiles ?? []).map(checkoutFileLabel)}
        images={(item) => item.imagePreviews ?? []}
        reviewComments={(item) => (item.reviewComments ?? []).map((comment) => ({ name: reviewCommentLabel(comment), text: comment.text }))}
        edit={editQueuedPrompt} move={moveQueuedPrompt} cancel={cancelQueuedPrompt}
        sendNow={!pending || pending.action === "run" && admitted ? sendQueuedPromptNow : undefined}
        restore={returnQueuedPrompt} restorable={restorableQueuedPrompt}
        steer={steerQueuedPrompt} steerable={steerableQueuedPrompt} setEditing={setQueueEditing}
        disabled={!connected || !queueReady || queueBusy || recoveryPending} focusComposer={() => composer?.focus()} />
    {/key}
  {/if}
  {#if checkoutFiles.length || draftImages.length || reviewComments.length}
    <AttachmentRow chatId={draftKey()} edit={editReviewAttachment} attachments={[
      ...checkoutFiles.map((file) => ({ kind: "file" as const, name: checkoutFileLabel(file) })),
      ...chatAttachments(draftImages),
      ...reviewComments.map((comment) => ({ kind: "file" as const, name: reviewCommentLabel(comment) })),
    ]} onremove={(index) => {
      if (index < checkoutFiles.length) removeCheckoutFile(index);
      else if (index < checkoutFiles.length + draftImages.length) {
        draftImages = draftImages.filter((_, position) => position !== index - checkoutFiles.length);
      } else {
        reviewComments = reviewComments.filter((_, position) => position !== index - checkoutFiles.length - draftImages.length);
      }
      checkoutFileProblem = "";
    }} />
  {/if}
  {#if editedReview && canEditReview && editedReview.scope === draftKey() && reviewComments.includes(editedReview.comment)}
    <CodeReviewCommentEditor bind:draft={reviewEditText} bind:pasted={reviewEditPasted}
      bind:editor={reviewEditEditor} save={saveReviewEdit} close={closeReviewEdit} />
  {/if}
  {#if checkoutFileProblem}<p role="alert">{checkoutFileProblem}</p>{/if}
  {#if session}
    <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden bind:this={imagePicker}
      onchange={(event) => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = "";
        void attachImages(files);
      }} />
  {/if}
{/snippet}

{#snippet afterInput()}
  {#if mention && mentionFiles.length && mentionScope === draftKey()}
    <div class="checkout-mentions" role="listbox" aria-label="References" id={mentionListId}>
      {#each mentionFiles as candidate, index (candidate.kind + ":" + (candidate.kind === "file" ? candidate.path : candidate.kind === "session" ? candidate.session : candidate.id))}
        <button type="button" role="option" tabindex="-1" aria-selected={index === mentionIndex}
          id={mentionListId + "-" + index} class="btn"
          onmousedown={(event) => event.preventDefault()} onclick={() => void selectMention(candidate)}>{candidate.kind === "file" ? candidate.path : candidate.kind === "session" ? candidate.title : "@" + candidate.id}</button>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet modeControl(historical: boolean)}
  {#if !historical && effectiveCodeMode}
    {@const value = effectiveCodeMode === "plan" ? "Plan" : "Build"}
    <span>Mode</span>
    <ChatIconButton label={`Mode: ${value}`} text={value}
      disabled={!connected || !!pending || !!currentSession?.archived}
      onclick={() => { mode = effectiveCodeMode === "plan" ? "build" : "plan"; }} />
  {/if}
{/snippet}

{#snippet promptComposer()}
  {#if shellDraft}{@render shellInput()}
  {:else}
  <form class="session-actions" onsubmit={(event) => { event.preventDefault(); acceptPrompt(); }}>
    <div class="management-actions composer-options">
      <label>Agent mode <select bind:value={mode}><option value="">Project default</option><option value="build">Build</option><option value="plan">Plan</option></select></label>
      <label>Model <input bind:value={model} bind:this={modelPicker} placeholder="Project default" list="code-session-models"
        onchange={() => switchSelection("model")} /></label>
      {@render promptOptions()}
    </div>
    {#if editedReview && canEditReview && editedReview.scope === draftKey() && reviewComments.includes(editedReview.comment)}
      <CodeReviewCommentEditor bind:draft={reviewEditText} bind:pasted={reviewEditPasted}
        bind:editor={reviewEditEditor} save={saveReviewEdit} close={closeReviewEdit} />
    {/if}
    <label class="prompt-field">Project prompt
      <textarea rows="4" maxlength="75000" bind:value={prompt} bind:this={composer}
        readonly={restoringQueueDraft}></textarea>
    </label>
    {#if mention && mentionFiles.length && mentionScope === draftKey()}
      <div class="checkout-mentions" role="listbox" aria-label="References" id={mentionListId}>
        {#each mentionFiles as candidate, index (candidate.kind + ":" + (candidate.kind === "file" ? candidate.path : candidate.kind === "session" ? candidate.session : candidate.id))}
          <button type="button" role="option" tabindex="-1" aria-selected={index === mentionIndex}
            id={mentionListId + "-" + index} class="btn"
            onmousedown={(event) => event.preventDefault()} onclick={() => void selectMention(candidate)}>{candidate.kind === "file" ? candidate.path : candidate.kind === "session" ? candidate.title : "@" + candidate.id}</button>
        {/each}
      </div>
    {/if}
    <div class="management-actions">
      <button type="submit"
        disabled={!project || (!prompt.trim() && !draftImages.length && !reviewComments.length) || readingImages || !connected || stopping || !!retryPrompt || recoveryPending || steering !== undefined || queueBusy || queueLength >= 10}>{pending || queueLength || queueProblem ? "Queue prompt" : "Run prompt"}</button>
      {#if generating}
        {#if pending?.action === "run"}
          <button type="button" disabled={!session || !admitted || stopping || steering !== undefined || !prompt.trim() || prompt.length > 8000 || !!attachment || checkoutFiles.length > 0 || draftImages.length > 0 || reviewComments.length > 0 || promptSkills.length > 0 || codeSessionMentionIds(prompt).length > 0} onclick={() => acceptPrompt(true)}>Steer current turn</button>
        {/if}
        <button type="button" disabled={stopping} onclick={stopTurn}>{stopping ? "Stopping…" : "Stop turn"}</button>
      {/if}
      {#if queueLength}
        <button type="button" onclick={clearQueuedPrompts}>Clear queued prompts ({queueLength})</button>
      {/if}
    </div>
  </form>
  {/if}
{/snippet}

{#snippet promptOptions()}
  <label>{repositoryMode ? "Directory" : "Instruction directory"} <input bind:value={directory} placeholder="Repository root" /></label>
  {#if !repositoryMode}
    <label>Attach text <input type="file" onchange={(event) => { void readUpload(event.currentTarget.files?.[0], "attachment"); event.currentTarget.value = ""; }} /></label>
    {#if attachment}<button type="button" onclick={() => attachment = undefined}>Remove {attachment.name}</button>{/if}
  {/if}
{/snippet}

{#snippet projectTools()}
  {#if repositoryMode}<div class="management-actions session-actions">{@render promptOptions()}</div>{/if}
  <div class="management-actions session-actions">
    <label>{repositoryMode ? "Path" : "Repository path"} <input list={idPrefix + "-file-completions"} bind:value={path} maxlength="1024" /></label>
    <datalist id={idPrefix + "-file-completions"}>{#each files as file}<option value={file}></option>{/each}</datalist>
    <button type="button" disabled={!!pending || !project} onclick={() => request("files", { prefix: path })}>{repositoryMode ? "Find" : "Find paths"}</button>
    <label>{repositoryMode ? "Start" : "First line"} <input type="number" min="1" bind:value={from} /></label>
    <label>{repositoryMode ? "End" : "Last line"} <input type="number" min="1" bind:value={to} /></label>
    <button type="button" disabled={!!pending || !path || (repositoryMode && !!session && !fileTabScope)}
      bind:this={previewControl} onclick={previewFile}>Preview</button>
    {#if repositoryMode && session}
      <button type="button" disabled={!path || !connected} onclick={attachCheckoutFile}>Attach</button>
    {:else if !repositoryMode}
      <button type="button" disabled={!path} onclick={() => { prompt += ` @${JSON.stringify(path)}#L${from ?? 1}-L${to ?? 50}`; }}>Insert file reference</button>
    {/if}
    <button type="button" disabled={!path} onclick={() => void navigator.clipboard.writeText(`${path}:${from ?? 1}`).catch(() => { problem = "Clipboard unavailable."; })}>{repositoryMode ? "Copy" : "Copy editor location"}</button>
  </div>
  <div class="management-actions session-actions">
    {#if !repositoryMode}<button type="button" disabled={!!pending || !project} onclick={() => request("commands")}>Load commands</button>{/if}
    {#if availableCommands.length}
      <label>{repositoryMode ? "Command" : "Project command"} <select bind:value={command}><option value="">Select</option>{#each availableCommands as name}<option value={name}>{name}</option>{/each}</select></label>
      <label>{repositoryMode ? "Arguments" : "Arguments (JSON)"} <input bind:value={argumentsJson} /></label>
      <button type="button" disabled={!!pending || !command} onclick={() => {
        try { request("command", { command, arguments: JSON.parse(argumentsJson), mode: mode || undefined, model: (!repositoryMode || !session) && model || undefined, directory: directory || undefined }); }
        catch { problem = "Enter a valid JSON argument object."; }
      }}>{repositoryMode ? "Run" : "Run command"}</button>
      <button type="button" disabled={!!pending || !command} onclick={() => {
        try { request("command", { command, arguments: JSON.parse(argumentsJson), background: true, mode: mode || undefined, model: (!repositoryMode || !session) && model || undefined, directory: directory || undefined }); }
        catch { problem = "Enter a valid JSON argument object."; }
      }}>{repositoryMode ? "Background" : "Run in background"}</button>
    {/if}
    {#if !repositoryMode}<button type="button" disabled={!!pending || !project} onclick={() => request("jobs")}>Load background jobs</button>{/if}
    {#each jobs as job}
      <span>{job.id.slice(0, 8)} · {job.status}</span>
      {#if job.status === "running"}
        <button type="button" disabled={!!pending} onclick={() => request("cancel_job", { job: job.id })}>{repositoryMode ? "Cancel" : "Cancel job"}</button>
      {:else if job.result}
        <button type="button" onclick={() => { response = job.result?.text ?? ""; snapshot = job.result?.snapshot ?? ""; }}>{repositoryMode ? "View" : "View result"}</button>
      {/if}
    {/each}
  </div>
  <div class="management-actions session-actions">
    {#if !repositoryMode}<button type="button" disabled={!!pending || !project} onclick={() => request("checks")}>Load project checks</button>{/if}
    {#each checks as check}<button type="button" disabled={!!pending} onclick={() => request("check", { check })}>{repositoryMode ? check : `Run ${check} check`}</button>{/each}
    <label>{repositoryMode ? "Patch" : "Patch JSON"} <input type="file" accept=".json,application/json" disabled={!!pending || !project} onchange={(event) => {
      void readUpload(event.currentTarget.files?.[0], "patch"); event.currentTarget.value = "";
    }} /></label>
    {#if patch}
      <button type="button" disabled={!!pending} onclick={() => request("patch", { files: patch, upload: true })}>{repositoryMode ? "Preview" : "Preview patch"}</button>
      <button type="button" disabled={!!pending} onclick={() => confirmAction("Apply this patch to the current worktree?", () => request("patch", { files: patch, apply: true, upload: true }))}>{repositoryMode ? "Apply" : "Apply patch"}</button>
    {/if}
  </div>
  <div class="management-actions session-actions">
    <label>Snapshot <input list={idPrefix + "-snapshot-options"} bind:value={snapshot} /></label>
    <datalist id={idPrefix + "-snapshot-options"}>{#each snapshots as id}<option value={id}></option>{/each}</datalist>
    <button type="button" disabled={!!pending || !project} onclick={() => request("snapshots")}>{repositoryMode ? "Load" : "Load snapshots"}</button>
    {#each ["undo", "redo"] as action}
      <button type="button" aria-label={`Preview ${action}`} title={`Preview ${action}`} disabled={!!pending || !snapshot} onclick={() => request(action, { snapshot })}>{repositoryMode ? "Preview" : `Preview ${action}`}</button>
      <button type="button" disabled={!!pending || !snapshot} onclick={() => confirmAction(`Apply ${action} to the current worktree?`, () => request(action, { snapshot, apply: true }))}>{repositoryMode ? action === "undo" ? "Undo" : "Redo" : `Apply ${action}`}</button>
    {/each}
  </div>
{/snippet}

{#snippet status()}
  {#if unknownSteerScope === draftKey()}<p role="status">Steering status is unknown.</p>{/if}
  {#if guidanceStatus}<p role="status">{guidanceStatus}</p>{/if}
  {#if recoveryPending && !pending && connected && recoveryError && recoveryError !== transitionProblem}
    <p role="alert">{recoveryError}</p>
    <button class="btn" type="button" onclick={reloadTurnState}>Reload</button>
  {:else if recoveredTurn && missingRecoveredHistory}
    <p role="status">The recovered turn has no available transcript.</p>
  {/if}
  {#if transitionProblem}
    <p role="alert">{transitionProblem}</p>
    <button class="btn" type="button" disabled={!connected || !!pending} onclick={() =>
      request("abandon_turn_transition", { session: undefined })}>Recover</button>
  {/if}
  {#if transitionStatus}<p role="status">{transitionStatus}</p>{/if}
  {#if problem && problem !== recoveryError && problem !== transitionProblem}<p role="alert">{problem}</p>{/if}
  {#if editReceipt?.feedback && editReceipt.text !== problem && editReceipt.text !== recoveryError && editReceipt.text !== transitionProblem}
    <p role={editReceipt.feedback}>{editReceipt.text}</p>
  {/if}
  {#if !repositoryMode && usage}<p class="row-meta">{usage}</p>{/if}
{/snippet}

{#if repositoryMode}
  <section class="code-screen" class:opened={!!workspace} aria-label="Code">
    {#if !workspace}
      <SessionStarter form={openingFormId} submit={startSession} bind:value={openingPrompt}
        id={idPrefix + "-start-prompt"} aria-label="Coding task" placeholder="Describe your coding task…"
        maxlength={75000} required readonly={pending?.action === "code_start" || forkStarting}
        onpaste={() => { openingPaste = true; }}
        oninput={(event) => { if (!event.currentTarget.value) openingPaste = false; }}>
        {#snippet header()}
          <CodeRepositoryPicker repositories={knownRepositories} bind:selection={repositorySelection} {connected} {active}
            form={openingFormId} onbrowse={() => browseRepositories?.()} disabled={!!pending || forkStarting}
            onmodels={(inventory) => { openingInventory = inventory; }} />
        {/snippet}
        {#snippet model()}
          <StatusBar pickerOnly {active} code={{
            ...openingRoute, taint: getTaint(), models: repositorySelection ? repoModels?.models ?? [] : undefined,
            onSelect: selectOpeningModel,
            disabled: !!pending || forkStarting,
          }} />
        {/snippet}
        {#snippet footer()}
          {#if problem || repositoryListProblem}<p role="alert">{problem || repositoryListProblem}</p>
          {:else if forkStarting}<p role="status">Preparing fork…</p>
          {:else if pending?.action === "code_start"}<p role="status">Syncing repository…</p>{/if}
        {/snippet}
      </SessionStarter>
    {:else}
      {#snippet codeMessageActions(message: { messageId?: string; compaction?: boolean })}
        {#if message.messageId && !message.compaction}
          <ChatIconButton icon="branch" label="Fork session before this message" disabled={!!pending || !connected}
            onclick={() => request("fork", { beforeMessage: message.messageId })} />
        {/if}
      {/snippet}
      <ChatScreen {active} chatId={draftKey()} {resultScope} {resultRevision} bind:this={statusBar} bind:cursor={timelineCursor} bind:viewport={transcript}
        input={composerHost} bind:draft={prompt} bind:inputElement={composer}
        {beforeInput} {afterInput} replaceInput={shellDraft ? shellInput : undefined} hideInput={!!stagedRevert}
        status={{
          provider: codeStatus?.provider ?? "", model: codeStatus?.model ?? "",
          taint: codeStatus?.taint ?? workspace.classification,
          models: selection?.models ?? [], onSelect: selectCodeModel,
          disabled: !connected || !!pending || recoveryPending || reviewingHistory || !!currentSession?.archived || !selection,
        }}
          scoped={{
            messages: entries.map((entry, index) => ({
              id: "code-" + timelineIds[index], role: entry.role, text: entry.content,
              attachments: entry.attachments, messageId: entry.messageId,
              compaction: entry.compaction, toolCalls: entry.toolCalls,
              toolProgress: entry.toolProgress || undefined, reviewRedirected: entry.reviewRedirected || undefined,
            })),
            messageIds: timelineIds,
            attachmentScope: draftKey(),
            navigationDisabled,
            timelineControls: !stagedRevert && !shellDraft && effectiveCodeMode ? modeControl : undefined,
            fileRewind: fileRewind && !currentSession?.archived ? { enabled: fileRewind.enabled, move: requestFileRewind,
              toggle: () => requestFileRewind(timelineCursor ?? historyHead, !fileRewind?.enabled) } : undefined,
            editDisabled: resumeDisabled,
            onseek: scrollToTimelinePosition,
            onscroll: () => {
              if (!active || !transcript) return;
              followTranscript = transcript.scrollHeight - transcript.clientHeight - transcript.scrollTop < 24;
              if (!followTranscript && transcript.scrollTop <= 24 && olderHistory && !findingHistory && !historyProblem) {
                void loadOlderTranscript();
              }
            },
            resume: (message) => {
              const entry = entries.find(({ messageId }) => messageId === message.messageId);
              if (entry?.messageId) resumeAt(entry);
            },
            continueMessage: continueSavedMessage,
            continueDisabled: continueMessageDisabled,
            thinking: generating && !stopping && !problem && !turnOutcome,
            progress,
            actions: codeMessageActions,
          }}>
        {#snippet beforeTranscript()}
          {@const checkout = workspace!}
        {#if fileTabScope && (fileTabs.length || filePreviewProblem)}
          <div class="chat-column file-preview-tabs">
            {#if selectedFileTab}
              <CloseableTabs ids={fileTabs.map((tab) => tab.id)} selected={selectedFileTab}
                prefix={idPrefix + "-file-"} panel={idPrefix + "-file-preview"} label="Files"
                name={(id) => fileTabs.find((tab) => tab.id === id)?.path ?? ""}
                select={selectFileTab} close={closeFileTab} keyboardClose
                fallback={() => (previewControl ?? composer)?.focus()} />
              <div role="tabpanel" id={idPrefix + "-file-preview"} aria-labelledby={idPrefix + "-file-" + selectedFileTab}
                class="file-preview" tabindex="0" aria-busy={filePreview === undefined} onkeydown={previewSelectionKey}>
                {#if filePreview !== undefined}<pre bind:this={previewText}>{filePreview}</pre>{/if}
              </div>
            {/if}
            {#if filePreviewProblem}<p role="alert">{filePreviewProblem}</p>{/if}
          </div>
        {/if}
        {#if terminalOpen && active}
          <div class="chat-column">
            {#key checkout.project + "/" + checkout.worktree + "/" + terminalSession + "/" + terminalLaunchId}
              <CodeTerminal project={checkout.project} worktree={checkout.worktree} session={terminalSession}
                launchId={shellLaunch?.id} takeInitialInput={takeShellInput} />
            {/key}
          </div>
        {/if}
        {/snippet}
          {#snippet before()}
            {#if olderHistory}
              <button type="button" class="btn" disabled={historyLoading} onclick={() => loadOlderTranscript()}>Older</button>
            {/if}
            {#if historyProblem && !findingHistory}<p role="alert">{historyProblem}</p>{/if}
          {/snippet}
          {#snippet after(historical)}
            {#if session && reviewPreview.length && !historical}
              <CodeDiffReview files={reviewPreview} attach={attachReviewComment} submit={submitReviewComment} />
            {/if}
            {#if response && !historical}<pre>{response}</pre>{/if}
          {/snippet}
          {#snippet controls(historical)}
            <div class="turn-status chat-column">
              {@render status()}
              {#if active && connected && session}
                {#key project + "/" + worktree + "/" + session}
                  <CodePermissions scope={{ project, worktree, session }} running={generating || recoveryPending}
                    current={scope => active && connected && scope.project === project && scope.worktree === worktree && scope.session === session}
                    restoreFocus={() => composer?.focus()} />
                {/key}
              {/if}
            </div>
            {#if stagedRevert}
              <div class="management-actions chat-column" role="group" aria-label="Staged revert">
                <span role="status">{stagedRevert.pending ? "Revert pending" : stagedRevert.files
                  ? `${stagedRevert.paths.length} ${stagedRevert.paths.length === 1 ? "file" : "files"} staged`
                  : "Conversation staged"}</span>
                <button type="button" disabled={!connected || !!pending} onclick={() => request("session.revert.clear")}>Clear</button>
                <button type="button" disabled={!connected || !!pending} onclick={() => request("session.revert.commit")}>Commit</button>
              </div>
              {#if stagedRevert.preview.length}
                <details class="chat-column">
                  <summary>Changes</summary>
                  {#each stagedRevert.preview as file}
                    <p><code>{file.path}</code></p>
                    {#if file.diff}<UnifiedDiff diff={file.diff} />{/if}
                  {/each}
                </details>
              {/if}
            {/if}
            {#if retryPrompt}
              <details class="retry-prompt chat-column">
                <summary>Rejected</summary>
                <p class="literal">{retryPrompt.text}</p>
                {#if retryPrompt.attachment}<p class="row-meta">{retryPrompt.attachment.name}</p>{/if}
                <div class="management-actions">
                  <button type="button" disabled={!connected || !!pending} onclick={retryOriginalPrompt}>Retry</button>
                  <button type="button" onclick={() => retryPrompt = undefined}>Discard</button>
                </div>
              </details>
            {/if}
            {#if question}
              <form class="question composer chat-column" bind:this={questionForm} onsubmit={(event) => {
                event.preventDefault();
                replyToQuestion(false);
              }}>
                {#each question.form.fields as field, index}
                  <fieldset disabled={questionDisabled}>
                    <legend>{field.header ? `${field.header} · ${field.question}` : field.question}</legend>
                    {#each field.options as option (option.label)}
                      <label class="question-choice">
                        <input type={field.multiSelect ? "checkbox" : "radio"} name={`question-${index}`}
                          checked={questionAnswers[index].choices.includes(option.label)}
                          onchange={(event) => chooseAnswer(index, option.label, field.multiSelect === true, event.currentTarget.checked)} />
                        <span>{option.label}{#if option.description}<small>{option.description}</small>{/if}</span>
                      </label>
                    {/each}
                    <label class="prompt-field">Other
                      <input type="text" bind:value={questionAnswers[index].custom} maxlength="1000"
                        onpaste={() => questionAnswers[index].clipboard = true}
                        oninput={(event) => {
                          const draft = questionAnswers[index];
                          if (!event.currentTarget.value) draft.clipboard = false;
                          else if (!field.multiSelect) draft.choices = [];
                        }} />
                    </label>
                  </fieldset>
                {/each}
                {#if question.error}<p role="alert">{question.error}</p>{/if}
                <div class="management-actions">
                  <button type="submit" disabled={questionDisabled || !answersReady}>Send</button>
                  <button type="button" disabled={questionDisabled} onclick={() => replyToQuestion(true)}>Skip</button>
                </div>
              </form>
            {/if}
          {/snippet}
      </ChatScreen>
    {/if}
    {#if findingHistory}
      <Modal title="Find" onclose={closeHistorySearch}>
        <form onsubmit={(event) => {
          event.preventDefault();
          if (historyMatches[0]) void revealHistoryMessage(historyMatches[0].id);
        }}>
          <input type="search" aria-label="Search" maxlength="256" bind:this={historySearchField}
            bind:value={historyQuery} oninput={searchHistory} />
          {#if historyProblem}<p role="alert">{historyProblem}</p>
          {:else if historySearching}<p role="status">Searching…</p>
          {:else if !historyMatches.length}<p role="status">No matches.</p>{/if}
          {#each historyMatches as match (match.id)}
            <button type="button" class="list-row" disabled={historyLoading}
              onclick={() => void revealHistoryMessage(match.id)}>{match.text || "Prompt"}</button>
          {/each}
        </form>
      </Modal>
    {/if}
    {#if renaming}
      <Modal title="Rename session" onclose={() => renaming = false}>
        <form class="management-actions" onsubmit={(event) => {
          event.preventDefault();
          if (titleDraft.trim()) request("rename_session", { title: titleDraft.trim() });
        }}>
          <label>Title <input maxlength="160" bind:value={titleDraft} /></label>
          <button type="submit" disabled={!connected || !!pending || !titleDraft.trim()}>Save</button>
        </form>
        {#if problem}<p role="alert">{problem}</p>{/if}
      </Modal>
    {/if}
    {#if stageBoundary}
      <Modal title="Revert" onclose={() => stageBoundary = undefined}>
        <p>Stage a revert at the selected message.</p>
        <label><input type="checkbox" bind:checked={stageFiles} /> Files</label>
        <div class="management-actions session-actions">
          <button type="button" onclick={() => stageBoundary = undefined}>Cancel</button>
          <button type="button" disabled={resumeDisabled} onclick={() => {
            const messageId = stageBoundary?.messageId;
            if (!messageId) return;
            stageBoundary = undefined;
            request("session.revert.stage", { messageId, headId: historyHead, files: stageFiles });
          }}>Stage</button>
        </div>
      </Modal>
    {/if}
    {#if transitionPreview}
      {@const preview = transitionPreview}
      <Modal title="Abandon conflicted transition" onclose={() => transitionPreview = undefined}>
        <p>{preview.message}</p>
        <p class="row-meta">Conversation · {transitionStates[preview.pointer]}</p>
        {#each preview.files as file}
          <p><code>{file.path}</code> <span class="row-meta">{transitionStates[file.state]}</span></p>
        {/each}
        <div class="management-actions session-actions">
          <button type="button" onclick={() => transitionPreview = undefined}>Cancel</button>
          <button type="button" disabled={!connected || !!pending || !preview.token} onclick={() => {
            transitionPreview = undefined;
            request("abandon_turn_transition", { session: undefined, apply: true, token: preview.token });
          }}>Abandon</button>
        </div>
      </Modal>
    {/if}
    {#if turnRevision}
      {@const revision = turnRevision}
      <Modal title={revision.action === "revert_turn" ? "Revert latest turn" : "Redo latest turn"} onclose={() => turnRevision = undefined}>
        <p>{revision.messageCount} {revision.messageCount === 1 ? "message" : "messages"} and {revision.files.length} {revision.files.length === 1 ? "file" : "files"}</p>
        {#each revision.conflicted ?? [] as conflict}
          <p role="alert"><code>{conflict.path}</code> {conflict.reason}</p>
        {/each}
        {#each revision.preview ?? [] as file}
          <p><code>{file.path}</code></p>
          {#if file.diff}<UnifiedDiff diff={file.diff} />{/if}
        {/each}
        <div class="management-actions session-actions">
          <button type="button" onclick={() => turnRevision = undefined}>Cancel</button>
          <button type="button" disabled={!connected || !!pending || !revision.token || !!revision.conflicted?.length} onclick={() => {
            turnRevision = undefined;
            request(revision.action, { apply: true, token: revision.token });
          }}>{revision.action === "revert_turn" ? "Revert" : "Redo"}</button>
        </div>
      </Modal>
    {/if}
    {#if active && worktreeReview}
      {@const review = worktreeReview}
      <Modal title="Remove worktree" onclose={() => worktreeReview = undefined}>
        <p>Remove {review.worktree} and delete its {review.sessions} saved {review.sessions === 1 ? "session" : "sessions"}, queued prompts, and snapshots?</p>
        <div class="management-actions session-actions">
          <button type="button" disabled={!!pending || !connected} onclick={() => {
            worktreeReview = undefined;
            request("code_worktree", { operation: "remove", target: review.worktree, token: review.token, apply: true });
          }}>Remove</button>
          <button type="button" onclick={() => worktreeReview = undefined}>Cancel</button>
        </div>
      </Modal>
    {/if}
    {#if confirmation}
      <Modal title={confirmation.title} onclose={() => confirmation = undefined}>
        <div class="management-actions">
          <button type="button" onclick={() => confirmation = undefined}>Cancel</button>
          <button type="button" onclick={() => {
            const apply = confirmation?.apply;
            confirmation = undefined;
            apply?.();
          }}>Confirm</button>
        </div>
      </Modal>
    {/if}
  </section>
{:else if management}
  {@render management({
    projects, project, worktree, pendingAction: pending?.action,
    guidanceStatus, problem, usage, receiptText: editReceipt?.text, response,
    selectProject: (value) => { project = value; checkoutChanged(); },
    setWorktree: (value) => { worktree = value; },
    changeCheckout: checkoutChanged,
    request,
    sessions: sessionControls,
    composer: promptComposer,
    tools: projectTools,
  })}
{/if}

<style>
  .session-actions { margin-block: var(--space-3); }
  textarea { width: 100%; margin-bottom: var(--space-2); resize: vertical; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: var(--space-3); background: var(--bg2); max-height: 34rem; overflow: auto; }

  .code-screen { height: 100%; display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
  .code-screen.opened { display: contents; }
  .code-screen :global(.management-actions) {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: var(--space-2);
  }
  .file-preview-tabs { min-inline-size: 0; }
  .file-preview { max-block-size: 16rem; overflow: auto; }
  .file-preview pre { margin: 0; }

  .checkout-mentions {
    display: grid;
    max-block-size: 12rem;
    overflow: auto;
  }

  .checkout-mentions .btn {
    min-inline-size: 0;
    justify-content: start;
    overflow-wrap: anywhere;
    white-space: normal;
    text-align: start;
  }

  .checkout-mentions [aria-selected="true"] {
    outline: 1px solid currentColor;
    outline-offset: -1px;
  }

  .code-screen :global(.management-actions label), .prompt-field {
    min-width: 0;
    display: grid;
    gap: var(--space-1);
    color: var(--fg2);
    font-size: var(--text-control);
  }
  .code-screen :global(button:disabled) { opacity: .5; }
  .code-screen :global([role="alert"]) { color: var(--status-red); }
  .code-screen :global(button[aria-pressed="true"]:not(.timeline button)) { color: var(--accent); border-color: var(--accent); }
  .turn-status, .composer { flex-shrink: 0; }
  .literal { white-space: pre-wrap; }
  .turn-status { overflow-wrap: anywhere; }
  .composer {
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2);
  }
  .composer:has(textarea:focus) { border-color: var(--composer-focus-border); }

  .retry-prompt {
    max-height: 25%;
    overflow: auto;
    margin-block-end: var(--space-2);
    overflow-wrap: anywhere;
  }
  .retry-prompt summary { min-height: var(--target-min); cursor: pointer; }
  .question { max-height: 35%; overflow: auto; margin-block-end: var(--space-2); }
  .question .management-actions { margin-block-start: var(--space-2); }
  .question fieldset { min-width: 0; margin: 0 0 var(--space-2); padding: 0; border: 0; }
  .question legend { padding: 0; overflow-wrap: anywhere; }
  .question-choice { display: flex; align-items: baseline; gap: var(--space-2); }
  .question-choice span { min-width: 0; overflow-wrap: anywhere; }
  .question-choice small { display: block; color: var(--fg2); }
  .question-choice input { flex: none; width: auto; }
  .composer-options { margin-block-end: var(--space-2); }
  .composer .shell-input { font-family: var(--font-mono); }
  .composer textarea, .composer :global(textarea.conversation-code-field) {
    border-color: transparent;
    min-height: var(--control-height);
    max-height: 7rem;
    font-size: var(--text-body);
  }
</style>
