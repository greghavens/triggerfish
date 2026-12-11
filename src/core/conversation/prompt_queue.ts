/** Pending user input belongs to its conversation, including its storage policy. */
import type { StorageProvider } from "../storage/provider.ts";

export interface QueuedPrompt<T> {
  readonly id: string;
  readonly value: T;
  readonly version?: number;
}

export const queuedPromptChanged =
  "The queued prompt changed or is already being sent.";

interface PromptDeliveryRecord {
  readonly role: string;
  readonly queuedPromptId?: string;
}

/** Only a persisted user message acknowledges delivery of a queued prompt. */
export function deliveredPromptIds(records: readonly PromptDeliveryRecord[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const row of records) {
    if (row.role === "user" && row.queuedPromptId) ids.add(row.queuedPromptId);
  }
  return ids;
}

export function conversationQueueDelivery<T>(
  queue: ReturnType<typeof conversationPromptQueue<T>>,
  scope: string,
  loadTranscript: () => Promise<readonly PromptDeliveryRecord[]>,
  current: () => boolean,
) {
  async function delivered(id: string) {
    return deliveredPromptIds(await loadTranscript()).has(id);
  }
  async function settle(id: string) {
    const saved = await delivered(id);
    if (saved) await queue.take(scope, id);
    return saved;
  }
  return {
    delivered,
    settle,
    async pending() {
      const entries = await queue.list(scope);
      if (!entries.length) return entries;
      const accepted = deliveredPromptIds(await loadTranscript());
      for (const entry of entries) {
        if (!accepted.has(entry.id)) break;
        await queue.take(scope, entry.id);
      }
      return await queue.list(scope);
    },
    async read(id: string) {
      const head = (await queue.list(scope))[0];
      if (head?.id !== id || await settle(id) || !current()) return;
      return head.value;
    },
  };
}

const queueCapacity = 10;

interface QueueState<T> {
  items: QueuedPrompt<T>[];
  consumed: string[];
  withdrawal?: { readonly token: string; readonly item: QueuedPrompt<T> };
}

export const promptQueueKey = (scope: string) =>
  `conversation:pending-input:${scope}`;

function forget<T>(state: QueueState<T>, consumed: QueuedPrompt<T>[]) {
  state.consumed = [...state.consumed, ...consumed.map((item) => item.id)]
    .slice(-128);
}

/**
 * The stored queue after consuming one pending entry, recorded among the
 * consumed ids like a take or cancel. Callers commit it atomically with the
 * record of where the entry went; nothing is written here.
 */
export function consumePromptQueueEntry<T>(raw: string | null, id: string) {
  if (raw === null) return;
  const state: QueueState<T> = JSON.parse(raw);
  const position = state.items.findIndex((item) => item.id === id);
  if (position < 0) return;
  const [item] = state.items.splice(position, 1);
  forget(state, [item]);
  return { item, position, value: JSON.stringify(state) };
}

/** Prepare a revision-checked queue removal or reconcile its correlated receipt. */
export function preparePromptWithdrawal<T>(
  raw: string | null,
  id: string,
  version: number,
  token: string,
  acknowledge: boolean,
) {
  const state: QueueState<T> = raw ? JSON.parse(raw) : { items: [], consumed: [] };
  const withdrawal = state.withdrawal;
  if (withdrawal?.token === token && withdrawal.item.id === id &&
    (withdrawal.item.version ?? 0) === version) {
    if (!acknowledge) return { status: "returned" as const, item: withdrawal.item };
    delete state.withdrawal;
    return { status: "acknowledged" as const, value: JSON.stringify(state) };
  }
  if (acknowledge) {
    if (withdrawal?.token === token || state.items.some((item) => item.id === id)) {
      return { status: "changed" as const };
    }
    if (withdrawal?.item.id === id) return { status: "busy" as const };
    // An acknowledgment may have committed before its reply was lost.
    return { status: "acknowledged" as const };
  }
  if (withdrawal) return { status: "busy" as const };
  const position = state.items.findIndex((item) => item.id === id);
  if (position < 0 || (state.items[position].version ?? 0) !== version) {
    return { status: "changed" as const };
  }
  const [item] = state.items.splice(position, 1);
  forget(state, [item]);
  state.withdrawal = { token, item };
  return { status: "returned" as const, item, value: JSON.stringify(state) };
}

/** Prepare a full queue clear for a batch that also settles pending hand-offs. */
export function clearPromptQueueEntries<T>(raw: string, expectedWithdrawal?: string) {
  const state: QueueState<T> = JSON.parse(raw);
  const pendingWithdrawal = state.withdrawal?.item.id;
  const discarded = pendingWithdrawal !== undefined && pendingWithdrawal === expectedWithdrawal;
  if (discarded) delete state.withdrawal;
  const items = state.items.splice(0);
  forget(state, items);
  return {
    items,
    discarded,
    pendingWithdrawal: discarded ? undefined : pendingWithdrawal,
    value: JSON.stringify(state),
  };
}

/** The ids of the stored pending entries, in queue order. */
export function pendingPromptIds(raw: string | null): string[] {
  if (raw === null) return [];
  const state: QueueState<unknown> = JSON.parse(raw);
  return state.items.map((item) => item.id);
}

/**
 * The stored queue with one pending entry, at exactly `version`, placed ahead
 * of every ordinary waiting entry: directly after the leading entries in
 * `fenced` (claimed by their own turn, or promoted earlier), never ahead of
 * them. It keeps its id, value and version and nothing is consumed. Returns
 * `raw` unchanged when it is already there, and undefined when the entry is
 * absent or changed. Callers commit the result atomically; nothing is written
 * here.
 */
export function promotePromptQueueEntry<T>(
  raw: string | null,
  id: string,
  version: number,
  fenced: ReadonlySet<string>,
): string | undefined {
  if (raw === null) return;
  const state: QueueState<T> = JSON.parse(raw);
  const from = state.items.findIndex((item) => item.id === id);
  const item = state.items[from];
  if (!item || (item.version ?? 0) !== version) return;
  let to = 0;
  while (to < from && fenced.has(state.items[to].id)) to++;
  if (to === from) return raw;
  state.items.splice(from, 1);
  state.items.splice(to, 0, item);
  return JSON.stringify(state);
}

/** Reinsert an undelivered item only while its consumption still belongs to this queue. */
export function restoreConsumedPrompt<T>(
  raw: string | null,
  item: QueuedPrompt<T>,
  position: number,
): string | undefined {
  if (!raw) return;
  const state: QueueState<T> = JSON.parse(raw);
  if (state.items.length >= queueCapacity || !state.consumed.includes(item.id) ||
    state.items.some((entry) => entry.id === item.id)) return;
  state.items.splice(Math.min(position, state.items.length), 0, item);
  state.consumed = state.consumed.filter((id) => id !== item.id);
  return JSON.stringify(state);
}

export function conversationPromptQueue<T = unknown>(
  storage: StorageProvider,
  current = () => true,
) {
  function check() {
    if (!current()) throw Error("The conversation changed.");
  }

  async function read(scope: string) {
    check();
    const raw = await storage.get(promptQueueKey(scope));
    check();
    const state: QueueState<T> = raw
      ? JSON.parse(raw)
      : { items: [], consumed: [] };
    return { raw, state };
  }

  async function update<R>(scope: string, edit: (state: QueueState<T>) => R) {
    if (!storage.compareAndSet) {
      throw Error("Atomic prompt storage is unavailable.");
    }
    while (true) {
      const { raw, state } = await read(scope);
      const result = edit(state);
      const value = JSON.stringify(state);
      if (
        raw === value ||
        await storage.compareAndSet(promptQueueKey(scope), raw, value)
      ) return result;
    }
  }

  return {
    async list(scope: string) {
      return (await read(scope)).state.items;
    },
    async snapshot(scope: string) {
      const { state } = await read(scope);
      return { items: state.items, pendingWithdrawal: state.withdrawal?.item.id };
    },
    /** Report whether an id is pending or was recently consumed in this scope. */
    async lookup(scope: string, id: string) {
      const { state } = await read(scope);
      const item = state.items.find((entry) => entry.id === id);
      if (item) return { state: "pending" as const, item };
      return state.consumed.includes(id)
        ? { state: "consumed" as const }
        : undefined;
    },
    add(scope: string, id: string, value: T) {
      return update(scope, (state) => {
        if (
          state.consumed.includes(id) ||
          state.items.some((item) => item.id === id)
        ) return state.items;
        if (state.items.length >= queueCapacity) throw Error("The prompt queue is full.");
        state.items.push({ id, value });
        return state.items;
      });
    },
    edit(scope: string, id: string, version: number, replace: (value: T) => T) {
      return update(scope, (state) => {
        const index = state.items.findIndex((item) => item.id === id);
        const item = state.items[index];
        if (!item || (item.version ?? 0) !== version) {
          throw Error(queuedPromptChanged);
        }
        state.items[index] = {
          id,
          value: replace(item.value),
          version: version + 1,
        };
        return state.items;
      });
    },
    /**
     * Reposition one pending entry. The caller's observed order and the
     * entry's version must both still be current; the entry keeps its id,
     * value and version.
     */
    move(
      scope: string,
      id: string,
      version: number,
      order: readonly string[],
      position: number,
    ) {
      return update(scope, (state) => {
        const from = state.items.findIndex((item) => item.id === id);
        const item = state.items[from];
        if (
          !item || (item.version ?? 0) !== version ||
          order.length !== state.items.length ||
          state.items.some((entry, index) => entry.id !== order[index])
        ) throw Error(queuedPromptChanged);
        if (
          !Number.isSafeInteger(position) || position < 0 ||
          position >= state.items.length
        ) throw Error("Invalid queued prompt position.");
        if (from !== position) {
          state.items.splice(from, 1);
          state.items.splice(position, 0, item);
        }
        return state.items;
      });
    },
    cancel(scope: string, id: string) {
      return update(scope, (state) => {
        const position = state.items.findIndex((item) => item.id === id);
        if (position < 0) return false;
        forget(state, state.items.splice(position, 1));
        return true;
      });
    },
    take(scope: string, id: string) {
      return update(scope, (state) => {
        if (state.items[0]?.id !== id) return null;
        const [head] = state.items.splice(0, 1);
        forget(state, [head]);
        return head;
      });
    },
    clear(scope: string) {
      return update(scope, (state) => {
        forget(state, state.items.splice(0));
        return state.items;
      });
    },
  };
}

/** Serve the same session operation after its caller has authorized the conversation. */
export async function applyPromptQueue<T>(
  queue: ReturnType<typeof conversationPromptQueue<T>>,
  scope: string,
  request: {
    operation?: unknown;
    queueId?: unknown;
    entry?: unknown;
    version?: unknown;
  },
  parse: (entry: unknown) => T,
  replace?: (value: T, entry: unknown) => T,
) {
  const { operation, queueId } = request;
  if (operation === "list") return { items: await queue.list(scope) };
  if (operation === "clear") return { items: await queue.clear(scope) };
  if (
    typeof queueId !== "string" ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(queueId)
  ) {
    throw Error("Invalid queued prompt ID.");
  }
  if (operation === "take") return { item: await queue.take(scope, queueId) };
  if (operation === "add") {
    return { items: await queue.add(scope, queueId, parse(request.entry)) };
  }
  if (operation === "edit" && replace) {
    const { version } = request;
    if (
      typeof version !== "number" || !Number.isSafeInteger(version) ||
      version < 0
    ) {
      throw Error("Invalid queued prompt version.");
    }
    return {
      items: await queue.edit(
        scope,
        queueId,
        version,
        (value) => replace(value, request.entry),
      ),
    };
  }
  throw Error("Unknown prompt queue operation.");
}
