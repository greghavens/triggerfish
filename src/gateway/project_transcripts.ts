/**
 * Publishes and recovers transcripts for project coding sessions.
 *
 * @module
 */

import { retryStorageCleanup } from "./storage_cleanup.ts";
import { createLogger } from "../core/logger/mod.ts";
import type {
  ConversationAppendInput,
  MessageStore,
} from "../core/conversation/mod.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

const maxTranscriptEntries = 200;
const maxTranscriptLength = 96_000;

const stagingPrefix = "project:transcript-staging:";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const log = createLogger("project-transcripts");

/** An import remains private until its durable staging marker is cleared. */
export async function publishedProjectSession(
  storage: StorageProvider,
  pointer: string,
) {
  const entry = await storage.get(pointer);
  return entry !== null && await storage.get(stagingPrefix + pointer) === null
    ? entry
    : null;
}

async function purgeStagedTranscript(
  storage: StorageProvider,
  messages: MessageStore,
  marker: string,
) {
  const id = await storage.get(marker);
  if (id === null) return;
  const pointer = marker.slice(stagingPrefix.length);
  if (
    !pointer.startsWith("session-id:") || !uuid.test(pointer.slice(-36)) ||
    !uuid.test(id) || !messages.deleteSession
  ) {
    throw Error("Invalid staged transcript.");
  }
  // Remove the pointer first. It can have committed immediately before a storage error.
  await storage.delete(pointer);
  await messages.deleteSession(id);
  await storage.delete(marker);
}

export async function recoverProjectTranscripts(
  storage: StorageProvider,
  messages: MessageStore,
) {
  try {
    const markers = await retryStorageCleanup(() =>
      storage.list(stagingPrefix)
    );
    await Promise.all(
      markers.map((marker) =>
        navigator.locks.request(
          marker,
          () =>
            retryStorageCleanup(() =>
              purgeStagedTranscript(storage, messages, marker)
            ),
        )
      ),
    );
  } catch (error) {
    log.error("Staged project transcript cleanup remains pending", { error });
  }
}

export async function handleProjectTranscript(
  request: Record<string, unknown>,
  channelPrefix: string,
  classification: ClassificationLevel,
  storage: StorageProvider,
  messages: MessageStore,
) {
  const key = "session-id:" + channelPrefix;
  const action = request.action;
  if (action === "sessions") {
    const sessions = await storage.list(key);
    const staging = new Set(
      (await storage.list(stagingPrefix + key)).map((marker) =>
        marker.slice(stagingPrefix.length)
      ),
    );
    return {
      sessions: sessions.filter((pointer) => !staging.has(pointer)).map(
        (pointer) => pointer.slice(key.length),
      ).sort(),
    };
  }
  async function restore(id: unknown) {
    if (
      typeof id !== "string" ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
    ) {
      throw new Error("Supply a session ID.");
    }
    const entry = await publishedProjectSession(storage, key + id);
    if (!entry) throw new Error("The session was not found.");
    return JSON.parse(entry).id as string;
  }
  const full = request.full === true;
  const source = action === "import"
    ? undefined
    : await restore(request.session);
  const records = source ? await messages.loadSession(source) : [];
  if (
    records.some((entry) => !canFlowTo(entry.classification, classification))
  ) {
    throw new Error("The conversation cannot flow to this classification.");
  }
  if (action === "export" || action === "history") {
    const entries = full && action === "export" ? records : records
      .filter(({ role }) => role === "assistant" || role === "user")
      .map(({ role, classification, content }) => ({
        role,
        classification,
        content: redactCredentialText(content),
      }));
    return { version: 1, entries };
  }
  const raw = action === "fork"
    ? records.filter(({ role }) => role === "assistant" || role === "user")
    : (request.transcript as { version?: number; entries?: unknown } | null)
        ?.version === 1
    ? (request.transcript as { entries?: unknown }).entries
    : undefined;
  if (
    !Array.isArray(raw) ||
    (action !== "fork" && (raw.length > maxTranscriptEntries ||
      JSON.stringify(raw).length > maxTranscriptLength))
  ) throw new Error("Invalid or oversized transcript.");
  const session = crypto.randomUUID();
  const id = crypto.randomUUID();
  const imported: ConversationAppendInput[] = [];
  for (const entry of raw) {
    if (
      !entry || (entry.role !== "assistant" && entry.role !== "user") ||
      typeof entry.content !== "string" ||
      !["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].includes(
        entry.classification,
      ) ||
      !canFlowTo(entry.classification, classification)
    ) throw new Error("Invalid transcript entry.");
    imported.push({
      session_id: id,
      role: entry.role,
      classification: entry.classification,
      content: redactCredentialText(entry.content),
    });
  }
  if (!messages.deleteSession) {
    throw Error("Transcript import is unavailable for this store.");
  }
  const pointer = key + session;
  const marker = stagingPrefix + pointer;
  return await navigator.locks.request(marker, async () => {
    try {
      await storage.set(marker, id);
      for (const entry of imported) await messages.append(entry);
      await storage.set(
        pointer,
        JSON.stringify({ id, createdAt: new Date().toISOString() }),
      );
      // Deleting the marker is the commit point. Check whether the write took effect if acknowledgement failed.
      try {
        await storage.delete(marker);
      } catch (error) {
        if (await retryStorageCleanup(() => storage.get(marker)) !== null) {
          throw error;
        }
      }
    } catch (error) {
      await retryStorageCleanup(() =>
        purgeStagedTranscript(storage, messages, marker)
      );
      throw error;
    }
    return { session, imported: imported.length };
  });
}
