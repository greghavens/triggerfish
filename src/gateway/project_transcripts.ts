/**
 * Publishes and recovers transcripts for project coding sessions.
 *
 * @module
 */

import {
  ChatHistoryEditError,
  truncateChatHistory,
  visibleChatHistoryMessage,
  visibleCompactionCheckpoints,
} from "./chat_history.ts";
import {
  stageConversationPrefix,
  stageConversationRecords,
} from "../core/conversation/branch.ts";
import {
  FULL_TRANSCRIPT_LIMIT,
  LEGACY_TRANSCRIPT_LIMIT,
} from "../core/conversation/transcript_limits.ts";
import {
  parsePortableRecords,
  portableRecord,
  publicTranscriptText,
  transcriptText,
} from "../core/conversation/transcript_transfer.ts";
import { chatAttachments } from "../core/image/content.ts";
import { promptQueueKey } from "../core/conversation/prompt_queue.ts";
import {
  parseSessionPageRequest,
  sessionPage,
  wantsSessionPage,
} from "./project_session_page.ts";
import { createInstructionEntryStore } from "../core/conversation/instruction_entries.ts";
import {
  copyCodeSessionSelection,
  purgeCodeSessionSelection,
} from "./code_session_model.ts";
import { retryStorageCleanup } from "./storage_cleanup.ts";
import { createLogger } from "../core/logger/mod.ts";
import type {
  ConversationAppendInput,
  ConversationRecord,
  MessageStore,
} from "../core/conversation/mod.ts";
import type { StorageCompareAndSet, StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

export class ProjectTranscriptError extends Error {}

const maxTranscriptEntries = 200;
const maxFullTranscriptEntries = 2_000;

function transcriptFits(value: unknown, limit: number) {
  const json = JSON.stringify(value);
  return json.length <= limit &&
    new TextEncoder().encode(json).byteLength <= limit;
}

const stagingPrefix = "project:transcript-staging:";
const deletingPrefix = "project:transcript-deleting:";
const resettingPrefix = "project:transcript-resetting:";
const deletedPrefix = "project:transcript-deleted:";
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const log = createLogger("project-transcripts");

/** An import remains private until its durable staging marker is cleared. */
export async function publishedProjectSession(
  storage: StorageProvider,
  pointer: string,
) {
  const entry = await storage.get(pointer);
  return entry !== null &&
      await storage.get(stagingPrefix + pointer) === null &&
      await storage.get(deletingPrefix + pointer) === null &&
      await storage.get(resettingPrefix + pointer) === null
    ? entry
    : null;
}

/** Deleted session IDs cannot be reopened through an old request receipt. */
export async function deletedProjectSession(
  storage: StorageProvider,
  pointer: string,
) {
  return await storage.get(deletingPrefix + pointer) !== null ||
    await storage.get(deletedPrefix + pointer) !== null;
}

type DeleteProjectSession = (channel: string, preserveRevisions?: boolean) => Promise<void>;
const maxRetiredCodeContexts = 256;
const retiredCodeContextKey = (id: string) => "project:retired-code-context:" + id;

export async function isRetiredCodeContext(storage: StorageProvider, id: string) {
  return await storage.get(retiredCodeContextKey(id)) !== null;
}

function retiredCodeContexts(value: unknown): readonly string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxRetiredCodeContexts ||
    value.some((id) => typeof id !== "string" || !uuid.test(id))) {
    throw new ProjectTranscriptError("The previous Code contexts could not be loaded.");
  }
  return value;
}

async function purgeMarkedTranscript(
  storage: StorageProvider,
  messages: MessageStore,
  marker: string,
  prefix: string,
  onDeleted?: DeleteProjectSession,
) {
  const raw = await storage.get(marker);
  if (raw === null) return;
  const record = prefix === deletingPrefix && raw.startsWith("{") ? JSON.parse(raw) : { id: raw };
  const { id } = record;
  const retired = retiredCodeContexts(record.retiredContexts);
  const pointer = marker.slice(prefix.length);
  if (
    !pointer.startsWith("session-id:") || !uuid.test(pointer.slice(-36)) ||
    typeof id !== "string" || !uuid.test(id) || !messages.deleteSession
  ) {
    throw Error("Invalid transcript cleanup record.");
  }
  // Remove the pointer first. It can have committed immediately before a storage error.
  await storage.delete(pointer);
  await messages.deleteSession(id);
  for (const context of retired) {
    await messages.deleteSession(context);
    await storage.delete(retiredCodeContextKey(context));
  }
  const channel = pointer.slice("session-id:".length);
  // Deleted sessions and abandoned forks keep no managed instruction entries.
  await createInstructionEntryStore(storage).purge(channel);
  // They also keep no session agent or model selection.
  await purgeCodeSessionSelection(storage, channel);
  if (prefix === deletingPrefix) {
    await storage.delete(promptQueueKey(channel));
    await onDeleted?.(channel);
    await storage.set(deletedPrefix + pointer, "true");
  }
  await storage.delete(marker);
}

async function purgeResetTranscript(
  storage: StorageProvider,
  messages: MessageStore,
  marker: string,
  onReset?: DeleteProjectSession,
) {
  const raw = await storage.get(marker);
  if (raw === null) return;
  const { id: previous, retain } = raw.startsWith("{") ? JSON.parse(raw) : { id: raw };
  const pointer = marker.slice(resettingPrefix.length);
  const fresh = await storage.get(pointer);
  if (!pointer.startsWith("session-id:coding:") || !uuid.test(pointer.slice(-36)) ||
    typeof previous !== "string" || !uuid.test(previous) || !fresh || JSON.parse(fresh).id === previous ||
    !messages.deleteSession || !onReset) throw Error("Invalid Code transcript reset.");
  await onReset(pointer.slice("session-id:".length), retain === true);
  if (retain !== true) await messages.deleteSession(previous);
  await storage.delete(marker);
}

/** Reset the runtime context while keeping the saved Code conversation and its settings. */
export async function resetProjectTranscript(
  storage: StorageProvider,
  messages: MessageStore,
  pointer: string,
  classification: ClassificationLevel,
  mutations: readonly StorageCompareAndSet[],
  authorize: () => Promise<void>,
  onReset: DeleteProjectSession,
  /**
   * Only for a history holding rows above `classification`: the fresh context
   * starts with the visible rows readable here, under their exact message IDs.
   * Other rows stay only in the retained context; no row is relabelled.
   */
  carryVisible = false,
) {
  if (!storage.compareAndSetBatch || !messages.deleteSession) {
    throw new ProjectTranscriptError("Code conversation reset is unavailable.");
  }
  const marker = resettingPrefix + pointer;
  await navigator.locks.request(marker, async () => {
    const raw = await publishedProjectSession(storage, pointer);
    const saved = raw && JSON.parse(raw) as StoredProjectSession;
    if (!saved || saved.archived || typeof saved.id !== "string" || !uuid.test(saved.id)) {
      throw new ProjectTranscriptError("The Code conversation is unavailable.");
    }
    const rows = await messages.loadSession(saved.id);
    const visible = rowsWithinClassification(rows, classification);
    const retain = rows.length !== visible.length;
    const retired = retiredCodeContexts(saved.retiredContexts);
    if (retain && retired.length >= maxRetiredCodeContexts) {
      throw new ProjectTranscriptError("The Code conversation has too many retained contexts.");
    }
    if (carryVisible && !retain) {
      throw new ProjectTranscriptError("The Code conversation changed before it was cleared.");
    }
    const id = crypto.randomUUID();
    // Staged in the commit itself, so an uncommitted reset leaves no rows.
    const carried: StorageCompareAndSet[] = [];
    if (carryVisible) {
      await stageConversationRecords(
        visible.filter(visibleChatHistoryMessage)
          .sort((a, b) => a.sequence - b.sequence)
          // Keep each existing compaction boundary and omit historical tool calls.
          .map(({ session_id: _session, tool_calls: _calls, ...row }) => row),
        id,
        (key, value) => {
          carried.push({ key, expected: null, value });
          return Promise.resolve();
        },
      );
    }
    const next = JSON.stringify({
      ...saved,
      id,
      ...(retain && {
        title: metadata(pointer.slice(-36), { ...saved, title: undefined, updatedAt: undefined },
          visible.filter(visibleChatHistoryMessage)).title,
        updatedAt: undefined,
        retiredContexts: [...retired, saved.id],
      }),
    });
    const cleanup = JSON.stringify({ id: saved.id, retain });
    await authorize();
    const committed = await storage.compareAndSetBatch!([
      ...mutations,
      { key: pointer, expected: raw, value: next },
      { key: marker, expected: null, value: cleanup },
      ...(retain ? [{ key: retiredCodeContextKey(saved.id), expected: null, value: raw }] : []),
      ...carried,
    ]).catch(async error => {
      if (await storage.get(pointer) === next && await storage.get(marker) === cleanup) return true;
      throw error;
    });
    if (!committed) throw new ProjectTranscriptError("The Code conversation changed before it was cleared.");
    await retryStorageCleanup(() => purgeResetTranscript(storage, messages, marker, onReset));
  });
}

export async function recoverProjectTranscripts(
  storage: StorageProvider,
  messages: MessageStore,
  onDeleted?: DeleteProjectSession,
) {
  try {
    if (onDeleted) {
      for (const marker of await retryStorageCleanup(() => storage.list(resettingPrefix))) {
        await navigator.locks.request(marker, () =>
          retryStorageCleanup(() => purgeResetTranscript(storage, messages, marker, onDeleted))
        );
      }
    }
    for (const prefix of [stagingPrefix, deletingPrefix]) {
      const markers = await retryStorageCleanup(() => storage.list(prefix));
      await Promise.all(
        markers.map((marker) =>
          navigator.locks.request(
            marker,
            () =>
              retryStorageCleanup(() =>
                purgeMarkedTranscript(
                  storage,
                  messages,
                  marker,
                  prefix,
                  onDeleted,
                )
              ),
          )
        ),
      );
    }
  } catch (error) {
    log.error("Staged project transcript cleanup remains pending", { error });
  }
}

interface StoredProjectSession {
  readonly id: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly title?: string;
  readonly archived?: boolean;
  readonly retiredContexts?: readonly string[];
}

/** Save a generated title only while the published, unnamed session is unchanged. */
export async function nameProjectSession(
  storage: StorageProvider,
  pointer: string,
  runtimeId: string,
  authorize: () => Promise<boolean>,
  generate: (current: () => Promise<boolean>) => Promise<string | undefined>,
): Promise<void> {
  if (!storage.compareAndSet || !await authorize()) return;
  const binding = await publishedProjectSession(storage, pointer);
  if (!binding) return;
  const session = JSON.parse(binding) as StoredProjectSession;
  if (session.id !== runtimeId || session.title !== undefined || session.archived) return;
  const current = async () =>
    await publishedProjectSession(storage, pointer) === binding && await authorize();
  if (!await current()) return;
  const title = await generate(current);
  if (title && await current()) {
    await storage.compareAndSet(pointer, binding, JSON.stringify({ ...session, title }));
  }
}

function visibleTranscript(records: readonly ConversationRecord[]) {
  return records.filter(({ role }) => role === "assistant" || role === "user");
}

function rowsWithinClassification(
  records: readonly ConversationRecord[],
  classification: ClassificationLevel,
) {
  return records.filter(({ classification: level }) => canFlowTo(level, classification));
}

/** Use the same visible head and boundary roles as the Chat timeline. */
function projectHistory(
  records: readonly ConversationRecord[],
  checkpoints?: ReadonlyMap<string, string>,
) {
  return {
    version: 1,
    entries: records.filter((record) => visibleChatHistoryMessage(record) || checkpoints?.has(record.message_id)).map((record) => ({
      role: record.role === "compaction_summary" ? "assistant" as const : record.role,
      classification: record.classification,
      content: checkpoints?.get(record.message_id) ?? publicTranscriptText(record.role, record.content),
      messageId: record.message_id,
      ...(record.role === "compaction_summary" && { compaction: true }),
      ...(record.multimodal_content && {
        attachments: chatAttachments(record.multimodal_content).map((file) => ({
          ...file,
          name: redactCredentialText(file.name),
        })),
      }),
      ...(record.toolProgress && { toolProgress: true }),
      ...(record.reviewRedirected && { reviewRedirected: true }),
    })),
  };
}

/** Project one window of visible messages and the checkpoints that belong to it. */
function timelinePage(
  eligible: readonly ConversationRecord[],
  checkpoints: ReadonlyMap<string, string>,
  visible: readonly ConversationRecord[],
  end: number,
  archived: boolean,
) {
  const start = Math.max(0, end - 40);
  const first = start > 0 ? visible[start].sequence : -Infinity;
  const until = visible[end]?.sequence ?? Infinity;
  return {
    ...projectHistory([
      ...visible.slice(start, end),
      ...eligible.filter(row => row.sequence >= first && row.sequence < until && checkpoints.has(row.message_id)),
    ].sort((left, right) => left.sequence - right.sequence), checkpoints),
    headId: visible.at(-1)?.message_id,
    older: start > 0 && !archived ? visible[start].message_id : undefined,
  };
}

type SidebarPage = Pick<ReturnType<typeof timelinePage>, "entries" | "headId">;

/** Keep the latest turn recognizable even when a message or thumbnail exceeds the catalog budget. */
export function compactSidebarTimeline(page: SidebarPage, textLimit: number) {
  const last = page.entries.at(-1);
  const prompt = page.entries.findLast(entry => entry.role === "user");
  const turn = prompt && last && prompt !== last ? [prompt, last] : last ? [last] : [];
  return {
    headId: page.headId,
    preview: true as const,
    entries: turn.map(({ attachments, ...entry }) => ({
      ...entry,
      content: entry.content.slice(0, textLimit),
      ...(attachments?.length && { attachments: attachments.slice(0, 2).map(({ name, kind }) => ({ name: name.slice(0, 64), kind })) }),
    })),
  };
}

/** Sidebar rows share the opened transcript's first page, within a bounded wire size. */
function sidebarTimeline(records: readonly ConversationRecord[], classification: ClassificationLevel) {
  const eligible = rowsWithinClassification(records, classification);
  const visible = eligible.filter(visibleChatHistoryMessage);
  const page = timelinePage(eligible, visibleCompactionCheckpoints(records, classification), visible, visible.length, false);
  return transcriptFits(page, 8192) ? page : compactSidebarTimeline(page, 448);
}

function metadata(
  id: string,
  session: StoredProjectSession,
  records: readonly ConversationRecord[],
) {
  const excerpt = publicTranscriptText(
    "user",
    records.find((record) => record.role === "user" && visibleChatHistoryMessage(record))?.content ?? "",
  ).replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const title = session.title || Array.from(excerpt).slice(0, 96).join("") ||
    "Untitled session";
  const lastMessage = records.at(-1)?.timestamp;
  const updatedAt = lastMessage && lastMessage > (session.updatedAt ?? "")
    ? lastMessage
    : session.updatedAt;
  return {
    id,
    title,
    archived: session.archived === true,
    createdAt: session.createdAt ?? records[0]?.timestamp ?? null,
    updatedAt: updatedAt ?? session.createdAt ?? null,
  };
}

/** Read one catalog record against its current, published location. */
export async function readProjectSessionCatalogRecord(
  storage: StorageProvider,
  messages: MessageStore,
  channelPrefix: string,
  classification: ClassificationLevel,
  id: string,
  includeTimeline = false,
) {
  if (!uuid.test(id)) return;
  const pointer = "session-id:" + channelPrefix + id;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const raw = await publishedProjectSession(storage, pointer);
      if (!raw) return;
      const saved = JSON.parse(raw) as StoredProjectSession | null;
      if (!saved || typeof saved.id !== "string" || !uuid.test(saved.id) ||
        saved.title !== undefined && typeof saved.title !== "string" ||
        saved.createdAt !== undefined && typeof saved.createdAt !== "string" ||
        saved.updatedAt !== undefined && typeof saved.updatedAt !== "string" ||
        saved.archived !== undefined && typeof saved.archived !== "boolean") return;
      const records = await messages.loadSession(saved.id);
      if (!records.every((record) => record && typeof record.content === "string" &&
        typeof record.timestamp === "string")) return;
      if (await publishedProjectSession(storage, pointer) !== raw) continue;
      records.sort((a, b) => a.sequence - b.sequence);
      const eligible = rowsWithinClassification(records, classification);
      const mixed = eligible.length !== records.length;
      // Saved titles and activity timestamps have no separate classification
      // provenance. In a mixed session derive the catalog row from visible eligible messages.
      const catalogRows = mixed ? eligible.filter(visibleChatHistoryMessage) : eligible;
      if (mixed && !catalogRows.length) return;
      const details = metadata(
        id,
        mixed ? { ...saved, title: undefined, updatedAt: undefined } : saved,
        catalogRows,
      );
      if (details.updatedAt !== null && (typeof details.updatedAt !== "string" ||
        details.updatedAt.length > 64 || /[\p{Cc}\p{Cf}]/u.test(details.updatedAt))) return;
      return { details, records: catalogRows, binding: raw,
        ...(includeTimeline && !details.archived && { timeline: sidebarTimeline(records, classification) }) };
    }
  } catch {
    // One unreadable saved conversation must not hide other authorized entries.
  }
}

/** Load metadata alone for catalogs that do not search transcript contents. */
export async function readProjectSessionCatalogEntry(
  storage: StorageProvider,
  messages: MessageStore,
  channelPrefix: string,
  classification: ClassificationLevel,
  id: string,
) {
  return (await readProjectSessionCatalogRecord(storage, messages, channelPrefix, classification, id))?.details;
}

export async function handleProjectTranscript(
  request: Record<string, unknown>,
  channelPrefix: string,
  classification: ClassificationLevel,
  storage: StorageProvider,
  messages: MessageStore,
  authorize: () => void = () => {},
  onDeleted?: DeleteProjectSession,
  allowRestrictedHistory = false,
  ownerDelete?: {
    readonly forkThrough?: string;
    readonly forkFiles?: (session: string, runtime: string, prefix: readonly ConversationRecord[]) => Promise<void>;
    readonly discardForkFiles?: (session: string) => Promise<void>;
    readonly expectedPointer?: string;
    readonly checkout?: StorageCompareAndSet;
  },
) {
  const key = "session-id:" + channelPrefix;
  const action = request.action;
  async function loadSession(id: unknown) {
    if (typeof id !== "string" || !uuid.test(id)) {
      throw new ProjectTranscriptError("Supply a session ID.");
    }
    const raw = await publishedProjectSession(storage, key + id);
    if (!raw) return;
    return JSON.parse(raw) as StoredProjectSession;
  }
  if (action === "sessions") {
    // Pagination is opt-in so the sidebar and existing callers keep the full list.
    const page = wantsSessionPage(request)
      ? await parseSessionPageRequest(channelPrefix, request)
      : undefined;
    if (
      !page && request.query !== undefined &&
      (typeof request.query !== "string" || request.query.length > 512)
    ) throw new ProjectTranscriptError("Invalid session search.");
    const query = page
      ? page.filter.search?.toLowerCase() ?? ""
      : (request.query as string | undefined)?.trim().toLowerCase() ?? "";
    const keep = (archived: boolean) =>
      page
        ? page.filter.archived === undefined ||
          page.filter.archived === archived
        : !archived || request.includeArchived === true;
    const sessions: ReturnType<typeof metadata>[] = [];
    for (const pointer of await storage.list(key)) {
      const id = pointer.slice(key.length);
      const entry = await readProjectSessionCatalogRecord(storage, messages, channelPrefix, classification, id);
      if (!entry || !keep(entry.details.archived)) continue;
      const { details, records } = entry;
      if (
        !query || details.title.toLowerCase().includes(query) ||
        id.toLowerCase().includes(query) || visibleTranscript(records).some(
          ({ role, content }) =>
            publicTranscriptText(role, content).toLowerCase().includes(query),
        )
      ) sessions.push(details);
    }
    if (page) {
      const { rows, cursor } = await sessionPage(channelPrefix, sessions, page);
      return { sessions: rows.map(({ id }) => id), metadata: rows, cursor };
    }
    sessions.sort((a, b) =>
      (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "") ||
      a.id.localeCompare(b.id)
    );
    return { sessions: sessions.map(({ id }) => id), metadata: sessions };
  }
  const sessionId = request.session;
  // A confirmed owner deletion needs the exact published binding, without
  // loading or disclosing the current or retired transcript rows.
  if (action === "delete_session" && ownerDelete) {
    if (typeof sessionId !== "string" || !uuid.test(sessionId) || !messages.deleteSession) {
      throw new ProjectTranscriptError("Choose a Code session to delete.");
    }
    const pointer = key + sessionId;
    const marker = deletingPrefix + pointer;
    await navigator.locks.request(marker, async () => {
      const existing = await storage.get(marker);
      if (existing === null) {
        if (await storage.get(deletedPrefix + pointer) === "true") return;
        const raw = await publishedProjectSession(storage, pointer);
        const saved = raw && JSON.parse(raw) as StoredProjectSession;
        if (ownerDelete.expectedPointer !== undefined && ownerDelete.expectedPointer !== raw) {
          throw new ProjectTranscriptError("The Code session changed. Review its deletion again.");
        }
        if (!raw || !saved || !uuid.test(saved.id) || !storage.compareAndSetBatch) {
          throw new ProjectTranscriptError("The session could not be deleted.");
        }
        const cleanup = JSON.stringify({ id: saved.id, retiredContexts: retiredCodeContexts(saved.retiredContexts) });
        const queue = promptQueueKey(channelPrefix + sessionId);
        const queued = await storage.get(queue);
        authorize();
        const deleted = await storage.compareAndSetBatch([
          { key: pointer, expected: raw, value: raw },
          { key: marker, expected: null, value: cleanup },
          { key: queue, expected: queued, value: null },
          ...(ownerDelete.checkout ? [ownerDelete.checkout] : []),
        ]).catch(async error => {
          if (await storage.get(marker) === cleanup &&
            (!ownerDelete.checkout || await storage.get(ownerDelete.checkout.key) === ownerDelete.checkout.value)) return true;
          throw error;
        });
        if (!deleted) throw new ProjectTranscriptError("The session changed. Review its deletion again.");
      }
      await retryStorageCleanup(() => purgeMarkedTranscript(storage, messages, marker, deletingPrefix, onDeleted));
    });
    return { session: sessionId, deleted: true };
  }
  const saved = action === "import" ? undefined : await loadSession(sessionId);
  if (action !== "import" && !saved) {
    throw new ProjectTranscriptError("The session was not found.");
  }
  const records = saved
    ? (await messages.loadSession(saved.id)).sort((a, b) =>
      a.sequence - b.sequence
    )
    : [];
  const eligible = rowsWithinClassification(records, classification);
  const mixed = eligible.length !== records.length;
  if (mixed && (action !== "history" || !allowRestrictedHistory)) {
    throw new ProjectTranscriptError(
      "The conversation cannot flow to this classification.",
    );
  }
  if (action === "resume") {
    const { messageId, headId } = request;
    if (!saved || saved.archived || typeof sessionId !== "string") {
      throw new ChatHistoryEditError(
        "Open a current Code conversation before resuming it.",
      );
    }
    if (
      typeof messageId !== "string" || !uuid.test(messageId) ||
      typeof headId !== "string" || !uuid.test(headId)
    ) {
      throw new ChatHistoryEditError("Choose a saved message.");
    }
    const edited = await truncateChatHistory(
      messages,
      saved.id,
      { action: "resume", messageId, headId },
      () => {
        authorize();
        return true;
      },
      // Code history shows the full retained transcript, including checkpointed turns.
      () => Promise.resolve(records),
    );
    return projectHistory(edited.rows);
  }

  if (action === "delete_session") {
    if (!saved || typeof sessionId !== "string" || !messages.deleteSession) {
      throw new ProjectTranscriptError("The session could not be deleted.");
    }
    const marker = deletingPrefix + key + sessionId;
    await navigator.locks.request(marker, async () => {
      const retired = retiredCodeContexts(saved.retiredContexts);
      for (const context of retired) {
        if (!(await messages.loadSession(context)).every(({ classification: level }) => canFlowTo(level, classification))) {
          throw new ProjectTranscriptError("A previous conversation cannot flow to this classification.");
        }
      }
      authorize();
      await storage.set(marker, JSON.stringify({ id: saved.id, retiredContexts: retired }));
      await retryStorageCleanup(() =>
        purgeMarkedTranscript(
          storage,
          messages,
          marker,
          deletingPrefix,
          onDeleted,
        )
      );
    });
    return { session: sessionId, deleted: true };
  }

  if (
    action === "rename_session" || action === "archive_session" ||
    action === "unarchive_session"
  ) {
    if (!saved || typeof sessionId !== "string") {
      throw new ProjectTranscriptError("The session was not found.");
    }
    let changes: Pick<StoredProjectSession, "title" | "archived">;
    if (action === "rename_session") {
      const title = request.title;
      if (
        typeof title !== "string" || !title.trim() || title.length > 160 ||
        /[\p{Cc}\p{Cf}]/u.test(title)
      ) {
        throw new ProjectTranscriptError(
          "Choose a title of up to 160 characters.",
        );
      }
      changes = { title: redactCredentialText(title.trim()) };
    } else {
      changes = { archived: action === "archive_session" };
    }
    const updated = {
      ...saved,
      ...changes,
      updatedAt: new Date().toISOString(),
    };
    authorize();
    await storage.set(key + sessionId, JSON.stringify(updated));
    return {
      session: sessionId,
      metadata: metadata(sessionId, updated, records),
    };
  }

  if (action === "history") {
    const checkpoints = visibleCompactionCheckpoints(records, classification);
    if (request.view === undefined) {
      return { ...projectHistory(eligible, checkpoints), ...(mixed && { restrictedHistory: true }) };
    }
    const view = request.view;
    if (view !== "timeline" && view !== "timelinePage" && view !== "timelineSearch") {
      throw new ProjectTranscriptError("Choose a transcript view.");
    }
    if (view !== "timeline" && saved?.archived) {
      throw new ProjectTranscriptError("The Code session is archived.");
    }
    const visible = eligible.filter(visibleChatHistoryMessage);
    const headId = visible.at(-1)?.message_id;
    if (view !== "timeline" && request.expectedHead !== undefined &&
      request.expectedHead !== (headId ?? null)) {
      const updated = await loadSession(sessionId);
      authorize();
      if (updated?.id !== saved?.id || updated?.archived) {
        throw new ProjectTranscriptError("The Code session changed.");
      }
      return {
        changed: true,
        ...timelinePage(eligible, checkpoints, visible, visible.length, false),
        ...(mixed && { restrictedHistory: true }),
      };
    }
    let end = visible.length;
    if (view === "timelinePage") {
      if (typeof request.before !== "string" || !uuid.test(request.before)) {
        throw new ProjectTranscriptError("Choose a transcript page.");
      }
      const boundary = visible.findIndex(({ message_id }) => message_id === request.before);
      if (boundary < 0) throw new ProjectTranscriptError("The transcript changed. Reopen the session.");
      end = boundary;
    }
    if (view === "timelineSearch") {
      if (typeof request.query !== "string" || request.query.length > 256) {
        throw new ProjectTranscriptError("Choose a shorter search.");
      }
      const query = request.query.trim().toLowerCase();
      const matches: { id: string; text: string }[] = [];
      for (let index = visible.length - 1; index >= 0 && matches.length < 20; index--) {
        const row = visible[index];
        if (row.role !== "user") continue;
        const body = publicTranscriptText(row.role, row.content).replace(/\s+/g, " ").trim();
        const names = row.multimodal_content
          ? chatAttachments(row.multimodal_content).map((file) => redactCredentialText(file.name))
          : [];
        const text = [body, ...names].filter(Boolean).join(" ");
        const offset = text.toLowerCase().indexOf(query);
        if (offset < 0) continue;
        const start = Math.max(0, offset - 45);
        const excerpt = text.slice(start, start + 180);
        matches.push({ id: row.message_id, text: (start ? "…" : "") + excerpt + (start + excerpt.length < text.length ? "…" : "") });
      }
      const updated = await loadSession(sessionId);
      authorize();
      if (updated?.id !== saved?.id || updated?.archived) {
        throw new ProjectTranscriptError("The Code session changed.");
      }
      return { matches, headId };
    }
    const updated = await loadSession(sessionId);
    authorize();
    if (updated?.id !== saved?.id || updated?.archived !== saved?.archived) {
      throw new ProjectTranscriptError("The Code session changed.");
    }
    return {
      ...timelinePage(eligible, checkpoints, visible, end, saved?.archived === true),
      ...(mixed && { restrictedHistory: true }),
    };
  }
  if (action === "message") {
    const record = records.find(({ message_id }) =>
      message_id === request.messageId
    );
    if (!record) {
      throw new ProjectTranscriptError("The transcript message was not found.");
    }
    return { message: portableRecord(record) };
  }
  if (action === "log") {
    const after = request.after ?? -1;
    const limit = request.limit ?? 50;
    if (
      typeof after !== "number" || !Number.isSafeInteger(after) || after < -1 ||
      typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 ||
      limit > 100
    ) {
      throw new ProjectTranscriptError("Invalid transcript log page.");
    }
    const remaining = records.filter(({ sequence }) => sequence > after);
    const entries = remaining.slice(0, limit).map((record) => {
      // Large attachment bodies are available from the individually scoped message.
      return portableRecord({
        ...record,
        multimodal_content: undefined,
        generatedImage: undefined,
      });
    });
    const nextAfter = remaining.length > limit
      ? entries.at(-1)?.sequence
      : undefined;
    return { entries, ...(nextAfter !== undefined && { nextAfter }) };
  }
  if (action === "export") {
    if (request.full === true) {
      if (records.length > maxFullTranscriptEntries) {
        throw new ProjectTranscriptError(
          "The full transcript exceeds the transfer limit.",
        );
      }
      const transcript = {
        version: 2,
        title: transcriptText(saved?.title),
        createdAt: saved?.createdAt ?? records[0]?.timestamp ??
          new Date(0).toISOString(),
        entries: records.map(portableRecord),
      };
      if (!transcriptFits(transcript, FULL_TRANSCRIPT_LIMIT)) {
        throw new ProjectTranscriptError(
          "The full transcript exceeds the transfer limit.",
        );
      }
      return transcript;
    }
    return {
      version: 1,
      entries: visibleTranscript(records)
        .map(({ role, classification, content }) => ({
          role,
          classification,
          content: publicTranscriptText(role, content),
        })),
    };
  }

  if (action !== "fork" && action !== "import") {
    throw new ProjectTranscriptError("Unknown transcript operation.");
  }
  let prefix: ConversationRecord[] | undefined;
  if (action === "fork") {
    const boundary = request.beforeMessage === undefined
      ? undefined
      : records.find((record) =>
        record.message_id === request.beforeMessage &&
        visibleChatHistoryMessage(record) && !record.toolProgress
      );
    if (request.beforeMessage !== undefined && !boundary) {
      throw new ProjectTranscriptError(
        "The selected transcript message was not found.",
      );
    }
    const through = ownerDelete?.forkThrough && records.find(row => row.message_id === ownerDelete.forkThrough);
    if (ownerDelete?.forkThrough && !through) throw new ProjectTranscriptError("The file cursor changed.");
    const retained = through
      ? records.filter(row => row.sequence <= through.sequence)
      : boundary
      ? records.filter(({ sequence }) => sequence < boundary.sequence)
      : records;
    const checkpoint = retained.findLast(({ role, compaction, compacted }) =>
      role === "compaction_summary" && compaction && !compacted
    )?.compaction;
    prefix = retained.map(({
      queuedPromptId: _queue,
      workerResultId: _worker,
      responseFeedback: _feedback,
      lineage_id: _lineage,
      ...row
    }) => ({
      ...row,
      compacted: row.compacted && checkpoint !== undefined &&
        row.sequence <= checkpoint.throughSequence,
    }));
  }
  const session = crypto.randomUUID();
  const id = crypto.randomUUID();
  const transcript = request.transcript as Record<string, unknown> | undefined;
  const metadataInput: { title?: string; createdAt?: string } = {};
  const imported: ConversationAppendInput[] = [];
  let transferred: ReturnType<typeof parsePortableRecords> | undefined;
  if (action === "import") {
    const raw = transcript?.entries;
    const version = transcript?.version;
    if (
      (version !== 1 && version !== 2) || !Array.isArray(raw) ||
      raw.length >
        (version === 1 ? maxTranscriptEntries : maxFullTranscriptEntries) ||
      !transcriptFits(
        transcript,
        version === 1 ? LEGACY_TRANSCRIPT_LIMIT : FULL_TRANSCRIPT_LIMIT,
      )
    ) {
      throw new ProjectTranscriptError("Invalid or oversized transcript.");
    }
    if (
      version === 2 ||
      raw.some((row) => row && typeof row.message_id === "string")
    ) {
      try {
        transferred = parsePortableRecords(raw, classification);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        throw new ProjectTranscriptError(error.message);
      }
      if (version === 2) {
        const title = transcriptText(transcript?.title);
        if (title && title.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(title)) {
          metadataInput.title = title;
        }
        const createdAt = transcript?.createdAt;
        if (
          typeof createdAt === "string" &&
          Number.isFinite(Date.parse(createdAt))
        ) {
          metadataInput.createdAt = new Date(createdAt).toISOString();
        }
      }
    } else {
      for (const entry of raw) {
        if (
          !entry || (entry.role !== "assistant" && entry.role !== "user") ||
          typeof entry.content !== "string" ||
          !["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].includes(
            entry.classification,
          ) ||
          !canFlowTo(entry.classification, classification)
        ) {
          throw new ProjectTranscriptError("Invalid transcript entry.");
        }
        imported.push({
          session_id: id,
          role: entry.role,
          classification: entry.classification,
          content: publicTranscriptText(entry.role, entry.content),
        });
      }
    }
  }
  if (!messages.deleteSession) {
    throw new ProjectTranscriptError(
      "Transcript import is unavailable for this store.",
    );
  }
  const pointer = key + session;
  const marker = stagingPrefix + pointer;
  return await navigator.locks.request(marker, async () => {
    try {
      authorize();
      await storage.set(marker, id);
      const stage = (key: string, value: string) => storage.set(key, value);
      if (prefix) await stageConversationPrefix(prefix, id, stage);
      else if (transferred) {
        await stageConversationRecords(transferred, id, stage);
      } else for (const entry of imported) await messages.append(entry);
      if (action === "fork" && typeof sessionId === "string") {
        // A fork adopts the parent's newest instruction entries as its baseline.
        await createInstructionEntryStore(storage).copy(
          channelPrefix + sessionId,
          pointer.slice("session-id:".length),
          classification,
        );
        // It also adopts the parent's agent and model selection.
        await copyCodeSessionSelection(
          storage,
          channelPrefix + sessionId,
          pointer.slice("session-id:".length),
        );
      }
      if (prefix) await ownerDelete?.forkFiles?.(session, id, prefix);
      authorize();
      await storage.set(
        pointer,
        JSON.stringify({
          id,
          createdAt: new Date().toISOString(),
          ...metadataInput,
        }),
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
      await ownerDelete?.discardForkFiles?.(session);
      await retryStorageCleanup(() =>
        purgeMarkedTranscript(storage, messages, marker, stagingPrefix)
      );
      throw error;
    }
    return {
      session,
      imported: prefix?.length ?? transferred?.length ?? imported.length,
    };
  });
}
