/** @module gateway/named_conversation_turns */

import { resolve } from "@std/path";
import type { SessionId } from "../core/types/session.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import { type ClassificationLevel, maxClassification, parseClassification } from "../core/types/classification.ts";

const idle = new Map<string, PromiseWithResolvers<void>>();
const active = new Map<string, Set<AbortController>>();
const contextPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const previousContexts = (id: string) => "tidepool:previous-contexts:" + id;
const jailPrefix = "tidepool:jail:";
export const namedConversationJailKey = (id: string) => jailPrefix + id;

export async function readJailedConversationIds(storage: StorageProvider): Promise<string[]> {
  const keys = await storage.list(jailPrefix);
  const values = await Promise.all(keys.map(async key =>
    (await storage.get(key)) === "true" ? key.slice(jailPrefix.length) : undefined
  ));
  return values.filter(id => id !== undefined);
}
// A watchdog may release the turn while its floor write is still in flight.
// Every reader of the named context must wait for that write, including the
// owner CLI. A failed write stays pending and is retried before the next read.
type PendingFloor = { level: ClassificationLevel; write?: Promise<void> };
const pendingFloors = new WeakMap<StorageProvider, Map<string, PendingFloor>>();

export function persistNamedTurnFloor(storage: StorageProvider, key: string, level: ClassificationLevel): Promise<void> {
  const floors = pendingFloors.get(storage) ?? new Map<string, PendingFloor>();
  pendingFloors.set(storage, floors);
  const pending = floors.get(key) ?? { level };
  pending.level = maxClassification(pending.level, level);
  floors.set(key, pending);
  pending.write ??= Promise.resolve().then(async () => {
    try {
      for (;;) {
        const raw = await storage.get(key);
        const parsed = parseClassification(raw ?? "PUBLIC");
        const floor = maxClassification(pending.level, parsed.ok ? parsed.value : "RESTRICTED");
        if (raw !== floor) {
          if (storage.compareAndSet) {
            if (!await storage.compareAndSet(key, raw, floor)) continue;
          } else await storage.set(key, floor);
        }
        if (maxClassification(floor, pending.level) === floor) break;
      }
      floors.delete(key);
    } finally {
      pending.write = undefined;
    }
  });
  return pending.write;
}

export function namedConversationSessionId(id: string): SessionId {
  return `named-conversation-${id}` as SessionId;
}

/** Rotate the active session and workspace together while keeping the named tab. */
export async function resetNamedConversation(storage: StorageProvider, id: string) {
  const { contextId } = await readNamedConversationContext(storage, id);
  if (contextId !== id) {
    const retired = await readPreviousContexts(storage, id);
    await storage.set(previousContexts(id), JSON.stringify([...new Set([...retired, contextId])]));
  }
  await storage.set("tidepool:active-context:" + id, crypto.randomUUID());
}

async function readPreviousContexts(storage: StorageProvider, id: string): Promise<string[]> {
  const retired: unknown = JSON.parse(await storage.get(previousContexts(id)) ?? "[]");
  if (!Array.isArray(retired) || retired.some((value) =>
    typeof value !== "string" || !contextPattern.test(value)
  )) {
    throw new Error("The chat's previous workspaces could not be loaded.");
  }
  return retired;
}

export async function namedConversationWorkspaceIds(storage: StorageProvider, id: string) {
  const { contextId } = await readNamedConversationContext(storage, id);
  return new Set([id, contextId, ...await readPreviousContexts(storage, id)]);
}

export async function readNamedConversationContext(storage: StorageProvider, id: string) {
  const contextId = await storage.get("tidepool:active-context:" + id);
  if (contextId !== null && !contextPattern.test(contextId)) {
    throw new Error("The chat context could not be loaded.");
  }
  const floorKey = "tidepool:context-floor:" + (contextId ?? id);
  const pending = pendingFloors.get(storage)?.get(floorKey);
  if (pending) await persistNamedTurnFloor(storage, floorKey, pending.level);
  const floor = parseClassification(
    await storage.get(floorKey) ?? (contextId ? "PUBLIC" : "INTERNAL"),
  );
  return {
    contextId: contextId ?? id,
    sessionId: namedConversationSessionId(contextId ?? id),
    floorKey,
    taint: floor.ok ? floor.value : "RESTRICTED" as const,
  };
}

export function startNamedConversationTurn(baseDir: string, id: string) {
  const key = resolve(baseDir, id);
  if (active.has(key)) return undefined;
  const controller = new AbortController();
  const turns = active.get(key) ?? new Set<AbortController>();
  turns.add(controller);
  active.set(key, turns);
  const done = Promise.withResolvers<void>();
  idle.set(key, done);
  return {
    signal: controller.signal,
    finish() {
      turns.delete(controller);
      if (active.get(key) === turns && turns.size === 0) {
        active.delete(key);
        idle.delete(key);
        done.resolve();
      }
    },
  };
}

export function stopNamedConversationTurns(baseDir: string, id: string) {
  const key = resolve(baseDir, id);
  const stopped = idle.get(key)?.promise;
  for (const turn of active.get(key) ?? []) turn.abort();
  return stopped;
}


/** Queue an automatic completion behind any chat turn or history edit. */
export async function acquireNamedConversationTurn(baseDir: string, id: string) {
  const key = resolve(baseDir, id);
  for (;;) {
    const reservation = startNamedConversationTurn(baseDir, id);
    if (reservation) return reservation;
    await idle.get(key)!.promise;
  }
}
