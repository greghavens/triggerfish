import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
import { chatCommandName } from "../../../../src/core/chat_command.ts";
import { editChatText, parseChatContent, type MessageContent } from "../../../../src/core/image/content.js";
import { conversationQueue, type PromptEdit, type QueueOperation, type QueueOptions, type QueueReply } from "./prompt_queue.svelte.js";
import { isConnected, onTopic, offTopic, send } from "./websocket.svelte.js";

export interface QueuedChatInput {
  content: MessageContent;
  selectedOutput: string;
}

export function editTransientPrompt<T extends QueuedChatInput & { id: string }>(
  queue: T[],
  item: QueuedPrompt<QueuedChatInput>,
  change: PromptEdit,
  replace: (value: T, content: MessageContent) => T,
) {
  const index = queue.findIndex(({ id }) => id === item.id);
  if (index < 0) throw Error("The queued prompt is already being sent.");
  const existing = queue[index];
  const content = parseChatContent(editChatText(existing.content, change.text, change.clipboard));
  if (content === undefined || chatCommandName(change.text)) throw Error("Enter a chat message to queue.");
  queue[index] = replace(existing, content);
}

export function promoteTransientPrompt<T extends { id: string }>(queue: T[], id: string) {
  const index = queue.findIndex(item => item.id === id);
  if (index < 0) return false;
  if (index > 0) queue.unshift(queue.splice(index, 1)[0]);
  return true;
}

export function listTransientPrompts<T extends QueuedChatInput & { id: string }>(queue: T[]) {
  return queue.filter(({ content }) => typeof content !== "string" || !chatCommandName(content))
    .map(({ id, content, selectedOutput }) => ({ id, value: { content, selectedOutput } }));
}

/** Client-side delivery state for queues acknowledged by a server-side turn. */
export function queuedDelivery<T>(head: () => QueuedPrompt<T> | undefined) {
  let blocked: string | undefined;
  let operations = 0;
  let editing = false;

  async function track<R>(work: () => Promise<R>) {
    operations++;
    try { return await work(); }
    finally { operations--; }
  }

  return {
    get busy() { return operations > 0 || editing; },
    get next() {
      const item = head();
      return item?.id === blocked ? undefined : item;
    },
    setEditing(value: boolean) { editing = value; },
    pause(id = head()?.id) { blocked = id; },
    resume() { blocked = undefined; },
    async refresh(load: () => Promise<unknown>, attempted?: string) {
      if (attempted) blocked = attempted;
      try {
        await track(load);
      } catch (error) {
        blocked = attempted ?? head()?.id;
        throw error;
      }
      const id = head()?.id;
      if (id !== blocked) blocked = undefined;
      return !!attempted && id === attempted;
    },
    track,
  };
}

export function chatPromptQueue(chatId: string) {
  let context = $state<string>();
  let lastContext: string | undefined;
  let supported = $state(false);
  let revision = 0;
  let operations = Promise.resolve();
  const failedWrites = new Map<string, string>();
  let clears = 0;
  const queue = conversationQueue<QueuedChatInput>(async (operation, options) => {
    const expected = revision;
    if (operation !== "list" && !context) await request("list", {});
    if (expected !== revision) throw Error("The chat changed before its prompt queue could be updated.");
    return request(operation, options);
  });

  function request(operation: QueueOperation, options: QueueOptions<QueuedChatInput>) {
    const expected = revision;
    return new Promise<QueueReply<QueuedChatInput>>((resolve, reject) => {
      if (!isConnected()) { reject(Error("Reconnect to access queued prompts.")); return; }
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => finish(Error("The prompt queue did not respond.")), 15_000);
      function finish(error?: Error, reply?: QueueReply<QueuedChatInput>) {
        clearTimeout(timer);
        offTopic("chats", receive);
        offTopic("shell", disconnected);
        if (error) reject(error); else resolve(reply!);
      }
      function receive(event: Record<string, unknown>) {
        if (event.requestId !== requestId || event.chatId !== chatId) return;
        if (expected !== revision) {
          finish(Error("The chat changed before its prompt queue could be updated."));
          return;
        }
        if (event.type !== "prompt_queue" || typeof event.context !== "string") {
          finish(Error(String(event.message ?? "The prompt queue could not be accessed.")));
          return;
        }
        if (lastContext && event.context !== lastContext) {
          revision++;
          failedWrites.clear();
          delivery.resume();
        }
        lastContext = event.context;
        context = event.context;
        finish(undefined, event as QueueReply<QueuedChatInput>);
      }
      function disconnected(event: Record<string, unknown>) {
        if (event.type === "ws_disconnected") finish(Error("The gateway disconnected."));
      }
      onTopic("chats", receive);
      onTopic("shell", disconnected);
      send({ topic: "chats", action: "prompt_queue", chatId,
        context: operation === "list" ? undefined : context, operation, ...options, requestId });
    });
  }

  function sequence<T>(action: () => Promise<T>) {
    const expected = revision;
    const result = operations.then(() => {
      if (expected !== revision || !supported) throw Error("The chat changed before its prompt queue could be updated.");
      return action();
    });
    operations = result.then(() => {}, () => {});
    return result;
  }

  const delivery = queuedDelivery(() => context ? queue.items[0] : undefined);
  const retryKey = (value: QueuedChatInput) => JSON.stringify(value);

  function invalidate(rotated = false) {
    revision++;
    context = undefined;
    if (rotated) {
      lastContext = undefined;
      delivery.resume();
      failedWrites.clear();
    }
  }

  return {
    get supported() { return supported; },
    get busy() { return delivery.busy; },
    get clearing() { return clears > 0; },
    get next() { return delivery.next; },
    get items() { return context ? queue.items : []; },
    hasFailedWrite: (value: QueuedChatInput) => failedWrites.has(retryKey(value)),
    resume: delivery.resume,
    setEditing: delivery.setEditing,
    pause: delivery.pause,
    advertise(available: boolean) {
      if (supported !== available) invalidate();
      supported = available;
    },
    invalidate,
    async refresh(attempted?: string) {
      await delivery.refresh(() => sequence(queue.refresh), attempted);
      return !!attempted && queue.items.some(item => item.id === attempted);
    },
    add(value: QueuedChatInput) {
      const key = retryKey(value);
      const id = failedWrites.get(key) ?? crypto.randomUUID();
      return delivery.track(() => sequence(async () => {
        try {
          await queue.add(value, id);
          failedWrites.delete(key);
        } catch (error) {
          failedWrites.set(key, id);
          throw error;
        }
      }));
    },
    edit: (item: QueuedPrompt<QueuedChatInput>, entry: PromptEdit) => delivery.track(() => sequence(async () => {
      const expected = revision;
      try {
        await queue.edit(item, entry);
      } catch (error) {
        if (expected === revision && isConnected()) await queue.refresh().catch(() => {});
        throw error;
      }
    })),
    promote: (item: QueuedPrompt<QueuedChatInput>) => delivery.track(() => sequence(async () => {
      const expected = revision;
      try {
        await queue.promote(item);
        if (expected !== revision || !context) throw Error("The chat changed before its prompt could be sent.");
        delivery.resume();
        return { id: item.id, version: item.version ?? 0, context };
      } catch (error) {
        if (expected === revision && isConnected()) await queue.refresh().catch(() => {});
        throw error;
      }
    })),
    clear() {
      clears++;
      return delivery.track(() => sequence(async () => {
        // Earlier writes finish first. Later submissions start behind this clear.
        const expected = revision;
        if (!context) await queue.refresh();
        if (expected !== revision) throw Error("The chat changed before its prompt queue could be cleared.");
        const removed = queue.items;
        try {
          await queue.clear();
        } catch (error) {
          delivery.pause();
          throw error;
        }
        delivery.resume();
        failedWrites.clear();
        return removed;
      })).finally(() => clears--);
    },
  };
}
