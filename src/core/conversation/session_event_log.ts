/** Bounded durable journal of the public events for one classified Code session. */
import type { StorageProvider } from "../storage/provider.ts";
import type { ClassificationLevel } from "../types/classification.ts";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const prefix = "coding-event-log:";
const retained = 256;
const maxFollowers = 32;
const maxFollowersPerSession = 8;
const pageSize = 50;

export type SessionTurnOutcome =
  | "completed"
  | "failed"
  | "stopped"
  | "interrupted";

interface SessionTurnRef {
  readonly turnId: string;
  readonly requestId?: string;
  readonly classification: ClassificationLevel;
}

export type SessionLogNotice =
  | "session.location.changed"
  | "session.backgrounded";

type SessionLogPayload =
  | (SessionTurnRef & SessionEventInput)
  | {
    readonly type: SessionLogNotice;
    readonly classification: ClassificationLevel;
  };

export type SessionLogEvent = SessionLogPayload & {
  readonly sequence: number;
  readonly timestamp: string;
};

export type SessionLogFrame =
  | { readonly kind: "event"; readonly event: SessionLogEvent }
  | { readonly kind: "gap" | "synced"; readonly cursor: number };

interface SessionLogState {
  readonly lastSequence: number;
  readonly events: readonly SessionLogEvent[];
  readonly running?: SessionTurnRef;
}

type SessionEventInput =
  | { readonly type: "turn.started" }
  | { readonly type: "turn.finished"; readonly outcome: SessionTurnOutcome }
  | { readonly type: "message.published"; readonly messageId: string };

export class SessionLogError extends Error {}

export function sessionEventLogKey(scope: string) {
  return prefix + scope;
}

/** Encode a completed location change in the same transaction as the session move. */
export function relocateSessionEventLog(
  raw: string | null,
  classification: ClassificationLevel,
) {
  const state: SessionLogState = raw === null
    ? { lastSequence: -1, events: [] }
    : JSON.parse(raw);
  if (state.running) {
    throw new SessionLogError(
      "The Code event log still has an unfinished turn.",
    );
  }
  return JSON.stringify(
    appendEvent(
      state,
      { type: "session.location.changed", classification },
      undefined,
    ),
  );
}

function appendEvent(
  state: SessionLogState,
  fields: SessionLogPayload,
  running: SessionTurnRef | undefined,
): SessionLogState {
  const sequence = state.lastSequence + 1;
  return {
    lastSequence: sequence,
    running,
    events: [...state.events.slice(1 - retained), {
      ...fields,
      sequence,
      timestamp: new Date().toISOString(),
    }],
  };
}

function push(
  state: SessionLogState,
  turn: SessionTurnRef,
  event: SessionEventInput,
): SessionLogState {
  const base = {
    turnId: turn.turnId,
    requestId: turn.requestId,
    classification: turn.classification,
  };
  const fields = event.type === "turn.finished"
    ? { ...base, type: event.type, outcome: event.outcome }
    : event.type === "message.published"
    ? { ...base, type: event.type, messageId: event.messageId }
    : { ...base, type: event.type };
  return appendEvent(
    state,
    fields,
    event.type === "turn.finished" ? undefined : turn,
  );
}

export function createSessionEventLog(storage: StorageProvider) {
  const waiters = new Map<string, Set<() => void>>();
  const followers = new Map<string, number>();
  let count = 0;

  async function load(scope: string) {
    const raw = await storage.get(prefix + scope);
    return {
      raw,
      state: raw === null
        ? { lastSequence: -1, events: [] } as SessionLogState
        : JSON.parse(raw) as SessionLogState,
    };
  }

  async function update(
    scope: string,
    updateState: (state: SessionLogState) => SessionLogState,
  ) {
    if (!storage.compareAndSet) {
      throw new SessionLogError("Atomic session event storage is unavailable.");
    }
    for (let attempt = 0; attempt < 16; attempt++) {
      const { raw, state } = await load(scope);
      const next = updateState(state);
      if (next === state) return;
      if (
        await storage.compareAndSet(prefix + scope, raw, JSON.stringify(next))
      ) {
        for (const wake of waiters.get(scope) ?? []) wake();
        return;
      }
    }
    throw new SessionLogError("The session event log is busy. Try again.");
  }

  async function* stream(
    scope: string,
    after: number,
    options: {
      readonly follow: boolean;
      readonly signal: AbortSignal;
      readonly authorize: (events: readonly SessionLogEvent[]) => Promise<void>;
      readonly pollMs?: number;
    },
  ): AsyncGenerator<SessionLogFrame> {
    const { follow, signal, authorize, pollMs = 2_000 } = options;
    if (!Number.isSafeInteger(after) || after < -1) {
      throw new SessionLogError("Invalid session event cursor.");
    }
    const previous = followers.get(scope) ?? 0;
    if (count >= maxFollowers || previous >= maxFollowersPerSession) {
      throw new SessionLogError(
        "The session event log already has too many subscribers.",
      );
    }
    count++;
    followers.set(scope, previous + 1);
    const listeners = waiters.get(scope) ?? new Set<() => void>();
    waiters.set(scope, listeners);
    let cursor = after;
    let synced = false;
    let highWater: number | undefined;
    try {
      while (!signal.aborted) {
        const notification = Promise.withResolvers<void>();
        const wake = () => notification.resolve();
        listeners.add(wake);
        signal.addEventListener("abort", wake, { once: true });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const { state } = await load(scope);
          highWater ??= state.lastSequence;
          const oldest = state.events[0]?.sequence ?? state.lastSequence + 1;
          const gap = cursor < oldest - 1;
          const start = gap ? oldest - 1 : cursor;
          const events = state.events.filter(({ sequence }) =>
            sequence > start && (synced || sequence <= highWater!)
          ).slice(0, pageSize);
          await authorize(events);
          if (signal.aborted) return;
          if (after > state.lastSequence) {
            throw new SessionLogError(
              "The cursor is newer than this session log.",
            );
          }
          if (gap) {
            cursor = oldest - 1;
            yield { kind: "gap", cursor };
          }
          for (const event of events) {
            if (signal.aborted) return;
            cursor = event.sequence;
            yield { kind: "event", event };
          }
          if (!synced && cursor >= highWater) {
            synced = true;
            yield { kind: "synced", cursor };
            if (!follow) return;
            continue;
          }
          if (events.length) continue;
          timer = setTimeout(wake, pollMs);
          await notification.promise;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          signal.removeEventListener("abort", wake);
          listeners.delete(wake);
        }
      }
    } finally {
      count--;
      const remaining = followers.get(scope)! - 1;
      if (remaining > 0) followers.set(scope, remaining);
      else {
        followers.delete(scope);
        waiters.delete(scope);
      }
    }
  }

  return {
    stream,
    notice(
      scope: string,
      classification: ClassificationLevel,
      type: SessionLogNotice,
    ) {
      if (
        type !== "session.location.changed" && type !== "session.backgrounded"
      ) {
        throw new SessionLogError("Invalid session event.");
      }
      return update(
        scope,
        (state) => appendEvent(state, { classification, type }, state.running),
      );
    },
    start(
      scope: string,
      { turnId, requestId, classification }: SessionTurnRef,
    ) {
      if (
        !uuid.test(turnId) || requestId !== undefined && !uuid.test(requestId)
      ) {
        throw new SessionLogError("Invalid session event turn.");
      }
      const turn = { turnId, requestId, classification };
      return update(scope, (state) => {
        if (state.running?.turnId === turnId) return state;
        const ready = state.running
          ? push(state, state.running, {
            type: "turn.finished",
            outcome: "interrupted",
          })
          : state;
        return push(ready, turn, { type: "turn.started" });
      });
    },
    finish(
      scope: string,
      turnId: string,
      outcome: SessionTurnOutcome,
      messageIds: readonly string[] = [],
    ) {
      return update(scope, (state) => {
        const turn = state.running;
        if (!turn || turn.turnId !== turnId) return state;
        const published = messageIds.slice(-32).filter((id) => uuid.test(id))
          .reduce(
            (next, messageId) =>
              push(next, turn, { type: "message.published", messageId }),
            state,
          );
        return push(published, turn, { type: "turn.finished", outcome });
      });
    },
    async recover(
      scope: string,
      active: () => boolean,
      outcome: (requestId?: string) => Promise<SessionTurnOutcome>,
    ) {
      if (active()) return;
      const { state } = await load(scope);
      if (!state.running || active()) return;
      const result = await outcome(state.running.requestId);
      await update(
        scope,
        (latest) =>
          !active() && latest.running?.turnId === state.running?.turnId
            ? push(latest, state.running!, {
              type: "turn.finished",
              outcome: result,
            })
            : latest,
      );
    },
    async purge(scope: string) {
      await storage.delete(prefix + scope);
      for (const wake of waiters.get(scope) ?? []) wake();
    },
  };
}
