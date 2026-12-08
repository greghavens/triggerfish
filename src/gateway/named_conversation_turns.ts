import { resolve } from "@std/path";
import type { SessionId } from "../core/types/session.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import { parseClassification } from "../core/types/classification.ts";

const idle = new Map<string, PromiseWithResolvers<void>>();
const active = new Map<string, Set<AbortController>>();
const contextPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const previousContexts = (id: string) => "tidepool:previous-contexts:" + id;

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
