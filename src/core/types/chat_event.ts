/**
 * Chat wire protocol event types.
 *
 * Extracted into core so that channels/ can depend on these types
 * without importing from gateway/.
 *
 * @module
 */

import type { ChatFileChange } from "../conversation/file_change.ts";
import type { ClassificationLevel } from "./classification.ts";
import type { ChatAttachmentPreview, MessageContent } from "../image/content.ts";

export interface SideQuestionEntry {
  readonly question: string;
  readonly answer: string;
  readonly taint: ClassificationLevel;
  readonly at: string;
}

export function reviewedDraftText(draft: string): string {
  return `${draft}\n\n_Honesty review requested a revision._`;
}

export type ReviewedDraftEvent = {
  readonly type: "reviewed_draft";
  readonly entry: ChatHistoryWireEntry;
};

export type ToolProgressEvent = {
  readonly type: "tool_progress";
  readonly entry: ChatHistoryWireEntry;
};

export interface CodePromptReceipt {
  readonly session: string;
  readonly outcome:
    | "pending"
    | "running"
    | "interrupted"
    | "completed"
    | "stopped"
    | "failed";
  readonly snapshot?: string;
  readonly delivered?: boolean;
  readonly resumable?: true;
}

/** Events sent over the chat wire protocol. */
export type ChatEvent =
  | ReviewedDraftEvent
  | ToolProgressEvent
  | {type:"clipboard_result";requestId:string;level?:ClassificationLevel;ticket?:string;message?:string}
  | {type:"input_classification_closed";nonce:string}
  | {type:"input_classification"; nonce:string; source:string; current:string; level:string; chatId?:string}
  | { readonly type: "connection_setup"; readonly provider?: string }
  | {
    readonly type: "coding_started";
    readonly project: string;
    readonly session: string;
    readonly requestId?: string;
  }
  | {
    readonly type: "coding_session_log";
    readonly project: string;
    readonly session: string;
    readonly frame: import("../conversation/session_event_log.ts").SessionLogFrame;
  }
  | { readonly type: "coding_steered" }
  | { readonly type: "coding_steer_rejected"; readonly message: string }
  | { readonly type: "coding_send_now_committed"; readonly queueId: string }
  | { readonly type: "coding_send_now_rejected"; readonly message: string }
  | {
    readonly type: "coding_result";
    readonly project: string;
    readonly session?: string;
    readonly requestId?: string;
    readonly admission?: {
      readonly requestId: string;
      readonly receipt: CodePromptReceipt | null;
    };
    readonly text: string;
    readonly snapshot?: string;
    readonly usage?: import("./llm_usage.ts").LlmUsage;
    readonly elapsedMs?: number;
    readonly code?: number;
    readonly outcome?: "failed" | "stopped";
  }
  | {
    readonly type: "connected";
    readonly provider: string;
    readonly model: string;
    readonly taint?: ClassificationLevel;
    readonly workspace?: string;
  }
  | {
    readonly type: "model_status";
    readonly provider: string;
    readonly model: string;
  }
  | { readonly type: "chat_message_saved"; readonly role: "user" | "assistant"; readonly messageId: string; readonly feedbackId?: string }
  | {
    readonly type: "llm_start";
    readonly iteration: number;
    readonly maxIterations: number;
  }
  | {
    readonly type: "llm_complete";
    readonly iteration: number;
    readonly hasToolCalls: boolean;
  }
  | {
    readonly type: "tool_call";
    readonly name: string;
    readonly args: Record<string, unknown>;
  }
  | {
    readonly type: "tool_result";
    readonly name: string;
    readonly result: string;
    readonly blocked: boolean;
  }
  | {
    readonly type: "response";
    readonly messageId?: string;
    readonly feedbackId?: string;
    readonly generatedImageId?: string;
    readonly text: string;
    readonly taint?: ClassificationLevel;
    readonly sentinelRecheckCommand?: string;
    readonly sentinelRetestCommand?: string;
    readonly sentinelTrafficCommand?: string;
    readonly sentinelAttackCommand?: string;
  }
  | {
    readonly type: "response_chunk";
    readonly text: string;
    readonly done: boolean;
  }
  | {
    /**
     * Incremental reasoning/thinking content kept separate from the visible
     * response stream. Clients should render this to a thinking surface
     * (collapsible/dimmed) and must never feed it back into the model
     * history. Emitted only when the provider stream exposes a distinct
     * reasoning channel.
     */
    readonly type: "reasoning_chunk";
    readonly text: string;
    readonly done: boolean;
  }
  | { readonly type: "sentinel_mode"; readonly active: boolean }
  | { readonly type: "side_started" }
  | { readonly type: "side_answer"; readonly entry: SideQuestionEntry }
  | {
    readonly type: "side_history";
    readonly entries: readonly SideQuestionEntry[];
  }
  | { readonly type: "side_error"; readonly message: string }
  | { readonly type: "side_cancelled" }
  | {
    readonly type: "owner_question";
    readonly annotation?:
      import("./browser_annotation.ts").BrowserAnnotationImage;
    readonly form?: import("./owner_question.ts").OwnerQuestionForm;
    readonly nonce: string;
    readonly message: string;
  }
  | {
    readonly type: "owner_question_invalid";
    readonly nonce: string;
    readonly message: string;
  }
  | {
    readonly type: "owner_question_closed";
    readonly nonce: string;
    readonly status?: import("./owner_question.ts").OwnerQuestionStatus;
  }
  | {
    readonly type: "code_question_unavailable";
    readonly status?: import("./owner_question.ts").OwnerQuestionStatus;
  }
  | {
    readonly type: "error";
    readonly message: string;
    readonly retryAt?: number;
    readonly codeTransitionConflict?: true;
    readonly codeAttachmentInvalid?: true;
    readonly sentinelRecheckCommand?: string;
    readonly sentinelRetestCommand?: string;
    readonly sentinelTrafficCommand?: string;
    readonly sentinelAttackCommand?: string;
  }
  | { readonly type: "vision_start"; readonly imageCount: number }
  | { readonly type: "vision_complete"; readonly imageCount: number }
  | { readonly type: "compact_start" }
  | {
    readonly type: "compact_complete";
    readonly messagesBefore: number;
    readonly messagesAfter: number;
    readonly tokensBefore: number;
    readonly tokensAfter: number;
  }
  | { readonly type: "taint_changed"; readonly level: ClassificationLevel }
  | {
    /**
     * Server → client: MCP server connection status indicator.
     * Sent on new connection and whenever connection state changes.
     */
    readonly type: "mcp_status";
    /** Number of currently connected MCP servers. */
    readonly connected: number;
    /** Total number of configured (non-disabled) MCP servers. */
    readonly configured: number;
  }
  | {
    /**
     * Server → browser: request the user to securely enter a secret value.
     * The browser must show a password input form and respond with
     * `secret_prompt_response`.
     */
    readonly type: "secret_prompt";
    /** Unique nonce correlating this request with the response. */
    readonly nonce: string;
    /** The secret name being collected. */
    readonly name: string;
    /** Optional human-readable hint for the user. */
    readonly hint?: string;
  }
  | {
    /**
     * Server → browser: request the user to securely enter a username and
     * password credential pair. The browser must show a two-field form and
     * respond with `credential_prompt_response`.
     */
    readonly type: "credential_prompt";
    /** Unique nonce correlating this request with the response. */
    readonly nonce: string;
    /** The credential group name (e.g. "email_smtp"). */
    readonly name: string;
    /** Optional human-readable hint for the user. */
    readonly hint?: string;
  }
  | { readonly type: "trigger_context_added"; readonly entry: ChatHistoryWireEntry }
  /** Server → client: a trigger/scheduler notification delivered to the owner. */
  | { readonly type: "notification"; readonly message: string }
  /** Server → client: a trigger produced actionable output; prompt user to add to context. */
  | {
    readonly type: "trigger_prompt";
    readonly source: string;
    readonly classification: ClassificationLevel;
    readonly preview: string;
    readonly firedAt: string;
  }
  | {
    /**
     * Server → client: request the user to confirm a destructive action
     * (e.g. daemon restart). The client must show a confirmation dialog
     * and respond with `confirm_prompt_response`.
     */
    readonly type: "confirm_prompt";
    /** Unique nonce correlating this request with the response. */
    readonly nonce: string;
    /** Human-readable description of the action to confirm. */
    readonly message: string;
  }
  /** Server → client: cancel acknowledged — the in-flight request was aborted. */
  | { readonly type: "cancelled" }
  /** Server → client: bumper state changed. */
  | { readonly type: "bumpers_status"; readonly enabled: boolean }
  /** Server → client: persisted chat history for session restoration on reconnect. */
  | {
    readonly type: "chat_history";
    readonly entries: readonly ChatHistoryWireEntry[];
  };

/** Single entry in the chat_history wire event. */
export interface ChatHistoryWireEntry {
  readonly sequence?: number;
  readonly reviewRedirected?: true;
  readonly toolProgress?: true;
  readonly feedbackId?: string;
  readonly generatedImageId?: string;
  readonly triggerSource?: string;
  readonly messageId?: string;
  readonly fileChanges?: readonly ChatFileChange[];
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly attachments?: readonly ChatAttachmentPreview[];
  readonly taint?: ClassificationLevel;
  readonly timestamp: number;
}

/** Messages the client can send. */
export interface ChatQueuedSelection {
  readonly id: string;
  readonly version: number;
  readonly context: string;
}

export type ChatClientMessage =
  | {type:"clipboard";requestId:string}
  | {type:"input_decision"; nonce:string; choice:string; remember?:boolean}
  | { readonly type: "coding"; readonly request: unknown; readonly supportsOwnerQuestions?: boolean }
  | {
    readonly type: "sentinel_attack";
    readonly requestId: string;
    readonly command: string;
  }
  | {
    readonly type: "message";
    readonly queueId?: string;
    readonly requestId?: string;
    readonly content: MessageContent;
    readonly selectedOutput?: string;
    readonly supportsOwnerQuestions?: boolean;
    readonly streamReplies?: boolean;
  }
  | { readonly type: "side_cancel" }
  | {
    readonly type: "owner_question_reply";
    readonly clipboard?: boolean;
    readonly nonce: string;
    readonly answer: string | null;
  }
  | { readonly type: "cancel"; readonly expectedTurn?: string; readonly expectedPrompt?: ChatQueuedSelection }
  | { readonly type: "clear" }
  | { readonly type: "compact" }
  | {
    /**
     * Browser → server: the user has entered a secret value in the password
     * form triggered by a `secret_prompt` event.
     */
    readonly type: "secret_prompt_response";
    /** The nonce from the originating `secret_prompt` event. */
    readonly nonce: string;
    /** The secret value entered by the user, or null if cancelled. */
    readonly value: string | null;
  }
  | {
    /**
     * Browser → server: the user has entered a username+password credential
     * in the two-field form triggered by a `credential_prompt` event.
     */
    readonly type: "credential_prompt_response";
    /** The nonce from the originating `credential_prompt` event. */
    readonly nonce: string;
    /** The username entered by the user, or null if cancelled. */
    readonly username: string | null;
    /** The password entered by the user, or null if cancelled. */
    readonly password: string | null;
  }
  | {
    /**
     * Client → server: the user approved or denied a confirm prompt.
     */
    readonly type: "confirm_prompt_response";
    /** The nonce from the originating `confirm_prompt` event. */
    readonly nonce: string;
    /** Whether the user approved (true) or denied (false). */
    readonly approved: boolean;
  }
  | {
    /**
     * Client → server: the user accepted or dismissed a trigger prompt.
     */
    readonly type: "trigger_prompt_response";
    /** The trigger source identifier. */
    readonly source: string;
    /** Whether the user accepted (true) or dismissed (false). */
    readonly accepted: boolean;
  }
  /** Client → server: toggle bumpers on/off. */
  | { readonly type: "bumpers" };

/** Callback to send a chat event to a specific client. */
export type ChatEventSender = (event: ChatEvent) => void;

type ChatProgress = Extract<ChatEvent, {
  type: "llm_start" | "llm_complete" | "tool_call" | "tool_result" | "reviewed_draft" | "tool_progress";
}>;

/** Events shown while an authenticated conversation is running. */
export function isChatProgressEvent(event: ChatEvent): event is ChatProgress {
  return event.type === "llm_start" || event.type === "llm_complete" ||
    event.type === "tool_call" || event.type === "tool_result" ||
    event.type === "reviewed_draft" || event.type === "tool_progress";
}
