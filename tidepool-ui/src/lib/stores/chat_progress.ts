import type { ChatHistoryWireEntry } from "../../../../src/core/types/chat_event.ts";
import type { ToolCall } from "../types.js";

export interface ChatProgress {
  tools: ToolCall[];
  partial: string;
  waitingForModel: boolean;
}

export function emptyChatProgress(): ChatProgress {
  return { tools: [], partial: "", waitingForModel: false };
}

const webTools = new Set(["web_search", "web_fetch", "brave_search", "google_search"]);

type Publication = ChatHistoryWireEntry & { toolCalls: ToolCall[] };
type ProgressOptions = { toolDetails?: boolean; stream?: boolean; toolLimit?: number };

/** Apply a Chat wire event. A published row takes ownership of the preceding tool activity. */
export function applyChatProgress(
  progress: ChatProgress,
  event: Record<string, unknown>,
  messages: readonly { messageId?: string; toolCalls?: ToolCall[] }[],
  publish: (entry: Publication) => void,
  { toolDetails = true, stream = true, toolLimit }: ProgressOptions = {},
): boolean {
  switch (event.type) {
    case "tool_progress":
    case "reviewed_draft": {
      const entry = event.entry as ChatHistoryWireEntry | undefined;
      if (entry?.role !== "assistant" || typeof entry.text !== "string") return false;
      const existing = entry.messageId ? messages.find(row => row.messageId === entry.messageId) : undefined;
      if (existing) {
        // History can arrive before the live publication for this step.
        if (existing === messages.at(-1) && existing.toolCalls === undefined) {
          existing.toolCalls = progress.tools;
          progress.tools = [];
          if (event.type === "tool_progress") progress.partial = "";
        }
        return true;
      }
      if (event.type === "tool_progress") progress.partial = "";
      const toolCalls = progress.tools;
      progress.tools = [];
      publish({ ...entry, toolCalls });
      break;
    }
    case "llm_start":
      progress.waitingForModel = true;
      progress.partial = "";
      break;
    case "llm_complete":
      progress.waitingForModel = false;
      break;
    case "response_chunk":
      if (stream && typeof event.text === "string") progress.partial += event.text;
      break;
    case "tool_call":
      if (typeof event.name !== "string" || (!toolDetails && !/^[a-zA-Z0-9_.:-]{1,128}$/.test(event.name))) return false;
      progress.partial = "";
      progress.tools.push({
        id: crypto.randomUUID(), name: event.name, state: "running",
        ...(toolDetails && {
          args: typeof event.args === "string" ? event.args : JSON.stringify(event.args ?? {}),
          isWeb: webTools.has(event.name),
        }),
      });
      if (toolLimit && progress.tools.length > toolLimit) progress.tools = progress.tools.slice(-toolLimit);
      break;
    case "tool_result": {
      const tool = progress.tools.findLast(item => item.name === event.name && item.state === "running");
      if (tool) {
        tool.state = event.blocked === true ? "error" : "done";
        if (toolDetails && typeof event.result === "string") tool.result = event.result;
      }
      break;
    }
    default:
      return false;
  }
  return true;
}
