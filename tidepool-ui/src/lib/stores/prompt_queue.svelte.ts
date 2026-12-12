import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
import type { ImageContentBlock } from "../../../../src/core/image/content.ts";
import type { CodeDraftCapacity } from "../../../../src/core/conversation/code_prompt_text.ts";

export type QueueOperation = "list" | "add" | "edit" | "take" | "clear" | "cancel" | "move" | "promote";
/**
 * A returned draft. Context fields appear only when the withdrawal asked for
 * them; callers validate every field before using it.
 */
export interface QueueDraft {
  text: string;
  clipboard: boolean;
  checkoutFiles?: unknown;
  reviewComments?: unknown;
  images?: ImageContentBlock[];
  attachment?: { name: string; suffix: string };
}
export interface QueueReply<T> {
  items?: QueuedPrompt<T>[];
  item?: QueuedPrompt<T> | null;
  cancelled?: boolean;
  pendingWithdrawal?: string;
  withdrawal?: "returned" | "acknowledged" | "busy" | "changed";
  draft?: QueueDraft;
}
export interface WithdrawOptions { includeContext?: true; capacity?: CodeDraftCapacity }
export interface PromptEdit { text: string; clipboard?: boolean; removedCheckoutFiles?: number[]; removedImages?: number[]; removedReviewComments?: number[] }
export interface QueueOptions<T> {
  queueId?: string;
  entry?: T | PromptEdit;
  version?: number;
  position?: number;
  order?: string[];
  withdrawalId?: string;
  acknowledge?: true;
  includeContext?: true;
  capacity?: CodeDraftCapacity;
  discardWithdrawal?: string;
}

/** Serialize input changes from this client. The gateway arbitrates between clients. */
export function conversationQueue<T>(request: (operation: QueueOperation, options: QueueOptions<T>) => Promise<QueueReply<T>>) {
  let items = $state.raw<QueuedPrompt<T>[]>([]);
  let pendingWithdrawal = $state<string>();
  let pending = Promise.resolve();
  function sequence<R>(work: () => Promise<R>) {
    const result = pending.then(work);
    pending = result.then(() => {}, () => {});
    return result;
  }
  async function load(operation: QueueOperation, options: QueueOptions<T> = {}) {
    const reply = await request(operation, options);
    if (!Array.isArray(reply.items)) throw Error("The prompt queue could not be loaded.");
    items = reply.items;
    if (operation === "list" || operation === "clear") pendingWithdrawal = reply.pendingWithdrawal;
    return { items, pendingWithdrawal };
  }
  return {
    get items() { return items; },
    get pendingWithdrawal() { return pendingWithdrawal; },
    refresh: () => sequence(() => load("list")),
    add: (entry: T, queueId: string = crypto.randomUUID()) => sequence(() => load("add", { entry, queueId })),
    edit: (item: QueuedPrompt<T>, entry: PromptEdit) => sequence(() => load("edit", {
      queueId: item.id, version: item.version ?? 0, entry,
    })),
    clear: (discardWithdrawal?: string) => sequence(() => load("clear", { discardWithdrawal })),
    /** Remove one pending entry; reports false when it already left the queue. */
    cancel: (item: QueuedPrompt<T>) => sequence(async () => {
      const { cancelled } = await request("cancel", { queueId: item.id });
      await load("list");
      return cancelled === true;
    }),
    /** `includeContext` asks for the entry's attachments with the returned text. */
    withdraw: (queueId: string, version: number, withdrawalId: string, acknowledge = false, options: WithdrawOptions = {}) =>
      sequence(async () => {
        const reply = await request("cancel", {
          queueId, version, withdrawalId, ...(acknowledge && { acknowledge: true }),
          ...(options.includeContext === true && { includeContext: true }),
          ...(options.capacity && { capacity: options.capacity }),
        });
        if (reply.withdrawal === "returned") {
          items = items.filter(({ id }) => id !== queueId);
          pendingWithdrawal = queueId;
        } else if (reply.withdrawal === "acknowledged" && pendingWithdrawal === queueId) {
          pendingWithdrawal = undefined;
        }
        return reply;
      }),
    promote: (item: QueuedPrompt<T>) => sequence(() => load("promote", {
      queueId: item.id, version: item.version ?? 0,
    })),
    /** Reposition one entry against the order and version this client shows. */
    move: (item: QueuedPrompt<T>, position: number) => sequence(() => load("move", {
      queueId: item.id, version: item.version ?? 0, position, order: items.map(({ id }) => id),
    })),
    take: (expectedId?: string) => sequence(async () => {
      const head = items[0];
      if (!head || expectedId !== undefined && expectedId !== head.id) return null;
      const { item } = await request("take", { queueId: head.id });
      if (item?.id === head.id) items = items.slice(1);
      else await load("list");
      return item ?? null;
    }),
  };
}
