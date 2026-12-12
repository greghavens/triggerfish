import type { ChatQueuedSelection } from "../core/types/chat_event.ts";
import { conversationPromptQueue, conversationQueueDelivery } from "../core/conversation/prompt_queue.ts";
import type { MessageStore } from "../core/conversation/conversation_types.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  editChatText,
  extractText,
  type MessageContent,
  parseChatContent,
} from "../core/image/content.ts";
import { chatCommandName } from "../core/chat_command.ts";

export interface QueuedChatInput {
  content: MessageContent;
  selectedOutput: string;
}

export const ownerQueueLock = "owner:pending-input";
const ownerClaimed = new Set<string>();

export function ownerPromptClaimed(scope: string, id: string) {
  return ownerClaimed.has(JSON.stringify([scope, id]));
}

export function claimOwnerPrompt(scope: string, id: string) {
  const key = JSON.stringify([scope, id]);
  ownerClaimed.add(key);
  return () => ownerClaimed.delete(key);
}

export function editQueuedChatInput(
  value: QueuedChatInput,
  entry: unknown,
): QueuedChatInput {
  if (
    !entry || typeof entry !== "object" || !("text" in entry) ||
    typeof entry.text !== "string" ||
    ("clipboard" in entry && typeof entry.clipboard !== "boolean")
  ) throw Error("Enter a chat message to queue.");
  return parseQueuedChatInput({
    ...value,
    content: editChatText(
      value.content,
      entry.text,
      "clipboard" in entry && entry.clipboard === true,
    ),
  });
}

export function parseQueuedChatInput(entry: unknown): QueuedChatInput {
  if (!entry || typeof entry !== "object" || !("content" in entry)) {
    throw Error("Enter a message to queue.");
  }
  const content = parseChatContent(entry.content);
  if (!content || chatCommandName(extractText(content))) {
    throw Error("Enter a chat message to queue.");
  }
  const selectedOutput =
    "selectedOutput" in entry && typeof entry.selectedOutput === "string"
      ? entry.selectedOutput
      : "";
  if (selectedOutput.length > 256) throw Error("Invalid selected output.");
  return { content, selectedOutput };
}

/** A transcript row is the durable acknowledgement, even if its client disconnected. */
export function queuedChatDelivery(
  storage: StorageProvider,
  messages: MessageStore,
  scope: string,
  current: () => boolean,
) {
  const queue = conversationPromptQueue<QueuedChatInput>(storage, current);
  return conversationQueueDelivery(queue, scope, () => messages.loadSession(scope), current);
}


/** Recheck an acknowledged promotion within the conversation's queue lock. */
export async function queuedChatHeadMatches(
  storage: StorageProvider,
  scope: string,
  binding: string,
  selection: ChatQueuedSelection,
  current: () => boolean,
) {
  if (!current() || !selection || selection.context !== binding ||
    typeof selection.id !== "string" || !Number.isSafeInteger(selection.version)) return false;
  const [head] = await conversationPromptQueue<QueuedChatInput>(storage).list(scope);
  return current() && head?.id === selection.id && (head.version ?? 0) === selection.version;
}
