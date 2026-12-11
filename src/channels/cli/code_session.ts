/** The repository picker and coding conversation shared by both terminal REPLs. */
import { checkoutMentionReferences } from "../../core/conversation/checkout_mentions.ts";
import {
  MAX_PROMPT_SKILLS,
  hasPromptSkillMention,
  mentionedSkills,
  parsePromptSkillReference,
  type PromptSkillReference,
} from "../../core/conversation/skill_activation.ts";
import { codeBranchName, preferredCodeBranch, repositorySlug } from "../../core/coding_git_ref.ts";
import { codingNamePattern } from "../../core/coding_config.ts";
import { codePromptText } from "../../core/conversation/code_prompt_text.ts";
import type { QueuedPrompt } from "../../core/conversation/prompt_queue.ts";
import {
  type OwnerQuestionForm,
  questionMessage,
} from "../../core/types/owner_question.ts";
import { setTimeout as delay } from "node:timers/promises";
import { redactCredentialText } from "../../core/logger/redactor.ts";
import type { SessionLogFrame } from "../../core/conversation/session_event_log.ts";
import { FULL_TRANSCRIPT_LIMIT } from "../../core/conversation/transcript_limits.ts";
import { formatCodeChanges } from "../../core/types/code_changes.ts";
import {
  clipboardText,
  createTerminalClipboard,
  type TerminalClipboard,
} from "../../cli/terminal/clipboard.ts";
import type {
  ChatEvent,
  CodePromptReceipt,
} from "../../core/types/chat_event.ts";

type ResultEvent = Extract<ChatEvent, { type: "coding_result" }>;
interface Workspace {
  project: string;
  worktree: string;
  repository: string;
}
type RepositoryChoice = { name: string; defaultBranch?: string };
type Choice = RepositoryChoice | Workspace;
type Request = Readonly<Record<string, unknown>>;
type CodeScope = Pick<Workspace, "project" | "worktree">;
export interface CliCodeSkillMention extends PromptSkillReference {
  readonly start: number;
  readonly end: number;
}
/** Check the selected occurrence itself, independently of typed duplicates. */
export function isCliCodeSkillMention(text: string, mark: CliCodeSkillMention): boolean {
  if (text.slice(mark.start, mark.end) !== "@" + mark.id) return false;
  const suffix = /^[^@\s]*(?:@)?/.exec(text.slice(mark.end))?.[0] ?? "";
  return hasPromptSkillMention(
    text.slice(Math.max(0, mark.start - 1), mark.end) + suffix,
    mark.id,
  );
}

export interface CliCodeSkillSelection {
  readonly scope: string;
  readonly skills: readonly CliCodeSkillMention[];
}
/**
 * A reviewed agent profile the gateway listed for `@` completion. Completing
 * it only inserts text; it never selects, switches, or authorizes the agent.
 */
export interface CliCodeAgentMention {
  readonly id: string;
  readonly name: string;
}
export interface CliCodeMentionChoices {
  readonly files: string[];
  readonly skills: PromptSkillReference[];
  readonly agents?: CliCodeAgentMention[];
}
/** Agent ids accepted by `/code agent`, so an inserted mention is one plain token. */
const agentMentionId = /^[a-z][a-z0-9_-]{0,63}$/;
const MAX_AGENT_MENTIONS = 20;
type QuestionPrompt =
  | { nonce: string; form: OwnerQuestionForm; socket?: WebSocket }
  | { nonce: string; message: string; socket: WebSocket };
type CodeRun = Request & CodeScope & {
  readonly action: "run";
  readonly requestId: string;
  readonly session?: string;
  /** Absent for a queued skill activation. */
  readonly prompt?: string;
  readonly skill?: string;
  readonly source?: "synthetic";
};
/** Upstream session.skill: activate an installed skill and resume the session. */
type CodeSkillRun = Request & CodeScope & {
  readonly action: "session.skill";
  readonly requestId: string;
  readonly session: string;
  readonly id: string;
};
const permissionId = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const skillId = /^[a-z0-9][a-z0-9-]{0,127}$/;
type CodeBatch = {
  readonly scope: CodeScope;
  readonly ready: PromiseWithResolvers<string | undefined>;
  readonly writesReady: PromiseWithResolvers<void>;
  writes: Promise<void>;
  pendingWrites: number;
  added: boolean;
};
/** The conversation and delivery a queued move preview, commit or status reply belongs to. */
type QueuedMoveBinding = {
  readonly visit: number;
  readonly source: CodeScope;
  readonly session: string;
  readonly target: string;
  readonly delivery: "queue";
};
const queuedMoveUsage =
  "Select a conversation and use /code move WORKTREE --queue [--apply], --status, or --cancel.";
const busyQueuedMove =
  /^\/code move[ \t]+\S+[ \t]+(?:--queue(?:[ \t]+--apply)?|--status|--cancel)$/;
const queuedMoveIntentId = /^[a-f0-9]{64}$/;
const cursorToken = /^[A-Za-z0-9_-]{1,8192}$/;
const sessionsUsage =
  "Use /code sessions [--global] [--asc|--desc] [--archived|--all] [--limit N] [SEARCH], or /code sessions [--global] --next, --previous, or --cursor CURSOR [--limit N].";
/** Default page size for a cross-workspace search without SEARCH text. */
const GLOBAL_SESSIONS_LIMIT = 20;
/** One cross-workspace search result whose location was checked as safe. */
type GlobalSessionLocation = Workspace & { readonly session: string };
/**
 * What `/code SESSION_ID` may open from global results: a uniquely witnessed
 * location, or a refusal for an id seen at several or unreadable locations,
 * or whose destination failed to load.
 */
type GlobalWitness = GlobalSessionLocation | "ambiguous" | "unavailable";
class CodeConnectionLost extends Error {}
class CodeQuestionUnavailable extends Error {}

function printable(value: string): string {
  return Array.from(value).filter((ch) => {
    const n = ch.charCodeAt(0);
    return ch === "\n" || ch === "\t" || (n >= 32 && (n < 127 || n > 159));
  }).join("");
}

interface UsageTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write?: number };
}
interface UsageModelRef {
  providerID: string;
  id: string;
}

const tokens = (value: number) => Math.round(value).toLocaleString("en-US");
const modelName = (model: UsageModelRef) => model.providerID + "/" + model.id;
const tokenLine = (usage: UsageTokens) =>
  `input ${tokens(usage.input)} (cache read ${tokens(usage.cache.read)}${
    usage.cache.write !== undefined
      ? ", write " + tokens(usage.cache.write)
      : ""
  }), output ${tokens(usage.output)}, reasoning ${tokens(usage.reasoning)}`;

/** Render a Code session context usage report for the terminal. */
export function formatContextUsage(report: {
  epoch: {
    since?: string;
    retainedOnly?: boolean;
    turns: number;
    legacyTurns: number;
  };
  current?: {
    model: UsageModelRef;
    occupancy: number;
    contextWindow?: number;
    remaining?: number;
    ratio?: number;
    buckets: {
      system?: number;
      tools?: number;
      toolsOffered?: number;
      messages?: number;
      output: number;
    };
  };
  steps: readonly { occupancy: number; delta?: number }[];
  stepsOmitted: number;
  unavailable: readonly string[];
}): string {
  const lines = ["Context usage"];
  const current = report.current;
  if (current) {
    lines.push(
      "Model " + modelName(current.model),
      "Occupancy " + tokens(current.occupancy) + " tokens" +
        (current.contextWindow !== undefined
          ? ` of ${tokens(current.contextWindow)} (${
            ((current.ratio ?? 0) * 100).toFixed(1)
          }%), ${tokens(current.remaining ?? 0)} remaining`
          : ", context window unknown"),
    );
    const buckets = current.buckets;
    lines.push(
      [
        buckets.system !== undefined && "system ~" + tokens(buckets.system),
        buckets.tools !== undefined &&
        `tools ~${tokens(buckets.tools)} (${
          buckets.toolsOffered ?? 0
        } offered)`,
        buckets.messages !== undefined &&
        "messages ~" + tokens(buckets.messages),
        "output " + tokens(buckets.output),
      ].filter(Boolean).join(" · "),
    );
  }
  const last = report.steps.at(-1);
  lines.push(
    `Since ${
      report.epoch.since
        ? "compaction " + report.epoch.since
        : report.epoch.retainedOnly
        ? "oldest retained record"
        : "session start"
    }: ${report.epoch.turns}${
      report.epoch.retainedOnly ? " retained" : ""
    } turns, ${report.steps.length + report.stepsOmitted} steps` +
      (report.epoch.legacyTurns
        ? `, ${report.epoch.legacyTurns} turns without per-step evidence`
        : "") +
      (last?.delta !== undefined
        ? `; last step changed prompt size by ${last.delta >= 0 ? "+" : ""}${
          tokens(last.delta)
        }`
        : ""),
  );
  for (const item of report.unavailable) lines.push("Unavailable: " + item);
  return lines.join("\n");
}

/** Render a Code usage statistics report for the terminal. */
export function formatUsageStats(report: {
  sessions: number;
  prompts: number;
  steps: number;
  tokens: UsageTokens;
  cost: number;
  estimatedCostUsd?: number;
  tools:
    | { mode: "none" }
    | {
      mode: "summary" | "detail";
      totals: {
        calls: number;
        succeeded: number;
        failed: number;
        unfinished: number;
      };
      usage?: readonly {
        name: string;
        calls: number;
        succeeded: number;
        failed: number;
        unfinished: number;
        durationP50?: number;
      }[];
    };
  activeDays: number;
  streak: number;
  models: readonly {
    model: UsageModelRef;
    steps: number;
    tokens: UsageTokens;
    cost: number;
  }[];
  evidence: {
    legacyTurns: number;
    costReportedSteps: number;
    costEstimatedSteps?: number;
    costUnpricedSteps?: number;
    costEstimateFrom?: string;
    costEstimateAsOf?: string;
    unattributed: { tokens: UsageTokens; cost: number };
  };
  unavailable: readonly string[];
}, session: boolean): string {
  const lines = [
    `Usage${
      session ? " for this conversation" : " for this workspace"
    } · ${report.prompts} prompts, ${report.steps} steps` +
    (session ? "" : `, ${report.sessions} conversations`),
    "Tokens " + tokenLine(report.tokens),
    `Reported cost $${
      report.cost.toFixed(4)
    }`,
    ...(report.steps ? [`Cost reported for ${report.evidence.costReportedSteps} of ${report.steps} steps`] : []),
  ];
  if (report.estimatedCostUsd !== undefined) {
    const { costEstimateFrom, costEstimateAsOf } = report.evidence;
    const observation = costEstimateFrom && costEstimateFrom !== costEstimateAsOf && costEstimateAsOf
      ? `${costEstimateFrom} to ${costEstimateAsOf}`
      : costEstimateAsOf ?? costEstimateFrom;
    lines.push(
      `Estimated cost $${report.estimatedCostUsd.toFixed(4)}` +
        (observation ? ` (catalog observed ${observation})` : ""),
    );
    if (report.steps && report.evidence.costEstimatedSteps !== undefined) {
      lines.push(`Cost estimated for ${report.evidence.costEstimatedSteps} of ${report.steps} steps`);
    }
  }
  if (report.evidence.costUnpricedSteps) lines.push(`Steps without a price: ${report.evidence.costUnpricedSteps}`);
  const unattributed = report.evidence.unattributed.tokens;
  if (unattributed.input || unattributed.output || report.evidence.unattributed.cost) {
    lines.push(
      "Not attributed to a step: " + tokenLine(unattributed) +
        (report.evidence.unattributed.cost ? `, $${report.evidence.unattributed.cost.toFixed(4)}` : "") +
        (report.evidence.legacyTurns
          ? ` (${report.evidence.legacyTurns} turns saved before per-step evidence)`
          : ""),
    );
  }
  for (const model of report.models) {
    lines.push(
      `  ${modelName(model.model)}: ${model.steps} steps, ${
        tokenLine(model.tokens)
      }`,
    );
  }
  if (report.tools.mode !== "none") {
    const totals = report.tools.totals;
    lines.push(
      `Tools ${totals.calls} calls: ${totals.succeeded} delivered, ${totals.failed} failed, ${totals.unfinished} unfinished`,
    );
    for (const tool of report.tools.usage ?? []) {
      const median = tool.durationP50;
      const timing = median === undefined ? "" : Math.round(median) < 1000
        ? `, ${Math.round(median)}ms p50` : `, ${Number((median / 1000).toFixed(1))}s p50`;
      lines.push(
        `  ${tool.name}: ${tool.calls} calls, ${tool.succeeded} delivered, ${tool.failed} failed, ${tool.unfinished} unfinished${timing}`,
      );
    }
  }
  lines.push(
    `Active days ${report.activeDays}, current streak ${report.streak}`,
  );
  for (const item of report.unavailable) lines.push("Unavailable: " + item);
  return lines.join("\n");
}

export class CliCodeSession {
  private choices: Choice[] = [];
  private workspace?: Workspace;
  private session?: string;
  private openTurn?: WebSocket;
  private questionNonce?: string;
  private questionSocket?: WebSocket;
  private remainingQuestions: QuestionPrompt[] = [];
  private detachedQuestion = false;
  /** Nonce whose complete reply or skip was sent and awaits closed/invalid. */
  private questionReply?: string;
  private question?: {
    form: OwnerQuestionForm;
    answers: string[];
    clipboard: boolean;
  };
  private sendingGuidance = false;
  private pendingSessionSelection = false;
  /** Model for the next new session, or a one-turn override; sessions keep their own. */
  private model?: string;
  /** Reviewed agent profile for the next new session. */
  private agent?: string;
  private mode: "build" | "plan" = "build";
  private activeRequest?: AbortController;
  private batch?: CodeBatch;
  private unresolvedRequest?: string;
  private terminal?: { id: string; cursor: number; session?: string };
  private recoveryToken?: string;
  private worktreeReview?: { project: string; worktree: string; token: string };
  private moveReview?: {
    source: CodeScope;
    session: string;
    target: string;
    token: string;
  };
  /**
   * A queued (`delivery: "queue"`) move: its single-use preview token, or a
   * committed move whose destination is reconciled once the turn settles.
   */
  private queuedMove?: QueuedMoveBinding & {
    token?: string;
    intentId?: string;
    status?: "pending" | "applied" | "unavailable";
    settle?: boolean;
    /** A lost cancellation can observe the destination without settling an intent. */
    observeLocationOnly?: true;
  };
  /**
   * A direct `/code move WORKTREE --apply` whose reply was lost: it may or
   * may not have applied. The local pointer is then not authoritative, so a
   * global search issued afterwards may resolve the location (verified by
   * the destination's own history). It is never re-sent.
   */
  private unconfirmedMove?: Omit<QueuedMoveBinding, "delivery">;
  /** In-flight request for a queued move, independent of a running turn. */
  private moveRequest?: AbortController;
  /** Increments on every return to chat so late move replies are ignored. */
  private visit = 0;
  private turnPreview?: { action: string; session: string; token: string };
  /**
   * Saved page cursors. A cursor belongs to one visit and one source: the
   * checkout-scoped `sessions` list of a workspace, or the global search.
   */
  private sessionCursors?: {
    visit: number;
    source: "local" | "global";
    scope: string;
    limit?: number;
    previous?: string;
    next?: string;
  };
  /** Session locations witnessed by the current global search in this visit. */
  private globalResults?: {
    visit: number;
    rows: Map<string, GlobalWitness>;
  };
  /**
   * Increments whenever global witnesses and saved cursors are discarded, so a
   * session page requested before then never restores them.
   */
  private catalogEpoch = 0;
  active = false;

  constructor(
    private readonly url: string,
    private readonly write: (value: string) => void,
    private readonly interactive = false,
    private readonly clipboardWriter: TerminalClipboard =
      createTerminalClipboard(),
  ) {}

  get pendingQuestionNotice(): string | undefined {
    if (this.questionNonce && this.questionReply === this.questionNonce) {
      return "Waiting for the gateway to confirm the answer.";
    }
  }

  cancel() {
    // A move request sent during a turn is cancelled on its own first.
    if (this.moveRequest) {
      this.moveRequest.abort();
      return;
    }
    this.activeRequest?.abort();
  }

  accepts(line: string): boolean {
    return this.active || /^\/code(?:\s|$)/.test(line);
  }

  /**
   * Identity of the open conversation that `@` checkout-file completion may
   * search, or undefined outside an interactive, selected Code session or
   * while a Code question is awaiting answers.
   */
  mentionScope(): string | undefined {
    if (
      !this.interactive || !this.active || !this.workspace || !this.session ||
      this.pendingSessionSelection || this.questionNonce
    ) return;
    return JSON.stringify([
      this.workspace.project,
      this.workspace.worktree,
      this.session,
    ]);
  }

  /** Query the authenticated mention catalog for the currently open session. */
  async mentionChoices(
    scope: string,
    prefix: string,
    signal: AbortSignal,
    includeSkills: boolean,
    skillTarget?: PromptSkillReference,
  ): Promise<CliCodeMentionChoices | undefined> {
    if (scope !== this.mentionScope()) return;
    const [project, worktree, session] = JSON.parse(scope) as string[];
    const result = await this.request({
      action: "files",
      project,
      worktree,
      session,
      mention: true,
      prefixCompletion: true,
      prefix,
      ...(includeSkills && { sessionReferences: true, sessionQuery: prefix }),
      ...(skillTarget && { skillTarget }),
    }, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    if (signal.aborted || scope !== this.mentionScope()) return;
    const payload: unknown = JSON.parse(result.text);
    const files = Array.isArray(payload) ? payload :
      payload && typeof payload === "object" && "files" in payload ? payload.files : undefined;
    if (!Array.isArray(files) || !files.every((path): path is string => typeof path === "string")) {
      throw Error("The gateway sent an invalid checkout file list.");
    }
    const rawSkills = payload && typeof payload === "object" && "skills" in payload ? payload.skills : [];
    const skills = includeSkills && Array.isArray(rawSkills)
      ? rawSkills.slice(0, MAX_PROMPT_SKILLS).flatMap((entry) => {
        const approved = parsePromptSkillReference(entry);
        return approved ? [approved] : [];
      })
      : [];
    const rawAgents = payload && typeof payload === "object" && "agents" in payload ? payload.agents : [];
    const agents = includeSkills && !skillTarget && Array.isArray(rawAgents)
      ? rawAgents.slice(0, MAX_AGENT_MENTIONS).flatMap((entry: unknown) => {
        if (!entry || typeof entry !== "object") return [];
        const { id, name } = entry as Record<string, unknown>;
        if (typeof id !== "string" || !agentMentionId.test(id)) return [];
        return [{ id, name: typeof name === "string" ? printable(name).slice(0, 128) : id }];
      })
      : [];
    return { files, skills, ...(agents.length > 0 && { agents }) };
  }

  async mentionFiles(scope: string, prefix: string, signal: AbortSignal) {
    return (await this.mentionChoices(scope, prefix, signal, false))?.files;
  }

  async approveMentionSkill(scope: string, reference: PromptSkillReference, signal: AbortSignal) {
    const choices = await this.mentionChoices(scope, reference.id, signal, true, reference);
    return choices?.skills.length === 1 && choices.skills[0].id === reference.id &&
      choices.skills[0].revision === reference.revision;
  }

  private request(
    payload: Request,
    signal: AbortSignal,
    onStarted?: (session: string) => void,
    onLog?: (frame: SessionLogFrame) => void,
  ): Promise<ResultEvent> {
    signal.throwIfAborted();
    // Use a dedicated authenticated socket so cancellation and turn_end belong to Code.
    const ws = new WebSocket(this.url);
    return new Promise((resolve, reject) => {
      let result: ResultEvent | undefined;
      let error: string | undefined;
      let sent = false;
      let modelProgress: "generating" | "finalizing" | undefined;
      const close = () => {
        if (this.openTurn === ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "cancel" }));
        }
        ws.close();
        reject(Error("Code request cancelled."));
      };
      signal.addEventListener("abort", close, { once: true });
      ws.addEventListener("message", ({ data }) => {
        let event: ChatEvent | { type: "turn_end" };
        try {
          event = JSON.parse(String(data));
        } catch {
          return;
        }
        if (event.type === "connected" && !sent) {
          sent = true;
          // A resumed skill activation is a Code turn like a run.
          const turn = payload.action === "run" ||
            (payload.action === "session.skill" && payload.resume !== false);
          if (
            turn ||
            payload.action === "code_question_attach"
          ) this.openTurn = ws;
          ws.send(
            JSON.stringify({
              type: "coding",
              request: this.interactive && turn
                ? { ...payload, ownerQuestionForms: true }
                : payload,
              supportsOwnerQuestions: this.interactive && turn,
            }),
          );
        } else if (sent && event.type === "owner_question" && this.openTurn === ws) {
          if (event.form) {
            onStarted?.(event.form.session);
            this.showQuestion({
              nonce: event.nonce,
              form: event.form,
              socket: ws,
            });
          } else {
            this.showQuestion({ nonce: event.nonce, message: event.message, socket: ws });
          }
        } else if (
          sent && event.type === "owner_question_invalid" &&
          this.questionNonce === event.nonce &&
          (this.questionSocket === ws || (payload.action === "code_question_reply" &&
            this.detachedQuestion && payload.nonce === event.nonce))
        ) {
          this.questionReply = undefined;
          if (payload.action === "code_question_reply") error = event.message;
          else this.write(printable(event.message));
          if (this.question && payload.action !== "code_question_reply") {
            this.question.answers = [];
            this.question.clipboard = false;
            this.promptQuestion();
          }
        } else if (sent && event.type === "owner_question_closed") {
          if (payload.action === "code_question_reply" && payload.nonce === event.nonce) {
            result = {
              type: "coding_result",
              project: String(payload.project),
              text: "",
            };
            this.removeQuestions(undefined, event.nonce);
          } else {
            this.removeQuestions(ws, event.nonce);
          }
        } else if (sent && event.type === "code_question_unavailable") {
          reject(
            new CodeQuestionUnavailable("There is no pending Code question."),
          );
          ws.close();
        } else if (sent && this.openTurn === ws && event.type === "llm_start") {
          if (modelProgress !== "generating") this.write("Generating…");
          modelProgress = "generating";
        } else if (
          sent && this.openTurn === ws && event.type === "llm_complete"
        ) {
          if (event.hasToolCalls) modelProgress = undefined;
          else {
            if (modelProgress !== "finalizing") this.write("Finalizing…");
            modelProgress = "finalizing";
          }
        } else if (sent && event.type === "tool_call") {
          modelProgress = undefined;
          this.write("Running " + printable(event.name));
        } else if (sent && event.type === "coding_steered") {
          this.sendingGuidance = false;
          this.write("Guidance added to the current turn.");
        } else if (
          sent && event.type === "coding_started" &&
          (payload.action === "run" || payload.action === "session.skill")
        ) {
          if (!event.requestId || event.requestId === payload.requestId) {
            onStarted?.(event.session);
          }
        } else if (sent && event.type === "coding_session_log" && onLog) {
          if (
            event.project !== payload.project ||
            event.session !== payload.session
          ) {
            reject(
              Error("The event belongs to a different Code conversation."),
            );
            ws.close();
            return;
          }
          try {
            onLog(event.frame);
          } catch (error) {
            reject(error);
            ws.close();
          }
        } else if (sent && event.type === "coding_result") {
          result = event;
        } else if (sent && event.type === "error") {
          error = event.message;
          if (
            "codeTransitionConflict" in event &&
            event.codeTransitionConflict === true
          ) {
            this.write(
              "Use /code recover-revert to inspect the interrupted change.",
            );
          }
        } else if (sent && event.type === "coding_steer_rejected") {
          this.sendingGuidance = false;
          this.write(printable(event.message));
        } else if (sent && event.type === "turn_end") {
          if (!error && result) resolve(result);
          else reject(Error(error ?? "The gateway returned no Code result."));
          ws.close();
        }
      });
      ws.addEventListener("close", () => {
        if (this.openTurn === ws) {
          this.openTurn = undefined;
          this.sendingGuidance = false;
        }
        this.removeQuestions(ws);
        signal.removeEventListener("abort", close);
        reject(new CodeConnectionLost("The Code connection closed."));
      }, { once: true });
      ws.addEventListener(
        "error",
        () => reject(new CodeConnectionLost("The Code connection failed.")),
        { once: true },
      );
    });
  }

  private async choose(signal: AbortSignal, query?: string) {
    this.choices = [];
    if (query !== undefined && query.length < 3) {
      this.write("Enter at least three characters to search GitHub.");
      return;
    }
    const list = await this.request({ action: "code_repositories", query }, signal);
    const repositories = JSON.parse(list.text).repositories as RepositoryChoice[];
    const workspaces: Workspace[] = query === undefined
      ? JSON.parse((await this.request({ action: "code_workspaces" }, signal)).text).workspaces
      : [];
    this.choices = [...workspaces, ...repositories];
    if (!this.choices.length) {
      this.write("No repositories found. Enter ?SEARCH to search GitHub.");
      return;
    }
    this.write(
      printable(
        [
          "Select a repository or resume a workspace by number.",
          "Enter ?SEARCH to find a repository. Use NUMBER --branches to list branches, or NUMBER [--branch NAME] [--fork] to start.",
          ...this.choices.map((choice, i) =>
            (i + 1) + ". " +
            ("name" in choice
              ? choice.name
              : "Resume " + choice.repository + " (" + choice.project + ")")
          ),
        ].join("\n"),
      ),
    );
  }

  private async openRepository(choice: RepositoryChoice, options: string[], signal: AbortSignal): Promise<Workspace | undefined> {
    const repository = choice.name;
    if (options[0] === "--branches") {
      const query = options.slice(1).join(" ");
      const result = JSON.parse((await this.request({ action: "code_branches", repository, query }, signal)).text);
      this.write(printable(result.branches.join("\n") || "No matching branches."));
      return;
    }
    let branch: string | undefined;
    let fork = false;
    for (let index = 0; index < options.length; index++) {
      const option = options[index];
      if (option === "--fork" && !fork) fork = true;
      else if (option === "--branch" && !branch && codeBranchName(options[index + 1])) {
        branch = options[++index];
      } else {
        this.write("Use NUMBER [--branch NAME] [--fork].");
        return;
      }
    }
    if (branch === undefined && (choice.defaultBranch || fork)) {
      if (choice.defaultBranch === "main") branch = "main";
      else {
        const result = JSON.parse((await this.request({ action: "code_branches", repository, page: 1 }, signal)).text);
        branch = preferredCodeBranch(new Set<string>(result.branches), result.defaultBranch);
        if (!branch) throw Error("No branch is available for this repository.");
      }
    }
    let target = repository;
    if (fork) {
      const result = await this.request({ action: "code_fork", repository, branch }, signal);
      let destination = JSON.parse(result.text);
      target = destination.repository;
      if (!repositorySlug(target) || destination.branch !== branch) {
        throw Error("The fork destination changed.");
      }
      // Poll the fork already created. Never repeat the creation on a timeout.
      const deadline = Date.now() + 60_000;
      while (destination.status === "pending" && Date.now() < deadline) {
        await delay(1000, undefined, { signal });
        destination = JSON.parse((await this.request({ action: "code_fork_status", repository: target, branch }, signal)).text);
        if (destination.repository !== target || destination.branch !== branch) {
          throw Error("The fork destination changed.");
        }
      }
      if (destination.status !== "ready") {
        throw Error("The fork is unavailable or still being prepared.");
      }
    }
    this.write("Syncing " + printable(target) + "…");
    return JSON.parse((await this.request({ action: "code_start", repository: target, branch }, signal)).text) as Workspace;
  }

  /** `/code usage [context|stats [all]|raw]` for the selected classified workspace. */
  private async usageCommand(
    scope: CodeScope,
    arg: string,
    signal: AbortSignal,
  ) {
    const [view = "", option, extra] = arg.split(/\s+/).filter(Boolean);
    const all = view === "stats" && option === "all";
    if (
      extra || !["", "context", "stats", "raw"].includes(view) ||
      (option && !all)
    ) {
      this.write("Use /code usage [context|stats [all]|raw].");
      return;
    }
    if (view === "context" && !this.session) {
      this.write(
        "Select a Code conversation before viewing its context usage.",
      );
      return;
    }
    if (view === "raw") {
      const result = await this.request({
        action: "usage",
        ...scope,
        session: this.session,
      }, signal);
      this.write(printable(result.text || "No usage recorded."));
      return;
    }
    const session = all ? undefined : this.session;
    if (session && (view === "" || view === "context")) {
      const result = await this.request({
        action: "usage",
        view: "context",
        ...scope,
        session,
      }, signal);
      this.write(printable(formatContextUsage(JSON.parse(result.text))));
      if (view === "context") return;
    }
    const result = await this.request({
      action: "usage",
      view: "stats",
      ...scope,
      ...(session ? { session } : {}),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
      tools: "detail",
    }, signal);
    this.write(printable(formatUsageStats(JSON.parse(result.text), !!session)));
  }

  private sessionList(
    list: {
      sessions: string[];
      metadata?: { id: string; title: string; archived?: boolean }[];
    },
  ) {
    return printable(
      list.metadata?.map((row) =>
        row.id + "  " + row.title + (row.archived ? "  (archived)" : "")
      ).join("\n") ??
        list.sessions.join("\n"),
    ) || "No matching sessions.";
  }

  /**
   * Build a `sessions` request. Plain `/code sessions [SEARCH]` keeps the
   * unpaginated request; flags opt into ordered, filtered pages.
   */
  private sessionsRequest(
    scope: CodeScope,
    arg: string,
  ): { payload: Request; global: boolean } {
    const words = arg.split(/\s+/).filter(Boolean);
    const page: Record<string, unknown> = {};
    let paged = false;
    let global = false;
    let step: "previous" | "next" | undefined;
    let index = 0;
    for (; index < words.length && words[index].startsWith("--"); index++) {
      const flag = words[index];
      paged = true;
      if (flag === "--global") {
        if (global) throw Error(sessionsUsage);
        global = true;
      } else if (flag === "--next" || flag === "--previous") {
        if (step || page.cursor) throw Error(sessionsUsage);
        step = flag === "--next" ? "next" : "previous";
      } else if (flag === "--cursor") {
        const token = words[++index];
        if (step || page.cursor || !token || !cursorToken.test(token)) {
          throw Error("Supply a session cursor from a previous page.");
        }
        page.cursor = token;
      } else if (flag === "--limit") {
        const value = words[++index];
        if (!value || !/^\d{1,3}$/.test(value)) throw Error(sessionsUsage);
        page.limit = Number(value);
      } else if (flag === "--asc" || flag === "--desc") {
        if (page.order) throw Error(sessionsUsage);
        page.order = flag.slice(2);
      } else if (flag === "--archived" || flag === "--all") {
        if (page.archived !== undefined || page.includeArchived) {
          throw Error(sessionsUsage);
        }
        if (flag === "--archived") page.archived = true;
        else page.includeArchived = true;
      } else throw Error(sessionsUsage);
    }
    const search = words.slice(index).join(" ");
    if (!paged) {
      return { payload: { action: "sessions", ...scope, query: arg }, global };
    }
    const source = global ? "global" : "local";
    const key = global ? "" : scope.project + "\n" + scope.worktree;
    if (step) {
      const cursors = this.sessionCursors;
      const saved = cursors?.visit === this.visit &&
          cursors.source === source && cursors.scope === key
        ? cursors[step]
        : undefined;
      if (!saved) {
        throw Error(
          "There is no " + step + " page of " + (global ? "global " : "") +
            "sessions.",
        );
      }
      page.cursor = saved;
      page.limit ??= cursors?.limit;
    }
    if (
      page.cursor && (search || page.order || page.archived !== undefined ||
        page.includeArchived)
    ) {
      throw Error("A session cursor keeps its original filters and order.");
    }
    if (global) {
      if (page.limit === 0) throw Error(sessionsUsage);
      // A cursor carries its page's filters and order: send only it and a limit.
      if (page.cursor) {
        return {
          global,
          payload: {
            action: "code_sessions",
            cursor: page.cursor,
            ...(page.limit !== undefined && { limit: page.limit }),
          },
        };
      }
      // A search page always names SEARCH or a limit, so it never reads as
      // the unpaged session inventory.
      const limit = page.limit ?? (search ? undefined : GLOBAL_SESSIONS_LIMIT);
      return {
        global,
        payload: {
          action: "code_sessions",
          ...(search && { search }),
          ...(limit !== undefined && { limit }),
          ...(page.order !== undefined && { order: page.order }),
          ...(page.archived !== undefined && { archived: page.archived }),
          ...(page.includeArchived !== undefined &&
            { includeArchived: page.includeArchived }),
        },
      };
    }
    return {
      global,
      payload: {
        action: "sessions",
        ...scope,
        ...page,
        ...(search && { query: search }),
        ...(page.cursor === undefined && page.order === undefined &&
          { order: "desc" }),
      },
    };
  }

  /**
   * Render one global search page and record which location each session
   * was witnessed at. A fresh search replaces earlier witnesses; a cursor page
   * adds to them, so a session seen at two locations is never opened.
   */
  private showGlobalSessionPage(
    visit: number,
    epoch: number,
    payload: Request,
    reply: unknown,
  ) {
    if (visit !== this.visit || epoch !== this.catalogEpoch || !this.active) {
      return;
    }
    const list = reply && typeof reply === "object"
      ? reply as { sessions?: unknown; cursor?: unknown }
      : undefined;
    if (!list || !Array.isArray(list.sessions)) {
      throw Error("The gateway returned an invalid Code session list.");
    }
    const continued = payload.cursor !== undefined &&
      this.globalResults?.visit === visit;
    const rows = continued
      ? this.globalResults!.rows
      : new Map<string, GlobalWitness>();
    const lines: string[] = [];
    let omitted = 0;
    const oneLine = (value: string, max: number) =>
      printable(value).replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, max);
    for (const entry of list.sessions) {
      const row = entry && typeof entry === "object"
        ? entry as Record<string, unknown>
        : {};
      const { project, worktree, repository, classification, session, title } =
        row;
      const id = typeof session === "string" && permissionId.test(session)
        ? session.toLowerCase()
        : undefined;
      if (
        !id || typeof session !== "string" || typeof project !== "string" ||
        !codingNamePattern.test(project) || typeof worktree !== "string" ||
        !codingNamePattern.test(worktree) || !repositorySlug(repository) ||
        typeof classification !== "string" ||
        !/^[A-Z][A-Z_]{0,31}$/.test(classification) ||
        (title !== undefined && typeof title !== "string") ||
        (row.archived !== undefined && typeof row.archived !== "boolean")
      ) {
        omitted++;
        // An id beside an unreadable location can never be opened by guess.
        if (id) rows.set(id, "ambiguous");
        continue;
      }
      const seen = rows.get(id);
      if (seen === undefined) {
        rows.set(id, { project, worktree, repository, session });
      } else if (
        typeof seen !== "object" || seen.project !== project ||
        seen.worktree !== worktree || seen.repository !== repository
      ) rows.set(id, "ambiguous");
      lines.push(
        session + "  " +
          (oneLine(typeof title === "string" ? title : "", 200) || "Untitled") +
          "  · " +
          oneLine(repository, 200) + " (" + project + ") · " + worktree +
          (row.archived ? "  (archived)" : ""),
      );
    }
    this.globalResults = { visit, rows };
    this.write(lines.join("\n") || "No matching sessions.");
    if (omitted) {
      this.write(
        omitted + " result" + (omitted === 1 ? " was" : "s were") +
          " omitted because the location is unreadable.",
      );
    }
    if (lines.length) this.write("Open a result with /code SESSION_ID.");
    const cursor = list.cursor && typeof list.cursor === "object"
      ? list.cursor as { previous?: unknown; next?: unknown }
      : undefined;
    const valid = (value: unknown) =>
      typeof value === "string" && cursorToken.test(value) ? value : undefined;
    const previous = valid(cursor?.previous);
    const next = valid(cursor?.next);
    this.sessionCursors = cursor
      ? {
        visit,
        source: "global",
        scope: "",
        limit: typeof payload.limit === "number" ? payload.limit : undefined,
        previous,
        next,
      }
      : undefined;
    if (previous) this.write("Previous page: /code sessions --global --previous");
    if (next) this.write("Next page: /code sessions --global --next");
  }

  /**
   * `/code SESSION_ID` for a session witnessed only by the global search at
   * another location. The destination gateway authorizes the selected session
   * before anything local changes; a stale reply never switches. Returns false
   * when the id is not a global result outside the selected checkout.
   */
  private async openGlobalSession(
    scope: CodeScope,
    id: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const key = id.toLowerCase();
    // The conversation explicitly selected in this checkout, including after
    // a confirmed move, is reopened where it is selected; a global witness may
    // be stale. Only a move whose outcome is unknown lets a global search
    // issued after it locate the conversation.
    if (this.session?.toLowerCase() === key && !this.moveOutcomeUnknown()) {
      return false;
    }
    const results = this.globalResults;
    if (!results || results.visit !== this.visit) return false;
    const found = results.rows.get(key);
    if (found === undefined) return false;
    if (found === "ambiguous") {
      throw Error(
        "That session was listed at more than one location or at an unreadable one. Search again with /code sessions --global before opening it.",
      );
    }
    if (found === "unavailable") {
      throw Error(
        "That session could not be opened. Search again with /code sessions --global before opening it.",
      );
    }
    if (found.project === scope.project && found.worktree === scope.worktree) {
      return false;
    }
    const visit = this.visit;
    const prior = this.workspace;
    const priorSession = this.session;
    const current = () =>
      this.visit === visit && this.active && this.workspace === prior &&
      this.session === priorSession && this.globalResults === results &&
      results.rows.get(key) === found;
    const ignore = () => {
      this.write("Ignored a Code session result that is no longer current.");
      return true;
    };
    const destination: Workspace = {
      project: found.project,
      worktree: found.worktree,
      repository: found.repository,
    };
    let history: ResultEvent;
    try {
      history = await this.request({
        action: "history",
        project: destination.project,
        worktree: destination.worktree,
        session: found.session,
      }, signal);
      if (!current()) return ignore();
      const parsed = JSON.parse(history.text);
      // The history reply names its project; it has no worktree field.
      if (
        history.project !== destination.project ||
        (history.session !== undefined &&
          String(history.session).toLowerCase() !== key) ||
        !parsed || typeof parsed !== "object" || !Array.isArray(parsed.entries)
      ) throw Error("The gateway returned an invalid Code session history.");
    } catch (error) {
      // A denied or invalid destination is never retried by guess. A lost
      // connection or cancellation decided nothing: the row stays eligible
      // for an explicit retry, which asks the destination to authorize again.
      if (
        current() && !(error instanceof CodeConnectionLost) && !signal.aborted
      ) results.rows.set(key, "unavailable");
      throw error;
    }
    await this.releaseTerminal();
    if (!current()) return ignore();
    this.workspace = destination;
    this.invalidateSessionCatalog();
    this.session = undefined;
    this.pendingSessionSelection = false;
    this.worktreeReview = undefined;
    this.moveReview = undefined;
    this.queuedMove = undefined;
    this.unconfirmedMove = undefined;
    this.turnPreview = undefined;
    this.recoveryToken = undefined;
    this.write(
      "Code · " + printable(destination.repository) + " · " +
        printable(destination.worktree),
    );
    await this.resumeSavedSession(
      { project: destination.project, worktree: destination.worktree },
      found.session,
      signal,
      true,
      history,
    );
    return true;
  }

  /**
   * Whether the selected conversation has a move from this checkout whose
   * commit was sent but never confirmed or refuted.
   */
  private moveOutcomeUnknown(): boolean {
    const direct = this.unconfirmedMove;
    if (direct && this.moveBound(direct)) return true;
    const queued = this.queuedMove;
    return !!queued && !queued.token && this.moveBound(queued);
  }

  /**
   * Discard global witnesses and saved page cursors when the selected
   * checkout or session location changes, or a new first page is requested.
   */
  private invalidateSessionCatalog() {
    this.catalogEpoch++;
    this.globalResults = undefined;
    this.sessionCursors = undefined;
  }

  private showSessionPage(
    scope: CodeScope,
    list: {
      sessions: string[];
      metadata?: { id: string; title: string; archived?: boolean }[];
      cursor?: { previous?: unknown; next?: unknown };
    },
    limit?: unknown,
  ) {
    this.write(this.sessionList(list));
    if (!list.cursor) {
      this.sessionCursors = undefined;
      return;
    }
    const valid = (value: unknown) =>
      typeof value === "string" && cursorToken.test(value) ? value : undefined;
    const previous = valid(list.cursor.previous);
    const next = valid(list.cursor.next);
    this.sessionCursors = {
      visit: this.visit,
      source: "local",
      scope: scope.project + "\n" + scope.worktree,
      limit: typeof limit === "number" ? limit : undefined,
      previous,
      next,
    };
    if (previous) this.write("Previous page: /code sessions --previous");
    if (next) this.write("Next page: /code sessions --next");
  }

  private async showHistory(
    scope: { project: string; worktree: string },
    session: string,
    signal: AbortSignal,
    includeReceipt = true,
    authorized?: ResultEvent,
  ) {
    const result = authorized ?? await this.request({
      action: "history",
      project: scope.project,
      worktree: scope.worktree,
      session,
    }, signal);
    this.session = session;
    this.pendingSessionSelection = false;
    this.write("Session " + printable(session));
    const history = JSON.parse(result.text);
    for (const entry of history.entries) {
      this.write(printable((entry.compaction === true ? "Checkpoint" : entry.role) + ": " + entry.content));
    }
    this.showSelection(history.selection);
    if (includeReceipt && history.lastTurn) {
      this.reportReceipt(history.lastTurn);
    }
    return history.lastTurn as CodePromptReceipt | undefined;
  }

  private async sessionEvents(
    scope: CodeScope,
    session: string,
    after: number,
    follow: boolean,
    signal: AbortSignal,
  ) {
    let cursor = after;
    let failures = 0;
    const print = (frame: SessionLogFrame) => {
      if (frame.kind === "gap") {
        if (!Number.isSafeInteger(frame.cursor) || frame.cursor <= cursor) {
          throw Error("The gateway sent an invalid event cursor.");
        }
        cursor = frame.cursor;
        this.write("Earlier session events are no longer retained.");
        return;
      }
      if (frame.kind === "synced") {
        if (frame.cursor !== cursor) {
          throw Error("The gateway sent an invalid event cursor.");
        }
        failures = 0;
        return;
      }
      if (frame.kind !== "event" || frame.event.sequence !== cursor + 1) {
        throw Error("The gateway sent session events out of order.");
      }
      const event = frame.event;
      cursor = event.sequence;
      const detail = event.type === "turn.finished"
        ? " " + event.outcome
        : event.type === "message.published"
        ? " " + event.messageId
        : event.type === "turn.started" && event.requestId
        ? " " + event.requestId
        : "";
      this.write(printable(`${cursor}  ${event.type}${detail}`));
    };
    do {
      try {
        const result = await this.request(
          {
            ...scope,
            action: "session.log",
            session,
            after: cursor,
            follow,
          },
          signal,
          undefined,
          print,
        );
        if (JSON.parse(result.text).cursor !== cursor) {
          throw Error(
            "The gateway ended the session log at an unexpected cursor.",
          );
        }
      } catch (error) {
        if (
          !follow || !(error instanceof CodeConnectionLost) || signal.aborted ||
          ++failures > 5
        ) throw error;
        await delay(Math.min(500 * 2 ** (failures - 1), 5_000), undefined, {
          signal,
        });
      }
    } while (follow && !signal.aborted);
  }

  /** Report a session's saved agent and model; they replace local choices. */
  private showSelection(selection: unknown) {
    this.model = undefined;
    this.agent = undefined;
    if (!selection || typeof selection !== "object") return;
    const { model, agent, problem } = selection as Record<string, unknown>;
    const parts = [
      typeof model === "string" && "model " + model,
      typeof agent === "string" && "agent " + agent,
    ].filter((part): part is string => !!part);
    if (parts.length) this.write(printable("Session " + parts.join(" · ")));
    if (typeof problem === "string") this.write(printable(problem));
  }

  /**
   * `/code model` and `/code agent`. With a selected session the choice is
   * saved through `session.switchModel` or `session.switchAgent`, so it
   * survives reconnects; otherwise it applies to the next new session.
   */
  private async select(
    scope: CodeScope,
    field: "model" | "agent",
    value: string,
    signal: AbortSignal,
  ) {
    if (field === "agent" && value && !/^[a-z][a-z0-9_-]{0,63}$/.test(value)) {
      throw Error("Use /code agent PROFILE_ID, or /code agent to clear it.");
    }
    if (!this.session) {
      if (field === "model") this.model = value || undefined;
      else this.agent = value || undefined;
      this.write(
        value
          ? "Selected " + field + " " + printable(value)
          : field === "model"
          ? "Using the configured repository model."
          : "Using the configured repository agent.",
      );
      return;
    }
    const result = await this.request({
      ...scope,
      action: field === "model" ? "session.switchModel" : "session.switchAgent",
      session: this.session,
      [field]: value || null,
    }, signal);
    const saved = (JSON.parse(result.text) as Record<string, unknown>)[field];
    if (field === "model") this.model = undefined;
    else this.agent = undefined;
    this.write(
      typeof saved === "string"
        ? "Session " + field + " " + printable(saved)
        : "Session " + field + " cleared.",
    );
  }

  /**
   * `/code env [KEY=VALUE ...]` replaces the selected session's command
   * environment through upstream `session.environment`; `/code env` alone
   * restores the sandbox baseline. The gateway validates every variable.
   */
  private async environmentCommand(
    scope: CodeScope,
    arg: string,
    signal: AbortSignal,
  ) {
    const session = this.session;
    if (!session) {
      throw Error("Select a Code conversation before setting its environment.");
    }
    const variables: Record<string, string> = {};
    for (const word of arg.split(/\s+/).filter(Boolean)) {
      const match = /^([A-Za-z_][A-Za-z0-9_]{0,63})=(\S+)$/.exec(word);
      if (!match || Object.hasOwn(variables, match[1])) {
        throw Error("Use /code env KEY=VALUE ..., or /code env to clear it.");
      }
      variables[match[1]] = match[2];
    }
    await this.request({
      ...scope,
      action: "session.environment",
      session,
      variables,
    }, signal);
    const names = Object.keys(variables);
    this.write(
      names.length
        ? "Session environment set: " + printable(names.join(", ")) + "."
        : "Session environment restored to the sandbox baseline.",
    );
  }

  private async transcriptAction(
    scope: CodeScope,
    action: string,
    arg: string,
    signal: AbortSignal,
  ) {
    if (action === "import") {
      if (!arg) throw Error("Use /code import FILE.");
      using file = await Deno.open(arg, { read: true });
      const stat = await file.stat();
      if (!stat.isFile || stat.size > FULL_TRANSCRIPT_LIMIT) {
        throw Error("Choose a JSON transcript up to 8 MB.");
      }
      const buffer = new Uint8Array(stat.size + 1);
      let length = 0;
      while (length < buffer.length) {
        const count = await file.read(buffer.subarray(length));
        if (count === null) break;
        length += count;
      }
      if (length > stat.size) {
        throw Error("The transcript changed while it was being read.");
      }
      const transcript: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, length),
        ),
      );
      const result = await this.request({
        ...scope,
        action,
        transcript,
        upload: true,
      }, signal);
      await this.showHistory(scope, JSON.parse(result.text).session, signal);
      return;
    }
    const session = this.session;
    if (!session) throw Error("Select a Code conversation first.");
    if (action === "export") {
      if (!arg) throw Error("Use /code export FILE.");
      const result = await this.request({
        ...scope,
        action,
        session,
        full: true,
      }, signal);
      await Deno.writeTextFile(arg, result.text, { createNew: true });
      this.write("Transcript exported.");
      return;
    }
    if (action === "message") {
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(arg)) {
        throw Error("Use /code message ID.");
      }
      const result = await this.request({
        ...scope,
        action,
        session,
        messageId: arg,
      }, signal);
      this.write(
        printable(JSON.stringify(JSON.parse(result.text).message, null, 2)),
      );
      return;
    }
    const eventArgs = /^--(events|follow)(?:\s+(\d+))?$/.exec(arg);
    if (eventArgs) {
      await this.sessionEvents(
        scope,
        session,
        eventArgs[2] ? Number(eventArgs[2]) : -1,
        eventArgs[1] === "follow",
        signal,
      );
      return;
    }
    if (arg && !/^\d+$/.test(arg)) {
      throw Error(
        "Use /code log [AFTER] or /code log --events|--follow [AFTER].",
      );
    }
    const result = await this.request({
      ...scope,
      action: "log",
      session,
      ...(arg && { after: Number(arg) }),
    }, signal);
    const { entries, nextAfter } = JSON.parse(result.text);
    for (const entry of entries) {
      this.write(
        `${entry.sequence}  ${printable(entry.message_id)}  ${
          printable(entry.role)
        }: ${printable(entry.content)}`,
      );
    }
    if (!entries.length) this.write("No transcript entries.");
    if (nextAfter !== undefined) {
      this.write("Continue with /code log " + nextAfter);
    }
  }

  /**
   * `/code copy`, upstream `messages.copy`: re-read the selected session's
   * authorized history and copy the latest visible assistant reply through
   * the terminal clipboard. Only typed input in an interactive terminal.
   */
  private async copyLastReply(
    scope: CodeScope,
    arg: string,
    pasted: boolean,
    signal: AbortSignal,
  ) {
    if (arg) throw Error("Use /code copy.");
    if (!this.interactive || pasted) {
      throw Error("Type /code copy in an interactive terminal to copy the last reply.");
    }
    const session = this.session;
    if (!session || this.pendingSessionSelection) {
      throw Error("Select a Code conversation first.");
    }
    const visit = this.visit;
    const workspace = this.workspace;
    const result = await this.request({
      action: "history",
      project: scope.project,
      worktree: scope.worktree,
      session,
    }, signal);
    if (
      signal.aborted || this.visit !== visit || !this.active ||
      this.workspace !== workspace || this.session !== session
    ) {
      this.write("Ignored a Code session result that is no longer current.");
      return;
    }
    const history: unknown = JSON.parse(result.text);
    const entries = history && typeof history === "object"
      ? (history as Record<string, unknown>).entries
      : undefined;
    if (
      result.project !== scope.project ||
      (result.session !== undefined &&
        String(result.session).toLowerCase() !== session.toLowerCase()) ||
      !Array.isArray(entries)
    ) throw Error("The gateway returned an invalid Code session history.");
    let text = "";
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index] as Record<string, unknown> | null;
      if (
        entry && typeof entry === "object" && entry.role === "assistant" &&
        !entry.toolProgress && typeof entry.content === "string"
      ) {
        const visible = clipboardText(entry.content);
        if (visible.trim()) {
          text = visible;
          break;
        }
      }
    }
    if (!text) {
      this.write("No assistant reply to copy.");
      return;
    }
    const copied = this.clipboardWriter.write(text);
    this.write(
      copied.ok
        ? "Sent the last reply (" + copied.characters +
          " characters) to the terminal clipboard."
        : printable(copied.reason),
    );
  }

  private reportReceipt(receipt: CodePromptReceipt) {
    this.write("Last coding turn: " + printable(receipt.outcome));
    if (receipt.outcome === "interrupted") {
      this.write(
        "The gateway did not record a final outcome. Check the checkout for changes before submitting another prompt.",
      );
    }
    if (receipt.snapshot) {
      this.write("Undo snapshot " + printable(receipt.snapshot));
    }
  }

  private async receipt(
    scope: CodeScope,
    requestId: string,
    signal: AbortSignal,
  ) {
    const result = await this.request({
      action: "turn_receipt",
      ...scope,
      requestId,
    }, signal);
    return (JSON.parse(result.text) as { receipt: CodePromptReceipt | null })
      .receipt;
  }

  private async recover(scope: CodeScope, signal: AbortSignal) {
    const requestId = this.unresolvedRequest;
    if (!requestId) return;
    const receipt = await this.receipt(scope, requestId, signal);
    if (!receipt) {
      this.write("The gateway has no record of accepting the prompt.");
      this.unresolvedRequest = undefined;
      return;
    }
    if (receipt.outcome === "pending" || receipt.outcome === "running") {
      this.reportReceipt(receipt);
      this.write("Use /code status to check this turn.");
      return;
    }
    this.unresolvedRequest = undefined;
    this.reportReceipt(receipt);
    if (receipt.resumable) {
      this.write(
        "Resume this checkpoint with /code resume-turn " +
          printable(requestId) + ".",
      );
    }
    if (receipt.delivered === false) {
      this.write("The Code prompt remains queued.");
    }
    if (receipt.session) {
      try {
        await this.showHistory(scope, receipt.session, signal, false);
      } catch (error) {
        // A crash after admission can precede the first stored message.
        this.write(
          printable(
            error instanceof Error
              ? error.message
              : "Session history is unavailable.",
          ),
        );
      }
    }
  }

  private runPayload(
    scope: CodeScope,
    prompt: string,
    clipboard: boolean,
    session = this.session,
    selection?: CliCodeSkillSelection,
  ): CodeRun {
    const selected = selection?.skills ?? [];
    if (selected.length && (!session || selection?.scope !== this.mentionScope() ||
      selection?.scope !== JSON.stringify([scope.project, scope.worktree, session]) ||
      selected.length > MAX_PROMPT_SKILLS ||
      new Set(selected.map(({ id }) => id)).size !== selected.length ||
      selected.some((reference) => !parsePromptSkillReference({ id: reference.id, revision: reference.revision }) ||
        !isCliCodeSkillMention(prompt, reference)) ||
      mentionedSkills(selected, prompt).length !== selected.length)) {
      throw Error("Choose the skills again in the open Code conversation.");
    }
    const checkoutPrompt = [...selected].sort((a, b) => b.start - a.start)
      .reduce((text, { start, end }) => text.slice(0, start) + " " + text.slice(end), prompt);
    const checkoutFiles = session ? checkoutMentionReferences(checkoutPrompt) : [];
    return {
      action: "run",
      ...scope,
      requestId: crypto.randomUUID(),
      session,
      mode: this.mode,
      ...(!session && this.model && { model: this.model }),
      ...(!session && this.agent && { agent: this.agent }),
      prompt,
      clipboard,
      ...(checkoutFiles.length && { checkoutFiles }),
      ...(selected.length && { promptSkills: selected.map(({ id, revision }) => ({ id, revision })) }),
    };
  }

  private async withBatch(
    scope: CodeScope,
    run: (batch: CodeBatch) => Promise<void>,
    holdWrites = false,
  ) {
    const batch: CodeBatch = {
      scope,
      ready: Promise.withResolvers(),
      writesReady: Promise.withResolvers(),
      writes: Promise.resolve(),
      pendingWrites: 0,
      added: false,
    };
    if (this.session) batch.ready.resolve(this.session);
    if (!holdWrites) batch.writesReady.resolve();
    this.batch = batch;
    try {
      await run(batch);
    } finally {
      batch.ready.resolve(undefined);
      batch.writesReady.resolve();
      this.batch = undefined;
      await batch.writes;
    }
  }

  private async queueRun(scope: CodeScope, session: string, entry: CodeRun) {
    await this.request({
      action: "prompt_queue",
      operation: "add",
      ...scope,
      session,
      queueId: entry.requestId,
      entry: { ...entry, session },
    }, AbortSignal.timeout(30_000));
    this.write("Code prompt queued.");
  }

  private async queueFollowup(
    batch: CodeBatch,
    line: string,
    clipboard: boolean,
    selection?: CliCodeSkillSelection,
  ) {
    if (batch.pendingWrites >= 10) {
      this.write("The prompt queue is full.");
      return;
    }
    const report = (error: unknown) => {
      const reason = error instanceof Error
        ? error.message
        : "The gateway did not save it.";
      this.write("Code prompt was not queued. " + printable(reason));
    };
    let entry: CodeRun;
    try {
      // Bind typed input and skill choices before a later question can take
      // over the editor. Follow-ups inherit the admitted session's selection.
      const { model: _model, agent: _agent, ...prepared } = this.runPayload(
        batch.scope,
        line,
        clipboard,
        this.session,
        selection,
      );
      const checkoutFiles = prepared.session ? [] : checkoutMentionReferences(line);
      entry = { ...prepared, ...(checkoutFiles.length && { checkoutFiles }) };
    } catch (error) {
      report(error);
      return;
    }
    batch.pendingWrites++;
    batch.writes = batch.writes.then(async () => {
      await batch.writesReady.promise;
      const session = await batch.ready.promise;
      if (!session) throw Error("The gateway did not open a Code session.");
      if (entry.session && entry.session !== session) {
        throw Error("The Code conversation changed before this prompt was queued.");
      }
      await this.queueRun(batch.scope, session, entry);
      batch.added = true;
    }).catch(report).finally(() => batch.pendingWrites--);
    await batch.writes;
  }

  /** `/code skill ID` during a turn: append the activation without resuming. */
  private async queueSkillFollowup(batch: CodeBatch, id: string) {
    if (batch.pendingWrites >= 10) {
      this.write("The prompt queue is full.");
      return;
    }
    const requestId = crypto.randomUUID();
    const mode = this.mode;
    batch.pendingWrites++;
    batch.writes = batch.writes.then(async () => {
      await batch.writesReady.promise;
      const session = await batch.ready.promise;
      if (!session) throw Error("The gateway did not open a Code session.");
      await this.request({
        ...batch.scope,
        action: "session.skill",
        session,
        id,
        requestId,
        mode,
        resume: false,
      }, AbortSignal.timeout(30_000));
      this.write("Code skill queued.");
      batch.added = true;
    }).catch((error) => {
      const reason = error instanceof Error
        ? error.message
        : "The gateway did not save it.";
      this.write("Code skill was not queued. " + printable(reason));
    }).finally(() => batch.pendingWrites--);
    await batch.writes;
  }

  private async queued(scope: CodeScope, session: string, signal: AbortSignal) {
    const result = await this.request({
      action: "prompt_queue",
      operation: "list",
      ...scope,
      session,
    }, signal);
    const { items } = JSON.parse(result.text) as {
      items: readonly QueuedPrompt<CodeRun>[];
    };
    if (!Array.isArray(items)) {
      throw Error("The gateway returned an invalid Code prompt queue.");
    }
    for (const { id, value } of items) {
      if (
        typeof id !== "string" || value?.requestId !== id ||
        value.action !== "run" ||
        value.project !== scope.project || value.worktree !== scope.worktree ||
        value.session !== session
      ) {
        throw Error("A queued prompt belongs to a different Code session.");
      }
    }
    return items;
  }

  private async editQueue(
    scope: CodeScope,
    session: string,
    args: string,
    clipboard: boolean,
    signal: AbortSignal,
  ) {
    if (/^cancel(?:\s|$)/.test(args)) {
      const id = args.slice("cancel".length).trim();
      if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)) {
        throw Error("Use /code queue cancel ID.");
      }
      const result = await this.request({
        action: "prompt_queue",
        operation: "cancel",
        ...scope,
        session,
        queueId: id,
      }, signal);
      this.write(
        JSON.parse(result.text).cancelled
          ? "Code prompt cancelled."
          : "The queued prompt is unavailable.",
      );
      return;
    }
    const items = await this.queued(scope, session, signal);
    if (!args.trim()) {
      this.write(
        items.length
          ? items.map(({ id, value }) =>
            id + "  " + (value.source === "synthetic" ? "[synthetic] " : "") +
            printable(
              typeof value.skill === "string"
                ? "/code skill " + value.skill
                : codePromptText({ ...value, prompt: value.prompt ?? "" }).text
                  .split("\n", 1)[0],
            )
          ).join("\n")
          : "The prompt queue is empty.",
      );
      return;
    }
    const match = /^(\S+)[ \t]+([\s\S]+)$/.exec(args);
    const item = items.find(({ id }) => id === match?.[1]);
    if (!match || !item) {
      throw Error("Use /code queue ID followed by the replacement prompt.");
    }
    const previousSkills = Array.isArray(item.value.promptSkills)
      ? item.value.promptSkills.flatMap((value: unknown) => {
        const skill = parsePromptSkillReference(value);
        return skill ? [skill] : [];
      })
      : [parsePromptSkillReference(item.value.promptSkill)].filter((skill) => skill !== undefined);
    if (mentionedSkills(previousSkills, match[2]).length) {
      throw Error("Remove the selected skill mentions before replacing this queued prompt.");
    }
    await this.request({
      action: "prompt_queue",
      operation: "edit",
      ...scope,
      session,
      queueId: item.id,
      version: item.version ?? 0,
      entry: { text: match[2], clipboard },
    }, signal);
    this.write("Code prompt updated.");
  }

  private async acknowledgeQueued(
    run: Pick<CodeRun, "project" | "worktree" | "requestId">,
    session: string,
    signal: AbortSignal,
  ) {
    const result = await this.request({
      action: "prompt_queue",
      operation: "take",
      project: run.project,
      worktree: run.worktree,
      session,
      queueId: run.requestId,
    }, signal);
    return (JSON.parse(result.text) as { item: QueuedPrompt<CodeRun> | null })
      .item;
  }

  private async executeRun(
    batch: CodeBatch,
    run: CodeRun | CodeSkillRun,
    signal: AbortSignal,
    queued = false,
  ): Promise<boolean> {
    const move = this.queuedMove;
    if (move && !move.token && run.session === move.session && this.moveBound(move)) {
      // An earlier unavailable move may settle when this turn clears the source.
      move.settle = true;
    }
    const started = (session: string) => {
      this.model = undefined;
      this.agent = undefined;
      this.session = session;
      batch.ready.resolve(session);
    };
    const payload = queued
      ? {
        ...batch.scope,
        action: "run",
        session: run.session,
        requestId: run.requestId,
        queuedPromptId: run.requestId,
      }
      : run;
    let result: ResultEvent;
    try {
      try {
        result = await this.request(payload, signal, started);
      } catch (error) {
        if (
          !(error instanceof CodeConnectionLost) || !this.interactive ||
          signal.aborted
        ) throw error;
        result = await this.request(
          {
            ...batch.scope,
            action: "code_question_attach",
            requestId: run.requestId,
            session: this.session,
          },
          signal,
          started,
        );
      }
    } catch (error) {
      if (
        error instanceof CodeConnectionLost ||
        error instanceof CodeQuestionUnavailable || signal.aborted
      ) {
        this.unresolvedRequest = run.requestId;
        if (!signal.aborted) {
          await this.recover(batch.scope, signal);
          await this.loadQuestions(batch.scope, signal).catch(() => {});
          return false;
        }
      }
      throw error;
    }
    if (result.admission?.receipt) {
      this.reportReceipt(result.admission.receipt);
      return result.admission.receipt.outcome === "completed" &&
        (!queued || result.admission.receipt.delivered === true);
    }
    if (result.session) {
      started(result.session);
    }
    this.write(printable(result.text));
    if (result.snapshot) {
      this.write("Undo snapshot " + printable(result.snapshot));
    }
    if (queued && run.session) {
      const receipt = await this.receipt(batch.scope, run.requestId, signal);
      if (receipt?.session !== run.session || receipt.delivered !== true) {
        this.write("The Code prompt remains queued.");
        return false;
      }
      await this.acknowledgeQueued(run, run.session, signal);
    }
    return !result.outcome;
  }

  private async drainQueued(batch: CodeBatch, signal: AbortSignal) {
    const session = await batch.ready.promise;
    if (!session) return;
    for (;;) {
      const writes = batch.writes;
      await writes;
      signal.throwIfAborted();
      const next = (await this.queued(batch.scope, session, signal))[0];
      if (!next) {
        if (writes !== batch.writes) continue;
        return;
      }
      const receipt = await this.receipt(batch.scope, next.id, signal);
      if (receipt) {
        if (receipt.session !== session) {
          throw Error(
            "The queued prompt receipt belongs to a different Code session.",
          );
        }
        if (receipt.outcome === "pending" || receipt.outcome === "running") {
          this.write("A queued Code prompt is already being processed.");
          return;
        }
        if (receipt.delivered === undefined) {
          this.reportReceipt(receipt);
          this.write("The Code prompt remains queued.");
          return;
        }
        if (receipt.delivered) {
          const removed = await this.acknowledgeQueued(
            next.value,
            session,
            signal,
          );
          if (!removed) return;
          if (receipt.outcome !== "completed") {
            this.reportReceipt(receipt);
            this.write(
              "Remaining queued prompts are saved. Resume the session to continue.",
            );
            return;
          }
          continue;
        }
      }
      this.write("Running queued Code prompt.");
      if (!await this.executeRun(batch, next.value, signal, true)) return;
    }
  }

  private async resumeSavedSession(
    scope: CodeScope,
    session: string,
    signal: AbortSignal,
    explicit = false,
    authorized?: ResultEvent,
  ) {
    const receipt = await this.showHistory(
      scope,
      session,
      signal,
      true,
      authorized,
    );
    await this.loadQuestions(scope, signal).catch(() => {});
    if (this.questionNonce) return;
    if (
      receipt?.outcome === "pending" || receipt?.outcome === "running" ||
      (receipt && receipt.outcome !== "completed" && !explicit)
    ) return;
    await this.withBatch(scope, (batch) => this.drainQueued(batch, signal));
  }

  private async worktreeCommand(
    scope: CodeScope,
    command: string,
    signal: AbortSignal,
  ) {
    const [operation = "list", target, branchOrFlag, extra] = command.split(
      /\s+/,
    ).filter(Boolean);
    const call = async (
      operation: string,
      parameters: Record<string, unknown> = {},
    ) =>
      JSON.parse(
        (await this.request({
          ...scope,
          action: "code_worktree",
          operation,
          ...parameters,
        }, signal)).text,
      );
    switch (operation) {
      case "list": {
        const { worktrees } = await call("list") as {
          worktrees: { worktree: string; branch?: string }[];
        };
        this.write(
          worktrees.map(({ worktree, branch }) =>
            printable(branch ? worktree + " · " + branch : worktree)
          ).join("\n"),
        );
        return;
      }
      case "branches": {
        const { branches } = await call("branches", {
          query: command.slice(operation.length).trim() || undefined,
        }) as { branches: string[] };
        this.write(
          branches.map(printable).join("\n") || "No matching branches.",
        );
        return;
      }
      case "open":
      case "create": {
        if (
          !target || extra ||
          (operation === "open" ? branchOrFlag : !branchOrFlag)
        ) break;
        if (operation === "create") {
          await call("create", { target, branch: branchOrFlag });
        } else {
          const { worktrees } = await call("list") as {
            worktrees: { worktree: string }[];
          };
          if (!worktrees.some((entry) => entry.worktree === target)) {
            throw Error("Choose an existing worktree.");
          }
        }
        await this.openWorktree(scope, target, signal);
        return;
      }
      case "remove": {
        if (!target || extra || (branchOrFlag && branchOrFlag !== "--apply")) {
          break;
        }
        if (!branchOrFlag) {
          const { preview } = await call("remove", { target }) as {
            preview: { token: string; sessions: number };
          };
          this.worktreeReview = {
            project: scope.project,
            worktree: target,
            token: preview.token,
          };
          this.write(
            printable(
              `Remove ${target} and delete its ${preview.sessions} saved sessions, queued prompts, and snapshots with /code worktree remove ${target} --apply.`,
            ),
          );
          return;
        }
        const review = this.worktreeReview;
        if (
          !review || review.project !== scope.project ||
          review.worktree !== target
        ) {
          throw Error("Review that worktree before removing it.");
        }
        await call("remove", { target, token: review.token, apply: true });
        this.worktreeReview = undefined;
        if (scope.worktree === target) {
          this.terminal = undefined;
          await this.openWorktree(scope, "main", signal);
        }
        this.write("Removed " + printable(target) + ".");
        return;
      }
    }
    this.write(
      "Use /code worktree followed by list, branches, open NAME, create NAME BRANCH, or remove NAME [--apply].",
    );
  }

  private async resumeTurn(
    scope: CodeScope,
    requestId: string,
    signal: AbortSignal,
  ) {
    if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(requestId)) {
      throw Error("Use /code resume-turn REQUEST_ID.");
    }
    const receipt = await this.receipt(scope, requestId, signal);
    if (
      !receipt?.resumable || (this.session && this.session !== receipt.session)
    ) {
      throw Error("The selected Code request has no safe continuation.");
    }
    const session = receipt.session;
    let result: ResultEvent;
    try {
      result = await this.request(
        {
          ...scope,
          action: "session.resume",
          session,
          requestId,
          ownerQuestionForms: true,
        },
        signal,
        () => {
          this.session = session;
        },
      );
    } catch (error) {
      if (error instanceof CodeConnectionLost || signal.aborted) {
        this.unresolvedRequest = requestId;
      }
      throw error;
    }
    this.session = session;
    this.pendingSessionSelection = false;
    this.write(printable(result.text));
    if (result.snapshot) {
      this.write("Undo snapshot " + printable(result.snapshot));
    }
  }

  private async moveCommand(
    scope: CodeScope,
    command: string,
    signal: AbortSignal,
  ) {
    const words = command.split(/\s+/).filter(Boolean);
    if (["--queue", "--status", "--cancel"].includes(words[1])) {
      if (this.moveRequest) throw Error("A Code move request is already in progress.");
      const controller = new AbortController();
      this.moveRequest = controller;
      try {
        await this.queuedMoveCommand(
          scope, words, AbortSignal.any([signal, controller.signal, AbortSignal.timeout(30_000)]), false,
        );
      } finally {
        if (this.moveRequest === controller) this.moveRequest = undefined;
      }
      return;
    }
    const [target, flag, extra] = words;
    const session = this.session;
    if (!session || !target || extra || (flag && flag !== "--apply")) {
      throw Error(
        "Select a conversation and use /code move WORKTREE [--apply].",
      );
    }
    const review = this.moveReview;
    if (
      flag && (
        !review || review.source.project !== scope.project ||
        review.source.worktree !== scope.worktree ||
        review.session !== session ||
        review.target !== target
      )
    ) throw Error("Preview the Code session move first.");
    // The commit may apply even if its reply is lost.
    if (flag) this.invalidateSessionCatalog();
    const visit = this.visit;
    let reply: ResultEvent;
    try {
      reply = await this.request({
        ...scope,
        action: "session.move",
        session,
        targetWorktree: target,
        ...(flag && { apply: true, token: review?.token }),
      }, signal);
    } catch (error) {
      const binding = {
        visit,
        source: { project: scope.project, worktree: scope.worktree },
        session,
        target,
      };
      if (
        flag && (error instanceof CodeConnectionLost || signal.aborted) &&
        this.moveBound(binding)
      ) {
        // The outcome is unknown: only a catalog read after this point may
        // locate the conversation, and the move is never re-sent by guess.
        this.unconfirmedMove = binding;
        this.invalidateSessionCatalog();
      }
      throw error;
    }
    const result = JSON.parse(reply.text);
    if (
      result.location?.project !== scope.project ||
      result.location?.worktree !== target ||
      result.location?.session !== session
    ) throw Error("The gateway returned an invalid Code session move.");
    // A confirmed reply from this checkout settles any earlier unknown outcome.
    this.unconfirmedMove = undefined;
    if (!flag) {
      if (result.applied !== false || typeof result.token !== "string") {
        throw Error("The gateway returned an invalid Code move review.");
      }
      this.moveReview = { source: scope, session, target, token: result.token };
      this.write(
        printable(
          `Move this conversation to ${target} with /code move ${target} --apply.`,
        ),
      );
      return;
    }
    if (result.applied !== true || !this.workspace) {
      throw Error("The Code session did not move.");
    }
    await this.rebindMovedSession(target, session, signal);
  }

  /** Open the moved conversation in its destination worktree. */
  private async rebindMovedSession(
    target: string,
    session: string,
    signal: AbortSignal,
    binding?: QueuedMoveBinding,
  ) {
    if (!this.workspace) throw Error("The Code session did not move.");
    await this.releaseTerminal();
    if (binding) {
      if (!this.moveBound(binding)) return;
      signal.throwIfAborted();
    }
    const destination = { ...this.workspace, worktree: target };
    this.workspace = destination;
    this.invalidateSessionCatalog();
    this.pendingSessionSelection = false;
    this.moveReview = undefined;
    this.queuedMove = undefined;
    this.unconfirmedMove = undefined;
    this.worktreeReview = undefined;
    this.write(
      "Code · " + printable(destination.repository) + " · " + printable(target),
    );
    await this.showHistory(destination, session, signal);
    await this.loadQuestions(destination, signal).catch(() => {});
  }

  /** Whether a queued move reply still belongs to the selected conversation. */
  private moveBound(
    binding: Pick<QueuedMoveBinding, "visit" | "source" | "session">,
  ): boolean {
    return binding.visit === this.visit && this.active &&
      this.session === binding.session &&
      this.workspace?.project === binding.source.project &&
      this.workspace?.worktree === binding.source.worktree;
  }

  private sameMove(a: QueuedMoveBinding, b: QueuedMoveBinding): boolean {
    return a.visit === b.visit && a.session === b.session &&
      a.target === b.target && a.delivery === b.delivery &&
      a.source.project === b.source.project &&
      a.source.worktree === b.source.worktree;
  }

  /**
   * `/code move WORKTREE --queue [--apply]`, `--status` and `--cancel`: an explicit,
   * reviewed `delivery: "queue"` move. While a turn runs (`busy`), an applied
   * move is only recorded; the conversation is reopened in its destination
   * after the turn settles or on a later idle status check.
   */
  private async queuedMoveCommand(
    scope: CodeScope,
    words: readonly string[],
    signal: AbortSignal,
    busy: boolean,
    quietPending = false,
  ) {
    const [target, flag, apply, extra] = words;
    const session = this.session;
    const status = flag === "--status";
    const cancel = flag === "--cancel";
    if (
      !session || !target || extra ||
      (flag !== "--queue" && !status && !cancel) ||
      (apply !== undefined && (flag !== "--queue" || apply !== "--apply"))
    ) throw Error(queuedMoveUsage);
    const binding: QueuedMoveBinding = {
      visit: this.visit,
      source: { project: scope.project, worktree: scope.worktree },
      session,
      target,
      delivery: "queue",
    };
    const base = {
      ...binding.source,
      action: "session.move",
      delivery: "queue",
      session,
      targetWorktree: target,
    };
    let token: string | undefined;
    if (apply) {
      const review = this.queuedMove;
      if (!review?.token || !this.sameMove(review, binding)) {
        throw Error(
          "Preview the queued Code session move first with /code move " +
            printable(target) + " --queue.",
        );
      }
      // Single use: a lost reply is checked with --status, never re-sent.
      token = review.token;
      // Dispatch may commit even if its acknowledgement never arrives.
      this.queuedMove = { ...binding, settle: true };
      this.invalidateSessionCatalog();
    }
    let intentId: string | undefined;
    if (cancel) {
      const pending = this.queuedMove;
      if (!pending?.intentId || !this.sameMove(pending, binding)) {
        throw Error(printable(`Check the queued move first with /code move ${target} --status.`));
      }
      intentId = pending.intentId;
      // Cancellation is exact and never retried automatically, even if a
      // transport failure leaves its outcome unknown.
      this.queuedMove = { ...binding, settle: true, observeLocationOnly: true };
    }
    let reply: ResultEvent;
    try {
      reply = await this.request(
        cancel
          ? { ...base, operation: "cancel", intentId }
          : status
          ? { ...base, operation: "status" }
          : { ...base, ...(token && { apply: true, token }) },
        signal,
      );
    } catch (error) {
      if (cancel && this.moveBound(binding) && (error instanceof CodeConnectionLost || signal.aborted)) {
        throw Error(printable(
          `The Code move cancellation was not confirmed. Check it with /code move ${target} --status.`,
        ));
      }
      throw error;
    }
    if (!this.moveBound(binding)) {
      this.write(
        "Ignored a Code move reply for a conversation that is no longer selected.",
      );
      return;
    }
    const result = JSON.parse(reply.text) as Record<string, unknown> | null;
    const location = result?.location as Record<string, unknown> | undefined;
    if (
      !result || reply.project !== scope.project || reply.session !== session ||
      location?.project !== scope.project || location?.session !== session ||
      location?.worktree !== target
    ) throw Error("The gateway returned an invalid Code session move.");
    const state = result.status;
    const witness = typeof result.intentId === "string" && queuedMoveIntentId.test(result.intentId)
      ? result.intentId
      : undefined;
    const pending = result.applied === false && result.queued === true && witness !== undefined;
    const applied = result.applied === true && result.queued === false && result.intentId === undefined;
    const empty = result.applied === false && result.queued === false && result.intentId === undefined;
    if (cancel) {
      if ((state === "cancelled" || state === "changed") && result.applied === false &&
        typeof result.queued === "boolean" && result.intentId === undefined) {
        this.queuedMove = undefined;
        this.write(printable(state === "changed"
          ? `The reviewed move changed. Check it with /code move ${target} --status.`
          : `The reviewed move to ${target} was cancelled.` +
            (result.queued ? ` Check the current move with /code move ${target} --status.` : "")));
        return;
      }
      if (state !== "applied" || !applied) {
        throw Error("The gateway returned an invalid Code move cancellation.");
      }
    } else if (status) {
      if (
        !(state === "pending" && pending || state === "applied" && applied ||
          state === "unavailable" && (pending || empty) || state === "none" && empty)
      ) throw Error("The gateway returned an invalid Code move status.");
    } else if (!token) {
      if (!empty || state !== undefined || typeof result.token !== "string" ||
        !queuedMoveIntentId.test(result.token)) {
        throw Error("The gateway returned an invalid Code move review.");
      }
      this.queuedMove = { ...binding, token: result.token };
      this.write(printable(
        `Queue this conversation's move to ${target} with /code move ${target} --queue --apply.`,
      ));
      return;
    } else if (!(state === "applied" && applied ||
      (state === "pending" || state === "unavailable") && pending)) {
      throw Error("The gateway returned an invalid Code session move.");
    }
    if (state === "applied") {
      if (busy) {
        this.queuedMove = { ...binding, status: "applied", settle: true };
        this.write(
          printable(
            `The conversation moved to ${target}. It reopens there after the current turn settles.`,
          ),
        );
        return;
      }
      if (!quietPending) {
        this.queuedMove = { ...binding, status: "applied", settle: true };
        await this.rebindMovedSession(target, session, signal, binding);
      }
      return "applied";
    }
    if (state === "pending") {
      this.queuedMove = { ...binding, intentId: witness, status: "pending", settle: busy };
      if (!quietPending) this.writePendingMove(target, busy);
      return "pending";
    }
    if (state === "unavailable") {
      if (result.queued === true) {
        this.queuedMove = { ...binding, intentId: witness, status: "unavailable", settle: busy };
      } else if (this.queuedMove && this.sameMove(this.queuedMove, binding)) {
        this.queuedMove = undefined;
      }
      const reason = typeof result.message === "string"
        ? redactCredentialText(printable(result.message.slice(0, 2_000))
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")).trim().slice(0, 300)
        : "";
      this.write(printable(
        `The queued move to ${target} is unavailable.` +
          (reason ? " " + reason : "") +
          (result.queued === true ? ` Check it with /code move ${target} --status.` : ""),
      ));
      return "unavailable";
    }
    const saved = this.queuedMove;
    if (saved && this.sameMove(saved, binding) && !saved.status && !saved.token) {
      if (!quietPending) this.writeUnconfirmedMove(target);
      return "unconfirmed";
    }
    if (this.queuedMove && this.sameMove(this.queuedMove, binding)) {
      this.queuedMove = undefined;
    }
    this.write(printable(`There is no queued move to ${target}.`));
    return "none";
  }

  private writePendingMove(target: string, busy: boolean) {
    this.write(printable(
      (busy
        ? `The move to ${target} is queued behind the current turn.`
        : `The move to ${target} is still queued.`) +
        ` Check it with /code move ${target} --status.`,
    ));
  }

  private writeUnconfirmedMove(target: string) {
    this.write(printable(
      `The Code move is not confirmed. Check it with /code move ${target} --status.`,
    ));
  }

  private async movedDestinationVisible(move: QueuedMoveBinding, signal: AbortSignal) {
    // The move status endpoint can settle a pending intent. After a lost
    // cancel acknowledgement only read the authorized session catalog.
    const reply = await this.request({ action: "code_sessions" }, signal);
    const value = JSON.parse(reply.text)?.sessions;
    if (!Array.isArray(value)) throw Error("The gateway returned an invalid Code session list.");
    return value.some((entry) =>
      entry?.project === move.source.project && entry?.session === move.session &&
      entry?.worktree === move.target
    );
  }

  /** A queued move sent while a turn runs, on its own cancellable request. */
  private async busyMoveCommand(words: readonly string[]) {
    if (this.moveRequest) {
      this.write("A Code move request is already in progress.");
      return;
    }
    if (!this.workspace) return;
    const scope = {
      project: this.workspace.project,
      worktree: this.workspace.worktree,
    };
    const controller = new AbortController();
    this.moveRequest = controller;
    try {
      await this.queuedMoveCommand(
        scope,
        words,
        AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]),
        true,
      );
    } catch (error) {
      this.write(
        printable(
          error instanceof Error ? error.message : "The Code move request failed.",
        ),
      );
    } finally {
      if (this.moveRequest === controller) this.moveRequest = undefined;
    }
    // The turn may have settled while the reply was outstanding.
    await this.settleQueuedMove();
  }

  /** After a turn settles, check a move committed during it and reopen it. */
  private async settleQueuedMove() {
    const move = this.queuedMove;
    if (!move?.settle || this.activeRequest || this.moveRequest) return;
    if (!this.moveBound(move)) {
      this.queuedMove = undefined;
      return;
    }
    move.settle = false;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(9_000)]);
    this.activeRequest = controller;
    this.moveRequest = controller;
    let lastStatus: "pending" | "unconfirmed" = "unconfirmed";
    let moved = false;
    try {
      try {
        for (const waitMs of [0, 75, 250, 650]) {
          if (waitMs) await delay(waitMs, undefined, { signal });
          if (!this.moveBound(move)) return;
          signal.throwIfAborted();
          const attempt = AbortSignal.any([signal, AbortSignal.timeout(3_000)]);
          try {
            const status = move.observeLocationOnly
              ? await this.movedDestinationVisible(move, attempt) ? "applied" : "unconfirmed"
              : await this.queuedMoveCommand(move.source, [move.target, "--status"], attempt, false, true);
            if (status === "applied") {
              moved = true;
              break;
            }
            if (status !== "pending" && status !== "unconfirmed") return;
            lastStatus = status;
          } catch (error) {
            lastStatus = "unconfirmed";
            if (!(error instanceof CodeConnectionLost) && !attempt.aborted) throw error;
          }
        }
      } catch {
        // The underlying move may still apply. Keep its bound source.
      }
      if (!this.moveBound(move)) return;
      if (moved) {
        try {
          const reopen = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
          await this.rebindMovedSession(move.target, move.session, reopen, move);
        } catch {
          this.write(printable(
            `The conversation moved to ${move.target}, but its history could not be reopened. Select it again to load its history.`,
          ));
        }
      } else if (lastStatus === "pending") this.writePendingMove(move.target, false);
      else this.writeUnconfirmedMove(move.target);
    } finally {
      if (this.activeRequest === controller) this.activeRequest = undefined;
      if (this.moveRequest === controller) this.moveRequest = undefined;
    }
  }

  async releaseTerminal(): Promise<void> {
    const terminal = this.terminal;
    const workspace = this.workspace;
    this.terminal = undefined;
    if (!terminal || terminal.session || !workspace) return;
    const { project, worktree } = workspace;
    await this.request(
      { action: "terminal_close", project, worktree, terminal: terminal.id },
      AbortSignal.timeout(2_000),
    ).catch(() => {});
  }

  private async openWorktree(
    scope: CodeScope,
    target: string,
    signal: AbortSignal,
  ) {
    if (!this.workspace || target === scope.worktree) return;
    const workspace = { ...this.workspace, worktree: target };
    const result = await this.request(
      { action: "sessions", ...workspace },
      signal,
    );
    const list = JSON.parse(result.text);
    await this.releaseTerminal();
    this.workspace = workspace;
    this.invalidateSessionCatalog();
    this.session = undefined;
    this.pendingSessionSelection = list.sessions.length > 0;
    this.worktreeReview = undefined;
    this.write(
      "Code · " + printable(workspace.repository) + " · " + printable(target),
    );
    if (this.pendingSessionSelection) this.write(this.sessionList(list));
  }

  private async terminalCommand(
    scope: { project: string; worktree: string },
    command: string,
    signal: AbortSignal,
    clipboard: boolean,
  ) {
    let terminal = this.terminal;
    const action = !command
      ? (terminal ? "read" : "open")
      : command.split(" ", 1)[0];
    const size = /^resize (\d+) (\d+)$/.exec(command);
    const target = /^attach ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})$/i
      .exec(command)?.[1].toLowerCase();
    if (
      !["open", "list", "attach", "read", "write", "resize", "close"].includes(
        action,
      ) ||
      (action === "resize" && !size) ||
      (action === "attach" && !target) ||
      (action === "write" && !command.slice(6)) ||
      (!["write", "resize", "attach"].includes(action) && command.includes(" "))
    ) {
      this.write(
        "Use /code terminal open, list, attach ID, read, write COMMAND, resize ROWS COLS, or close.",
      );
      return;
    }
    if (action === "list" || action === "attach") {
      if (!this.session) {
        this.write("Select a Code conversation to list its terminals.");
        return;
      }
      const listed = JSON.parse(
        (await this.request({
          ...scope,
          session: this.session,
          action: "terminal_list",
        }, signal)).text,
      ) as { terminals: { terminal: string; running: boolean }[] };
      if (action === "list") {
        this.write(
          listed.terminals.length
            ? listed.terminals.map((entry) =>
              printable(entry.terminal) +
              (entry.running ? "  running" : "  exited") +
              (entry.terminal === terminal?.id ? "  (attached)" : "")
            ).join("\n")
            : "No terminals in this conversation.",
        );
        return;
      }
      if (!listed.terminals.some((entry) => entry.terminal === target)) {
        this.write("That terminal is not available in this conversation.");
        return;
      }
      // Attachment replays retained output; it never re-sends shell input.
      terminal = { id: target!, cursor: 0, session: this.session };
      this.terminal = terminal;
      this.write("Terminal attached.");
    }
    if (action === "open" && terminal) {
      this.write(
        "A terminal is already open. Use /code terminal read or close.",
      );
      return;
    }
    if (action !== "open" && !terminal) {
      this.write("Open a terminal with /code terminal.");
      return;
    }
    // Operations on an attached PTY stay in the conversation that owns it.
    const session = terminal ? terminal.session : this.session;
    const operation = action === "attach" ? "read" : action;
    let result: ResultEvent;
    try {
      result = await this.request({
        ...scope,
        session,
        action: "terminal_" + operation,
        terminal: terminal?.id,
        cursor: terminal?.cursor,
        ...(size && { rows: Number(size[1]), cols: Number(size[2]) }),
        ...(action === "write" &&
          { input: command.slice(6) + "\r", clipboard }),
      }, signal);
    } catch (error) {
      if (error instanceof CodeConnectionLost && terminal) {
        this.write(
          "The connection closed; the terminal is still attached. Use /code terminal read to reconnect.",
        );
        return;
      }
      throw error;
    }
    let state = JSON.parse(result.text);
    if (state.lost) {
      this.terminal = undefined;
      this.write("Terminal lost. Its process is no longer available.");
      return;
    }
    if (action === "close") {
      this.terminal = undefined;
      this.write("Terminal closed.");
      return;
    }
    if ((action === "resize" || action === "write") && !state.running) {
      const tail = await this.request({
        ...scope,
        session,
        action: "terminal_read",
        terminal: state.terminal,
        cursor: terminal?.cursor,
      }, signal);
      state = JSON.parse(tail.text);
    }
    if (state.output) this.write(printable(state.output));
    while (state.more && !state.running) {
      const page = await this.request({
        ...scope,
        session,
        action: "terminal_read",
        terminal: state.terminal,
        cursor: state.cursor,
      }, signal);
      const next = JSON.parse(page.text);
      if (next.more && next.cursor <= state.cursor) {
        throw Error("The terminal cursor did not advance.");
      }
      state = next;
      if (state.output) this.write(printable(state.output));
    }
    if (state.lost) {
      this.terminal = undefined;
      this.write("Terminal lost. Its process is no longer available.");
      return;
    }
    this.terminal = state.running
      ? {
        id: state.terminal,
        cursor: state.cursor ?? terminal?.cursor ?? 0,
        session,
      }
      : undefined;
    if (action === "open") {
      this.write(
        "Terminal opened. Use /code terminal write COMMAND to send a line.",
      );
    }
    if (!state.running) {
      this.write(
        "Terminal exited" + (typeof state.exitCode === "number"
          ? " (" + state.exitCode + ")"
          : "") +
          ".",
      );
    }
  }

  private showQuestion(prompt: QuestionPrompt) {
    if (this.questionNonce) {
      if (
        prompt.nonce !== this.questionNonce &&
        !this.remainingQuestions.some((item) => item.nonce === prompt.nonce)
      ) {
        this.remainingQuestions.push(prompt);
      }
      return;
    }
    this.questionNonce = prompt.nonce;
    this.questionSocket = prompt.socket;
    this.questionReply = undefined;
    this.question = "form" in prompt ? { form: prompt.form, answers: [], clipboard: false } : undefined;
    this.detachedQuestion = !prompt.socket;
    if ("message" in prompt) this.write(printable(prompt.message));
    else this.promptQuestion();
  }

  private removeQuestions(socket: WebSocket | undefined, nonce?: string) {
    this.remainingQuestions = this.remainingQuestions.filter((item) =>
      item.socket !== socket || nonce !== undefined && item.nonce !== nonce
    );
    if (!this.questionNonce || this.questionSocket !== socket ||
      (nonce !== undefined && this.questionNonce !== nonce)) return;
    this.questionNonce = undefined;
    this.questionSocket = undefined;
    this.questionReply = undefined;
    this.question = undefined;
    this.detachedQuestion = false;
    const next = this.remainingQuestions.shift();
    if (next) this.showQuestion(next);
  }

  private async permissionCommand(scope: CodeScope, argument: string, signal: AbortSignal) {
    if (!this.session) throw Error("Select a Code conversation first.");
    const [id, decision, extra] = argument.split(/\s+/);
    if (extra || (id && !permissionId.test(id)) || (decision && decision !== "once" && decision !== "reject")) {
      throw Error("Use /code permission [ID [once|reject]].");
    }
    const result = await this.request({
      ...scope,
      session: this.session,
      action: decision ? "session.permission.reply" : id ? "session.permission.get" : "session.permission.list",
      ...(id && { permissionId: id }),
      ...(decision && { decision }),
    }, signal);
    if (decision) {
      this.write("Decision recorded.");
      return;
    }
    type Permission = { id: string; tool: string; resource: string };
    const { data } = JSON.parse(result.text) as { data: Permission | Permission[] };
    const entries = Array.isArray(data) ? data : [data];
    this.write(entries.length
      ? entries.map(({ id, tool, resource }) => printable([id, tool, resource].join(" "))).join("\n")
      : "No pending permissions.");
  }

  private async loadQuestions(scope: CodeScope, signal: AbortSignal) {
    if (!this.interactive || !this.session) return;
    const result = await this.request({
      ...scope,
      session: this.session,
      action: "code_questions",
    }, signal);
    const { forms } = JSON.parse(result.text) as {
      forms: { nonce: string; form: OwnerQuestionForm; live: boolean }[];
    };
    for (const { nonce, form, live } of forms) if (!live) this.showQuestion({ nonce, form });
  }

  private async submitDetachedQuestion(line: string, clipboard: boolean) {
    const question = this.question;
    const nonce = this.questionNonce;
    if (!question || !nonce || this.activeRequest) return;
    const skip = !clipboard && line.trim() === "/code skip";
    const { fields, project, worktree, session, requestId } = question.form;
    if (!skip) {
      question.answers.push(line);
      question.clipboard ||= clipboard;
      if (question.answers.length < fields.length) {
        this.promptQuestion();
        return;
      }
    }
    const controller = new AbortController();
    this.activeRequest = controller;
    this.questionReply = nonce;
    try {
      await this.request({
        action: "code_question_reply",
        project,
        worktree,
        session,
        requestId,
        nonce,
        answer: skip ? null : question.answers,
        clipboard: question.clipboard,
      }, AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]));
    } catch (error) {
      this.write(
        printable(
          error instanceof Error
            ? error.message
            : "The answer could not be delivered.",
        ),
      );
      question.answers = [];
      question.clipboard = false;
      if (this.questionReply === nonce) this.questionReply = undefined;
      if (this.question === question) this.promptQuestion();
    } finally {
      this.activeRequest = undefined;
    }
  }

  /**
   * `/code generate PROMPT`: upstream `session.generate` for the selected
   * session. One transient reply from the session's context; nothing is added
   * to the conversation and no tools run.
   */
  private async generateCommand(
    scope: CodeScope,
    prompt: string,
    clipboard: boolean,
    signal: AbortSignal,
  ) {
    const session = this.session;
    if (!session) {
      throw Error("Select a Code conversation before generating from it.");
    }
    if (!prompt) throw Error("Use /code generate PROMPT.");
    const result = await this.request({
      ...scope,
      action: "session.generate",
      session,
      prompt,
      clipboard,
    }, signal);
    const { data } = JSON.parse(result.text) as { data: { text: string } };
    this.write(printable(data.text) || "The model returned no text.");
  }

  /** Owner management of `session.instructions.entry.*` for the selected session. */
  private async instructionEntries(
    scope: CodeScope,
    args: string,
    clipboard: boolean,
    signal: AbortSignal,
  ) {
    const session = this.session;
    if (!session) {
      throw Error("Select a Code conversation before managing instructions.");
    }
    const base = { ...scope, session };
    if (!args) {
      const result = await this.request({
        ...base,
        action: "session.instructions.entry.list",
      }, signal);
      const { data } = JSON.parse(result.text) as {
        data: { key: string; value: unknown }[];
      };
      this.write(
        data.length
          ? printable(
            data.map(({ key, value }) =>
              key + "  " +
              (typeof value === "string" ? value : JSON.stringify(value))
            ).join("\n"),
          )
          : "No instruction entries.",
      );
      return;
    }
    const match = /^(set|remove)[ \t]+(\S+)(?:[ \t]+([\s\S]+))?$/.exec(
      args,
    );
    if (
      !match || (match[1] === "remove") !== (match[3] === undefined)
    ) {
      throw Error(
        "Use /code instructions [set KEY VALUE | remove KEY].",
      );
    }
    const [, operation, key] = match;
    const input = match[3] ?? "";
    if (operation === "remove") {
      await this.request({
        ...base,
        action: "session.instructions.entry.remove",
        key,
      }, signal);
      this.write("Instruction entry " + printable(key) + " removed.");
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(input);
    } catch {
      value = input;
    }
    await this.request({
      ...base,
      action: "session.instructions.entry.put",
      key,
      value,
      clipboard,
    }, signal);
    this.write("Instruction entry " + printable(key) + " saved.");
  }

  /**
   * `/code skill [ID]`: list the installed skills this session may activate,
   * or activate one through the gateway's session.skill, which appends the
   * skill message and resumes the session as a Code turn. The client never
   * supplies or sees the instructions; the gateway loads and authorizes them.
   */
  private async skillCommand(
    scope: CodeScope,
    arg: string,
    signal: AbortSignal,
  ) {
    const session = this.session;
    if (!session) {
      throw Error("Select a Code conversation before activating a skill.");
    }
    if (arg && !skillId.test(arg)) {
      throw Error("Use /code skill to list skills, or /code skill ID.");
    }
    if (!arg) {
      const result = await this.request({
        ...scope,
        action: "session.skill.list",
        session,
      }, signal);
      const { data } = JSON.parse(result.text) as {
        data: { id: string; type: string; classification_ceiling: string }[];
      };
      if (!Array.isArray(data)) {
        throw Error("The gateway returned an invalid skill list.");
      }
      this.write(
        data.length
          ? printable(
            data.map((skill) =>
              skill.id + "  " + skill.type + "  " + skill.classification_ceiling
            ).join("\n"),
          )
          : "No skills are available in this session.",
      );
      return;
    }
    const run: CodeSkillRun = {
      ...scope,
      action: "session.skill",
      session,
      id: arg,
      requestId: crypto.randomUUID(),
      mode: this.mode,
    };
    await this.withBatch(scope, async (batch) => {
      // Like a prompt, the activation waits behind earlier queued input.
      if ((await this.queued(scope, session, signal)).length) {
        await this.request({ ...run, resume: false }, signal);
        this.write("Code skill queued.");
        batch.writesReady.resolve();
        await this.drainQueued(batch, signal);
        return;
      }
      batch.writesReady.resolve();
      const completed = await this.executeRun(batch, run, signal);
      batch.ready.resolve(this.session);
      await batch.writes;
      if (completed && batch.added) await this.drainQueued(batch, signal);
    }, true);
  }

  private promptQuestion() {
    const question = this.question;
    if (!question) return;
    const { fields } = question.form;
    const index = question.answers.length;
    this.write(
      printable(
        `${index + 1}/${fields.length} ${questionMessage(fields[index])}`,
      ),
    );
    this.write("Use /code skip to dismiss.");
  }

  private submitQuestion(
    ws: WebSocket,
    nonce: string,
    line: string,
    clipboard: boolean,
  ) {
    const question = this.question;
    const skip = !clipboard && line.trim() === "/code skip";
    if (!question) {
      this.questionReply = nonce;
      ws.send(JSON.stringify({
        type: "owner_question_reply",
        nonce,
        answer: skip ? null : line,
        clipboard,
      }));
      return;
    }
    const { project, worktree, session, requestId, fields } = question.form;
    if (!skip) {
      if (question.answers.length === fields.length) return;
      question.answers.push(line);
      question.clipboard ||= clipboard;
      if (question.answers.length < fields.length) {
        this.promptQuestion();
        return;
      }
    }
    this.questionReply = nonce;
    ws.send(JSON.stringify({
      type: "coding",
      request: {
        action: "code_question_reply",
        project,
        worktree,
        session,
        requestId,
        nonce,
        answer: skip ? null : question.answers,
        clipboard: question.clipboard,
      },
    }));
  }

  async submit(line: string, clipboard = false, selection?: CliCodeSkillSelection): Promise<void> {
    if (
      this.workspace && this.session && !clipboard && /^\/code permission(?:\s|$)/.test(line)
    ) {
      try {
        await this.permissionCommand(
          { project: this.workspace.project, worktree: this.workspace.worktree },
          line.slice("/code permission".length).trim(),
          AbortSignal.timeout(30_000),
        );
      } catch (error) {
        this.write(printable(error instanceof Error ? error.message : "The Code permission request is unavailable."));
      }
      return;
    }
    if (this.pendingQuestionNotice) {
      this.write(this.pendingQuestionNotice);
      return;
    }
    if (this.activeRequest) {
      if (this.questionNonce && this.questionSocket?.readyState === WebSocket.OPEN) {
        this.submitQuestion(this.questionSocket, this.questionNonce, line, clipboard);
        return;
      }
      if (
        this.openTurn?.readyState === WebSocket.OPEN && this.workspace &&
        this.session && line.startsWith("/code steer ")
      ) {
        const prompt = line.slice(12).trim();
        if (prompt && prompt.length <= 8000 && !this.sendingGuidance) {
          this.sendingGuidance = true;
          this.openTurn.send(
            JSON.stringify({
              type: "coding",
              request: {
                action: "steer",
                project: this.workspace.project,
                worktree: this.workspace.worktree,
                session: this.session,
                prompt,
                clipboard,
              },
            }),
          );
        }
        return;
      }
      if (this.workspace && this.session && busyQueuedMove.test(line.trim())) {
        // Never model input: an explicit gateway move on its own socket.
        await this.busyMoveCommand(
          line.trim().slice("/code move".length).trim().split(/\s+/),
        );
        return;
      }
      if (
        this.workspace && this.session && /^\/code queue(?:\s|$)/.test(line)
      ) {
        const { project, worktree } = this.workspace;
        try {
          await this.editQueue(
            { project, worktree },
            this.session,
            line.slice(12),
            clipboard,
            AbortSignal.timeout(30_000),
          );
        } catch (error) {
          this.write(
            printable(
              error instanceof Error
                ? error.message
                : "The prompt queue could not be updated.",
            ),
          );
        }
        return;
      }
      if (line.trim() && this.batch && !/^\/code(?:\s|$)/.test(line)) {
        await this.queueFollowup(this.batch, line, clipboard, selection);
        return;
      }
      const skill = /^\/code skill[ \t]+(\S+)$/.exec(line.trim())?.[1];
      if (skill && this.batch && skillId.test(skill)) {
        await this.queueSkillFollowup(this.batch, skill);
        return;
      }
      this.write("A Code request is running. Press Esc to cancel it.");
      return;
    }
    if (line === "/code" && this.active) {
      const release = this.releaseTerminal();
      this.active = false;
      this.workspace = undefined;
      this.session = undefined;
      this.choices = [];
      this.unresolvedRequest = undefined;
      this.terminal = undefined;
      this.turnPreview = undefined;
      this.recoveryToken = undefined;
      this.worktreeReview = undefined;
      this.moveReview = undefined;
      this.queuedMove = undefined;
      this.visit++;
      this.moveRequest?.abort();
      this.moveRequest = undefined;
      this.sessionCursors = undefined;
      this.globalResults = undefined;
      this.mode = "build";
      this.pendingSessionSelection = false;
      this.model = undefined;
      this.agent = undefined;
      // Question routing is scoped to this Code visit; re-entry starts clean.
      this.openTurn = undefined;
      this.questionNonce = undefined;
      this.questionSocket = undefined;
      this.questionReply = undefined;
      this.question = undefined;
      this.remainingQuestions = [];
      this.detachedQuestion = false;
      this.sendingGuidance = false;
      this.write("Returned to chat.");
      await release;
      return;
    }
    if (!this.active && line !== "/code") {
      this.write("Use /code to select a repository.");
      return;
    }
    if (this.active && this.questionNonce && this.detachedQuestion) {
      await this.submitDetachedQuestion(line, clipboard);
      return;
    }
    const controller = new AbortController();
    this.activeRequest = controller;
    const signal = AbortSignal.any([
      controller.signal,
      AbortSignal.timeout(30 * 60_000),
    ]);
    try {
      if (!this.active) {
        this.active = true;
        await this.choose(signal);
        return;
      }
      if (!this.workspace) {
        if (line.startsWith("?")) {
          await this.choose(signal, line.slice(1).trim() || undefined);
          return;
        }
        const [selected, ...options] = line.trim().split(/\s+/);
        const choice = /^\d+$/.test(selected)
          ? this.choices[Number(selected) - 1]
          : this.choices.find((item) => "name" in item && item.name.toLowerCase() === selected.toLowerCase());
        if (!choice) {
          await this.choose(signal);
          return;
        }
        if ("name" in choice) {
          this.workspace = await this.openRepository(choice, options, signal);
          if (!this.workspace) return;
        } else {
          if (options.length) {
            this.write("Resume an existing workspace by number.");
            return;
          }
          const list = JSON.parse(
            (await this.request({ action: "sessions", ...choice }, signal))
              .text,
          );
          this.workspace = choice;
          if (list.sessions.length > 1) {
            this.pendingSessionSelection = true;
            this.write(
              "Select a conversation with /code SESSION_ID.\n" +
                this.sessionList(list),
            );
          } else if (list.sessions.length) {
            await this.resumeSavedSession(choice, list.sessions[0], signal);
          }
        }
        this.write(
          "Code · " + printable(this.workspace.repository) + " · " + this.mode +
            "\nEnter a coding task. Use /code to return to chat.",
        );
        return;
      }
      const scope = {
        project: this.workspace.project,
        worktree: this.workspace.worktree,
      };
      if (
        this.unresolvedRequest && !/^\/code (?:log|message)(?:\s|$)/.test(line)
      ) {
        await this.recover(scope, signal);
        if (this.unresolvedRequest && line === "/code status") return;
        if (this.unresolvedRequest) {
          if (this.session && line.trim() && !/^\/code(?:\s|$)/.test(line)) {
            await this.queueRun(
              scope,
              this.session,
              this.runPayload(scope, line, clipboard, this.session, selection),
            );
          } else {
            this.write(
              "The request is still running. Retry this input after /code status reports an outcome.",
            );
          }
          return;
        }
      }
      if (line === "/code plan" || line === "/code build") {
        this.mode = line === "/code plan" ? "plan" : "build";
        this.write(
          "Code · " + printable(this.workspace.repository) + " · " + this.mode,
        );
        return;
      }
      if (/^\/code\s/.test(line)) {
        const command = line.slice(6).trim();
        const space = command.indexOf(" ");
        const name = space === -1 ? command : command.slice(0, space);
        const arg = space === -1 ? "" : command.slice(space + 1).trim();
        if (name === "help") {
          this.write(
            "Use /code followed by plan, build, model [MODEL[#VARIANT]], agent [PROFILE], env [KEY=VALUE ...], sessions [--global] [--asc|--desc] [--archived|--all] [--limit N] [SEARCH], sessions [--global] --next|--previous|--cursor CURSOR, SESSION_ID, status, diff, snapshots, undo SNAPSHOT [--apply], redo SNAPSHOT [--apply], patch FILE [--apply], revert [--apply], redo-turn [--apply], fork [MESSAGE_ID], usage, compact, terminal, worktree, move WORKTREE [--apply|--queue [--apply]|--status|--cancel], resume-turn REQUEST_ID, message ID, copy, log [--events|--follow] [AFTER], export FILE, import FILE, queue [ID PROMPT|cancel ID], generate PROMPT, instructions [set KEY VALUE | remove KEY], skill [ID], permission [ID [once|reject]], or steer GUIDANCE. Use /code alone to return to chat.",
          );
        } else if (name === "copy") {
          await this.copyLastReply(scope, arg, clipboard, signal);
        } else if (name === "generate") {
          await this.generateCommand(scope, arg, clipboard, signal);
        } else if (name === "instructions") {
          await this.instructionEntries(scope, arg, clipboard, signal);
        } else if (name === "skill") {
          await this.skillCommand(scope, arg, signal);
        } else if (["message", "log", "export", "import"].includes(name)) {
          await this.transcriptAction(scope, name, arg, signal);
        } else if (name === "worktree" || name === "worktrees") {
          await this.worktreeCommand(
            scope,
            name === "worktrees" ? "list" : arg,
            signal,
          );
        } else if (name === "move") {
          await this.moveCommand(scope, arg, signal);
        } else if (name === "resume-turn") {
          await this.resumeTurn(scope, arg, signal);
        } else if (name === "queue") {
          if (!this.session) {
            throw Error(
              "Select a Code conversation before editing queued prompts.",
            );
          }
          await this.editQueue(scope, this.session, arg, clipboard, signal);
        } else if (name === "terminal") {
          await this.terminalCommand(scope, arg, signal, clipboard);
        } else if (name === "model" || name === "agent") {
          await this.select(scope, name, arg, signal);
        } else if (name === "env") {
          await this.environmentCommand(scope, arg, signal);
        } else if (name === "recover-revert") {
          const apply = arg === "--apply";
          if ((arg && !apply) || (apply && !this.recoveryToken)) {
            this.write(
              "Inspect the interrupted change first with /code recover-revert.",
            );
            return;
          }
          const result = await this.request({
            ...scope,
            action: "abandon_turn_transition",
            apply,
            ...(apply && { token: this.recoveryToken }),
          }, signal);
          const report = JSON.parse(result.text);
          this.recoveryToken = report.applied ? undefined : report.token;
          this.write(printable(report.message));
          for (const file of report.files) {
            this.write(printable(file.state + "  " + file.path));
          }
          if (this.recoveryToken) {
            this.write(
              "Use /code recover-revert --apply to keep the current state and clear this interrupted change.",
            );
          }
        } else if (name === "revert" || name === "redo-turn") {
          const session = this.session;
          const action = name === "revert" ? "revert_turn" : "redo_turn";
          const apply = arg === "--apply";
          if (!session || (arg && !apply)) {
            this.write(
              "Select a conversation and use /code " + name + " [--apply].",
            );
            return;
          }
          if (
            apply &&
            (this.turnPreview?.session !== session ||
              this.turnPreview?.action !== action)
          ) {
            this.write("Preview the change first with /code " + name + ".");
            return;
          }
          const result = await this.request({
            ...scope,
            action,
            session,
            apply,
            ...(apply && { token: this.turnPreview?.token }),
          }, signal);
          const change = JSON.parse(result.text);
          this.turnPreview = !apply && !change.conflicted?.length &&
              typeof change.token === "string"
            ? { action, session, token: change.token }
            : undefined;
          this.write(printable(formatCodeChanges(change)));
          if (typeof change.messageCount === "number") {
            this.write("Affected messages: " + change.messageCount);
          }
          if (change.applied) await this.showHistory(scope, session, signal);
        } else if (name === "sessions") {
          const { payload, global } = this.sessionsRequest(scope, arg);
          // A new first page replaces earlier witnesses and cursors before it
          // is sent, so a failed or malformed reply leaves none behind.
          if (payload.cursor === undefined) this.invalidateSessionCatalog();
          const visit = this.visit;
          const epoch = this.catalogEpoch;
          const reply = JSON.parse((await this.request(payload, signal)).text);
          if (global) this.showGlobalSessionPage(visit, epoch, payload, reply);
          else this.showSessionPage(scope, reply, payload.limit);
        } else if (name === "usage") {
          await this.usageCommand(scope, arg, signal);
        } else if (
          ["diff", "status", "snapshots", "compact"].includes(name)
        ) {
          const result = await this.request({
            action: name,
            ...scope,
            session: this.session,
          }, signal);
          this.write(printable(result.text || "No changes."));
        } else if (name === "patch" && arg) {
          const apply = arg.endsWith(" --apply");
          const path = apply ? arg.slice(0, -8).trimEnd() : arg;
          using file = await Deno.open(path, { read: true });
          const info = await file.stat();
          if (!info.isFile || info.size > 128000) {
            throw Error("Choose a patch file up to 128000 bytes.");
          }
          const buffer = new Uint8Array(128001);
          let size = 0;
          while (size < buffer.length) {
            const count = await file.read(buffer.subarray(size));
            if (count === null) break;
            size += count;
          }
          if (size === buffer.length) {
            throw Error("The patch exceeds 128000 bytes.");
          }
          const files = JSON.parse(
            new TextDecoder("utf-8", { fatal: true }).decode(
              buffer.subarray(0, size),
            ),
          );
          if (!Array.isArray(files)) {
            throw Error("The patch file must contain an array of edits.");
          }
          const result = await this.request({
            ...scope,
            action: "patch",
            files,
            apply,
            upload: true,
          }, signal);
          this.write(printable(formatCodeChanges(JSON.parse(result.text))));
          if (result.snapshot) {
            this.write("Undo snapshot " + printable(result.snapshot));
          }
        } else if ((name === "undo" || name === "redo") && arg) {
          const [snapshot, flag, extra] = arg.split(/\s+/);
          if (extra || (flag && flag !== "--apply")) {
            this.write("Use /code " + name + " SNAPSHOT [--apply].");
            return;
          }
          const result = await this.request({
            action: name,
            ...scope,
            snapshot,
            apply: flag === "--apply",
          }, signal);
          this.write(printable(formatCodeChanges(JSON.parse(result.text))));
        } else if (name === "fork" && this.session) {
          const result = await this.request({
            action: "fork",
            ...scope,
            session: this.session,
            ...(arg && { beforeMessage: arg }),
          }, signal);
          await this.showHistory(
            scope,
            JSON.parse(result.text).session,
            signal,
          );
        } else if (/^[a-f0-9-]{36}$/i.test(command)) {
          if (!await this.openGlobalSession(scope, command, signal)) {
            await this.resumeSavedSession(scope, command, signal, true);
          }
        } else this.write("Use /code help to list the session controls.");
        return;
      }
      if (this.pendingSessionSelection) {
        this.write("Select a conversation with /code SESSION_ID.");
        return;
      }
      const run = this.runPayload(scope, line, clipboard, this.session, selection);
      await this.withBatch(scope, async (batch) => {
        if (
          run.session && (await this.queued(scope, run.session, signal)).length
        ) {
          await this.queueRun(scope, run.session, run);
          batch.writesReady.resolve();
          await this.drainQueued(batch, signal);
          return;
        }
        batch.writesReady.resolve();
        const completed = await this.executeRun(batch, run, signal);
        batch.ready.resolve(this.session);
        await batch.writes;
        if (completed && batch.added) await this.drainQueued(batch, signal);
      }, true);
    } catch (error) {
      this.write(
        printable(
          error instanceof Error ? error.message : "The Code request failed.",
        ),
      );
    } finally {
      if (this.activeRequest === controller) this.activeRequest = undefined;
      // A move committed during this turn is reconciled only now it settled.
      await this.settleQueuedMove();
    }
  }
}
