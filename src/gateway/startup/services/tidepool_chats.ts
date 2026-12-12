import type { ChatQueuedSelection } from "../../../core/types/chat_event.ts";
/** @module gateway/startup/services/tidepool_chats */

import { retryStorageCleanup } from "../../storage_cleanup.ts";
import { editQueuedChatInput, ownerPromptClaimed, ownerQueueLock, parseQueuedChatInput, queuedChatDelivery, queuedChatHeadMatches, type QueuedChatInput } from "../../chat_queued_input.ts";
import { applyPromptQueue, conversationPromptQueue, promptQueueKey, queuedPromptChanged } from "../../../core/conversation/prompt_queue.ts";
import {deployedInputLevel,approveChatIntake,approveDraftInput,clearIntakeChoices,parseDraftFileSources} from "../../../core/security/chat_intake.ts";
import type { ChatSession } from "../../chat_types.ts";
import { createSentinelSocketMode } from "../../sentinel_socket_mode.ts";
import { isChatProgressEvent } from "../../../core/types/chat_event.ts";
import { chatCommandName } from "../../../core/chat_command.ts";
import {
  chatAttachments,
  chatMessageText,
  extractText,
  type MessageContent,
  parseChatContent,
} from "../../../core/image/content.ts";
import type { ChatSessionConfig } from "../../chat_types.ts";
import { checkpointOwnerCompaction } from "../../chat_compaction.ts";
import {
  type ChannelId,
  OWNER_MEMORY_AGENT_ID,
  restoreSession,
  type SessionState,
  updateTaint,
  type UserId,
} from "../../../core/types/session.ts";
import { ProviderHttpError } from "../../../agent/providers/retry.ts";
import { withReviewedAgentModel } from "../../../agent/providers/reviewed_agent_model.ts";
import { openAgentProfiles } from "../../../core/agent_profiles.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import {chatResults} from "../../../core/conversation/chat_results.ts";
import { join } from "@std/path";
import { loadCanvasWorkspace } from "../../../tools/tidepool/canvas_workspace.ts";
import { branchCanvas } from "./branch_canvas.ts";
import { branchFiles, writeBranchFiles } from "./branch_files.ts";
import { ResponseFeedbackUnavailable } from "../../../core/types/llm.ts";
import { acceptWorkerReport, createChatWorkers, workerReport, type ChatWorker } from "./chat_workers.ts";
import { namedChatCanvas } from "./tidepool_chat_canvas.ts";
import { branchConversation, branchTitle } from "../../../core/conversation/branch.ts";
import type { MessageStore } from "../../../core/conversation/mod.ts";
import { createMessageStore } from "../../../core/conversation/mod.ts";
import { createMemoryStorage } from "../../../core/storage/memory.ts";
import {
  createMemoryJail,
  type MemoryJail,
} from "../../../exec/memory_jail.ts";
import {
  namedConversations,
  type NamedRecord,
} from "../../../core/named_records.ts";
import type { ModelProfileAllowlistSource } from "../../../core/model_profile_selection.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
} from "../../../core/owner_socket.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../../../core/types/classification.ts";
import { generateConversationTitle } from "../../conversation_title.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import type { OrchestratorFactory } from "../../../scheduler/service_types.ts";
import type { A2UIHost } from "../../../tools/tidepool/host/mod.ts";
import { trySendSocketPayload } from "../../../tools/tidepool/host/host_broadcast.ts";
import { chatHistoryEntries, loadChatFeedbackRef, loadChatPreviewSource, truncateChatHistory } from "../../chat_history.ts";
import {
  saveActiveChatModel,
  canSelectChatModel,
  chatDisplayModelName,
  chatModelRef,
  findChatModel,
  withOwnerChatModel,
} from "../../chat_models.ts";
import {
  acquireNamedConversationTurn,
  namedConversationJailKey as jailKey,
  namedConversationSessionId,
  namedConversationWorkspaceIds,
  persistNamedTurnFloor,
  readNamedConversationContext,
  resetNamedConversation,
  startNamedConversationTurn,
  stopNamedConversationTurns,
} from "../../named_conversation_turns.ts";
import { isValidSessionId } from "../tools/tool_infra_session.ts";

import { createLogger } from "../../../core/logger/mod.ts";

const chatLog = createLogger("tidepool-chats");
const untitled = "New chat";
const reservedProfiles = new Set([
  "sentinel-goals",
  "sentinel-reporter",
  "sentinel-recheck",
]);

interface ChatTurn {
  readonly controller: AbortController;
  readonly queueId?: string;
  readonly requestId?: string;
  preview: string;
  forceCancel: () => void;
  guardFloor: (floorKey: string, level: ClassificationLevel) => void;
}

/** Additional owner chats use independent workspaces and orchestrators. */
export function registerTidepoolChats(options: {
  host: A2UIHost;
  canvasStls?: import("../../../tools/tidepool/host/host_types.ts").A2UIHostOptions["canvasStls"];
  baseDir: string;
  factory: OrchestratorFactory;
  messages: MessageStore;
  storage: StorageProvider;
  registry: LlmProviderRegistry;
  hookRunner: ChatSessionConfig["hookRunner"];
  ownerChat?: Pick<ChatSession, "loadChatPreviewSource" | "loadChatFeedbackRef" | "approveInputDraft" | "ownerContextId" | "ownerContextTaint" | "editHistory" | "workerSettings" | "bindWorkerControl" | "acceptWorkerResult">;
  sentinelChat?: Pick<
    ChatSession,
    | "sentinelSnapshotPath"
    | "createSentinelAgent"
    | "resolveSentinelChatCase"
    | "readSentinelOutputLanguage"
    | "sentinelWebContainmentConfigured"
  >;
  allowlists?: ModelProfileAllowlistSource;
  configPath?: string;
  onModelChanged?: () => void;
  mainModel: () => string;
}) {
  const { host, baseDir, factory, messages, registry, canvasStls } = options;
  const records = namedConversations(baseDir);
  const queueLock = (id: string) => "tidepool:pending-input:" + baseDir + ":" + id;
  const profiles = openAgentProfiles(baseDir);
  const clients = new Map<WebSocket, Set<string>>();
  let visibilityRevision = 0;
  const active = new Map<string, ChatTurn>();
  const titles = new Map<string, AbortController>();
  const bumpersKey = (id: string) => "tidepool:bumpers:" + id;
  const bumpersEnabled = async (id: string) =>
    (await options.storage.get(bumpersKey(id))) !== "false";

  // ── Memory jail (per chat, user-toggled, RAM-only) ─────────────────
  //
  // A jailed chat keeps everything it creates in RAM: session logs go to a
  // memory-backed store, tool file writes go to the memory jail, and
  // run_command writes are contained by a mount namespace (see exec/
  // command.ts). The only route to disk is a user-initiated Save As, which
  // exports one entry to the client for a local file save.
  // The model has no tool or flag that writes through to disk or lifts the
  // jail. Entries live for the gateway process only and are gone after a
  // restart — that is the point.
  const jailed = async (id: string) =>
    (await options.storage.get(jailKey(id))) === "true";
  const jails = new Map<string, MemoryJail>();
  const jailScopes = new Map<
    string,
    { storage: StorageProvider; messages: MessageStore }
  >();
  function jailFor(id: string): MemoryJail {
    let jail = jails.get(id);
    if (!jail) {
      jail = createMemoryJail();
      jails.set(id, jail);
    }
    return jail;
  }
  function jailScopeFor(
    id: string,
  ): { storage: StorageProvider; messages: MessageStore } {
    let scope = jailScopes.get(id);
    if (!scope) {
      const storage = createMemoryStorage();
      scope = { storage, messages: createMessageStore(storage) };
      jailScopes.set(id, scope);
    }
    return scope;
  }
  function dropJail(id: string) {
    jails.delete(id);
    jailScopes.delete(id);
  }

  function jailBinding(id: string) {
    const scope = jailScopeFor(id);
    return { jailed: true as const, jail: jailFor(id), jailMessages: scope.messages, jailedStorage: scope.storage };
  }

  /**
   * Transcript store for a chat: the RAM store for jailed chats, the disk
   * store otherwise. Every read or write of a chat's conversation records
   * goes through here so a jailed chat never touches disk.
   */
  const transcriptFor = async (id: string): Promise<MessageStore> =>
    await jailed(id) ? jailScopeFor(id).messages : messages;

  function send(socket: WebSocket, message: object) {
    trySendSocketPayload(
      socket,
      JSON.stringify({ topic: "chats", ...message }),
    );
  }

  function publish(chatId: string, event: object) {
    for (const [socket, subscriptions] of clients) {
      if (subscriptions.has(chatId)) send(socket, { chatId, ...event });
    }
  }

  // Excerpts may contain classified conversation content. Only the authenticated
  // Tidepool history receives them, separate from INTERNAL operator list metadata.
  async function displayRecord(record: NamedRecord, isJailed: boolean) {
    const key = "tidepool:branch:" + record.id;
    const privateBranch = await jailScopes.get(record.id)?.storage.get(key);
    const raw = privateBranch ?? await options.storage.get(key);
    const name = isJailed ? "Jailed chat" : record.name;
    if (!raw) return { ...record, name };
    let branch: { parentChatId: string; title: string };
    try {
      branch = JSON.parse(raw);
      if (!branch || typeof branch.title !== "string" ||
          (branch.parentChatId !== "owner" && !isValidSessionId(branch.parentChatId))) throw Error();
    } catch {
      chatLog.warn("Ignoring invalid chat branch metadata", { id: record.id });
      return { ...record, name };
    }
    return { ...record, parentChatId: branch.parentChatId,
      name: !isJailed && !privateBranch && name === "Branched chat" ? branch.title : name };
  }

  async function visibleRecord(saved: NamedRecord, subscriptions: Set<string>) {
    const isJailed = await jailed(saved.id);
    if (isJailed && !subscriptions.has(saved.id)) return;
    const record = await displayRecord(saved, isJailed);
    if ("parentChatId" in record && !subscriptions.has(record.parentChatId) && await jailed(record.parentChatId)) {
      const { parentChatId: _privateParent, ...visible } = record;
      return visible;
    }
    return record;
  }

  // A jail toggle can complete while asynchronous metadata reads are pending.
  // Never deliver a result that straddled a visibility change.
  async function withCurrentVisibility<T>(read: () => Promise<T>, deliver: (value: T) => void) {
    for (;;) {
      const revision = visibilityRevision;
      const value = await read();
      if (revision === visibilityRevision) {
        deliver(value);
        return;
      }
    }
  }

  async function publishRecord(saved: NamedRecord) {
    await Promise.all(Array.from(clients, async ([socket, subscriptions]) => {
      await withCurrentVisibility(() => visibleRecord(saved, subscriptions), record => {
        if (record) send(socket, { type: "record", record });
      });
    }));
  }

  // A jailed chat's Canvas workspace lives in its RAM storage too, so
  // generated meshes and canvas renders never reach disk; only a user Save
  // As can flush them. Mirrors transcriptFor.
  const canvasFor = async (id: string, contextId: string) =>
    namedChatCanvas(
      await jailed(id) ? jailScopeFor(id).storage : options.storage,
      contextId,
      (event) => publish(id, { type: "canvas", event }),
      (renderId) =>
        host.waitForCanvasDisplay?.(renderId, id) ?? Promise.resolve(false),
    );

  function registryFor(record: NamedRecord) {
    const binding = record.agentProfile;
    const readProfile = binding
      ? () => {
        if (reservedProfiles.has(binding.id)) return null;
        const profile = profiles.read(binding.id);
        return profile?.version === binding.version &&
            profile.definition?.modelProfile
          ? profile
          : null;
      }
      : undefined;
    const offered = readProfile
      ? withReviewedAgentModel(registry, readProfile, options.allowlists)
      : withOwnerChatModel(registry, () => {
        if (options.configPath) return undefined;
        const reference = records.readModel("named:" + record.id) ??
          options.mainModel();
        return reference === "default"
          ? undefined
          : findChatModel(registry.listModels?.() ?? [], reference) ?? null;
      }, options.allowlists);
    return { offered, readProfile };
  }

  function modelStatus(record: NamedRecord, taint: ClassificationLevel) {
    try {
      const { offered } = registryFor(record);
      const route = offered.snapshotForTurn?.() ?? offered;
      const target = route.getForClassification(taint);
      return {
        provider: target?.name ?? "",
        model: chatDisplayModelName(target) ?? "",
        taint,
      };
    } catch {
      return { provider: "", model: "", taint };
    }
  }

  async function history(record: NamedRecord, afterJailedSequence?: number) {
    const context = await readNamedConversationContext(options.storage, record.id);
    // A jailed chat's transcript lives only in its RAM store; nothing on
    // disk is read or written for it.
    const isJailed = await jailed(record.id);
    const store = isJailed
      ? jailScopeFor(record.id).messages
      : messages;
    const saved = (await store.loadActive(context.sessionId)).sort((a, b) => a.sequence - b.sequence);
    const taint = saved.reduce(
      (level, entry) => maxClassification(level, entry.classification),
      context.taint,
    );
    const rows = isJailed && afterJailedSequence !== undefined
      ? saved.filter(row => row.sequence > afterJailedSequence)
      : saved;
    return { ...context, isJailed, entries: chatHistoryEntries(rows, isJailed), lastRecord: saved.at(-1), taint };
  }

  async function nameAfterReply(
    record: NamedRecord,
    prompt: string,
    session: SessionState,
    providers: LlmProviderRegistry,
    turnSignal: AbortSignal,
    isAuthorized: () => boolean,
  ) {
    const { id, version } = record;
    if (titles.has(id) || !canFlowTo(session.taint, "INTERNAL")) return;
    // Auto-titling persists a content-derived name to disk; jailed chats are
    // named by their owner only.
    const controller = new AbortController();
    const signal = AbortSignal.any([turnSignal, controller.signal, AbortSignal.timeout(20_000)]);
    const current = () => !signal.aborted && isAuthorized() && records.read(id)?.version === version;
    titles.set(id, controller);
    try {
      if (await jailed(id) || !current()) return;
      const title = await generateConversationTitle({
        prompt, session, providers, hookRunner: options.hookRunner, signal, current, untitled,
      });
      if (!title || await jailed(id) || !current()) return;
      const updated = records.apply(crypto.randomUUID(), [{ id, expectedVersion: version, name: title }])?.[0];
      if (updated) await publishRecord(updated);
    } catch {
      if (!signal.aborted) chatLog.warn("Could not generate the conversation title");
    } finally {
      if (titles.get(id) === controller) titles.delete(id);
    }
  }

  function workerRecord(job: ChatWorker) {
    const record = records.read(job.chatId);
    return record && !record.deleted && !record.archived &&
      record.agentProfile?.id === job.profile?.id && record.agentProfile?.version === job.profile?.version ? record : undefined;
  }

  function workerRoute(job: ChatWorker) {
    if (job.chatId === "owner") {
      const scope = options.ownerChat?.workerSettings?.(job.contextId);
      const profile = scope?.readProfile();
      return scope && profile !== null && profile?.id === job.profile?.id &&
        profile?.version === job.profile?.version ? scope : undefined;
    }
    const record = workerRecord(job);
    return record && registryFor(record);
  }

  const workers = createChatWorkers(options.storage, async (job, signal, boundary, recordChange) => {
    const route = workerRoute(job);
    if (!route || !!job.jailed !== await jailed(job.chatId)) throw Error("Chat unavailable.");
    const current = () => !signal.aborted && !!workerRoute(job);
    const { offered, readProfile } = route;
    const canvas = await canvasFor(job.chatId, job.contextId);
    const runtime = await factory.create("chat-worker-" + job.id, {
      delegatedKind: "subagent",
      ceiling: job.classification,
      recoverySessionId: job.id as SessionState["id"],
      recoverySessionTaint: job.classification,
      ...(job.chatId === "owner" && { subagentToolNames: options.ownerChat?.workerSettings?.(job.contextId)?.toolNames }),
      chatWorker: {
        ...(job.jailed && jailBinding(job.chatId)),
        recordChange,
        main: job.chatId === "owner",
        contextId: job.contextId, providerRegistry: offered, readProfile, isCurrent: current,
        async executeCanvas(name, args) {
          if (!current()) return "Worker stopped.";
          if (job.chatId === "owner") {
            if (name === "read_canvas_output") {
              const active = loadCanvasWorkspace(host.ownerCanvasSnapshot?.(job.contextId) ?? null).active;
              return chatResults(active.filter(row => canFlowTo(row.taint ?? "PUBLIC", job.classification)).map(row => row.message), [])?.read?.(args) ?? "Unknown output in this chat.";
            }
            return await host.manageCanvasOutput?.(args, { sessionId: job.contextId, taint: job.classification }) ?? "Canvas unavailable.";
          }
          if (name === "read_canvas_output") return chatResults(await canvas.read(job.classification), [])?.read?.(args) ?? "Unknown output in this chat.";
          return canvas.execute(name, args, current, job.classification);
        },
      },
      systemPromptSections: ["Work on the parent chat's assignment in its workspace. When editing an existing Canvas output, list it with tidepool_output, read its source with read_canvas_output, and update the same ID. Return the outcome to the parent."],
    });
    const result = await runtime.orchestrator.executeAgentTurn({
      session: runtime.session, message: job.task, signal, targetClassification: job.classification,
      workerBoundary: phase => current() ? boundary(phase) : { stop: true },
    });
    if (!result.ok || !canFlowTo(runtime.getSessionTaint(), job.classification)) throw Error("Worker failed.");
    return result.value.response;
  }, async job => {
    if (job.chatId === "owner") {
      await options.ownerChat?.acceptWorkerResult?.(job, event => host.broadcastChatEvent(event));
    } else {
      const record = workerRecord(job);
      if (record) await run(record, { worker: job });
    }
  }, id => jailScopeFor(id).storage);
  options.ownerChat?.bindWorkerControl?.(workers.control, workers.stopContext);

  const cleanupPrefix = "tidepool:deleted-workspace:";
  function cleanupWorkspace(id: string) {
    const key = cleanupPrefix + id;
    return navigator.locks.request(key, () => retryStorageCleanup(async () => {
      if (!isValidSessionId(id) || !records.read(id)?.deleted || !await options.storage.get(key)) return;
      await stopNamedConversationTurns(baseDir, id);
      const workspaceIds = await namedConversationWorkspaceIds(options.storage, id);
      await Promise.all(Array.from(workspaceIds, contextId => workers.deleteContext(contextId, async sessionId => {
        if (!messages.deleteSession) throw Error("Worker transcript cleanup is unavailable.");
        await messages.deleteSession(sessionId);
      })));
      for (const contextId of workspaceIds) {
        if (!messages.deleteSession) throw Error("Chat transcript cleanup is unavailable.");
        await messages.deleteSession(namedConversationSessionId(contextId));
        await navigator.locks.request(queueLock(id), () => options.storage.delete(promptQueueKey(namedConversationSessionId(contextId))));
        const path = join(baseDir, "workspaces", "owner-chat-" + contextId);
        try {
          await Deno.remove(path, { recursive: true });
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
      // A deleted chat leaves no RAM content behind either.
      dropJail(id);
      await options.storage.delete(jailKey(id));
      await options.storage.delete("tidepool:branch:" + id);
      for (const voteKey of await options.storage.list("tidepool:feedback:" + id + ":")) {
        await navigator.locks.request(voteKey, () => options.storage.delete(voteKey));
      }
      await options.storage.delete(key);
    }));
  }
  void retryStorageCleanup(() => options.storage.list(cleanupPrefix)).then((keys) =>
    Promise.all(keys.map((key) => cleanupWorkspace(key.slice(cleanupPrefix.length))))
  ).catch((error) => chatLog.error("Could not resume chat workspace cleanup", { error }));

  async function run(
    record: NamedRecord,
    input: { content: MessageContent; requestId?: string; queueId?: string } | { savedUserMessageId: string } | { worker: ChatWorker },
    selectedOutput?: string,
  ) {
    const id = record.id;
    const completion = "worker" in input ? input.worker : undefined;
    const reservation = completion ? await acquireNamedConversationTurn(baseDir, id) : startNamedConversationTurn(baseDir, id);
    if (!reservation) throw new Error("This chat already has a running turn.");
    if (completion) {
      try {
        if (!!completion.jailed !== await jailed(id) ||
            completion.contextId !== (await readNamedConversationContext(options.storage, id)).contextId) {
          reservation.finish();
          return;
        }
      } catch (error) {
        reservation.finish();
        throw error;
      }
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, reservation.signal]);
    let persistTaint: (() => Promise<void>) | undefined;
    let runtimeLevel: (() => ClassificationLevel) | undefined;
    let admission: { key: string; level: ClassificationLevel } | undefined;
    const openingFloors = new Map<string, ClassificationLevel>();
    const turn: ChatTurn = {
      controller,
      requestId: "requestId" in input ? input.requestId : undefined,
      queueId: "queueId" in input ? input.queueId : undefined,
      preview: "",
      guardFloor(key, level) {
        if (!admission) {
          openingFloors.set(key, maxClassification(openingFloors.get(key) ?? "PUBLIC", level));
        } else if (key === admission.key && !canFlowTo(level, maxClassification(admission.level, runtimeLevel?.() ?? "PUBLIC"))) {
          controller.abort();
          publish(id, { type: "error", message: "The chat classification increased during this turn. Send the message again." });
          turn.forceCancel();
        }
      },
      forceCancel() {
        if (active.get(id) !== turn) return;
        // The next turn waits for the floor even if the old turn is stuck.
        void persistTaint?.().catch(error => chatLog.error("Could not save the stopped chat classification", { error }));
        finish({ cancelled: true });
      },
    };
    active.set(id, turn);
    const finish = (fields: object) => {
      if (active.get(id) !== turn) return;
      active.delete(id);
      reservation.finish();
      publish(id, { type: "finished", ...("requestId" in input && {requestId: input.requestId}), ...fields });
    };
    const current = () => {
      const saved = records.read(id);
      return !signal.aborted && !!saved && !saved.deleted && !saved.archived &&
        saved.agentProfile?.id === record.agentProfile?.id &&
        saved.agentProfile?.version === record.agentProfile?.version;
    };
    let nameOnFinish: (() => void) | undefined;
    let preTurnSequence: number | undefined;
    try {
      const { entries, lastRecord, taint: readFloor, floorKey, contextId, isJailed } = await history(record);
      const previous = maxClassification(readFloor, openingFloors.get(floorKey) ?? "PUBLIC");
      admission = { key: floorKey, level: previous };
      preTurnSequence = lastRecord?.sequence ?? -1;
      // A jailed chat reads and writes its transcript through its RAM store.
      const transcript = await transcriptFor(id);
      let savedUserMessageId = "savedUserMessageId" in input ? input.savedUserMessageId : undefined;
      let content: MessageContent;
      let taint = previous;
      if ("worker" in input) {
        const job = input.worker;
        if (contextId !== job.contextId || !current()) return;
        taint = maxClassification(taint, job.classification);
        savedUserMessageId = await acceptWorkerReport(transcript, namedConversationSessionId(contextId), job, taint);
        if (!savedUserMessageId) return;
        content = workerReport(job);
      } else if ("savedUserMessageId" in input) {
        if (lastRecord?.role !== "user" || lastRecord.message_id !== input.savedUserMessageId) {
          publish(id, { type: "error", message: "The selected message is no longer the end of the chat." });
          return;
        }
        content = lastRecord.multimodal_content ?? lastRecord.content;
      } else {
        if (input.queueId) {
          const delivery = queuedChatDelivery(isJailed ? jailScopeFor(id).storage : options.storage, transcript, namedConversationSessionId(contextId), current);
          const queueId = input.queueId;
          const next = await navigator.locks.request(queueLock(id), () => delivery.read(queueId));
          if (!next) return;
          content = next.content;
          selectedOutput = next.selectedOutput;
        } else content = input.content;
        taint = await approveChatIntake(content, contextId, previous, "RESTRICTED", () => false, signal, id);
      }
      const text = extractText(content);
      if (!current()) return;
      if (taint !== previous) await persistNamedTurnFloor(options.storage, floorKey, taint);
      if (!current()) return;
      admission.level = taint;
      let observed = taint;
      const recordToolAccess = (level: ClassificationLevel) => {
        if (canFlowTo(level, observed)) return;
        observed = level;
        // An orphaned tool can report its result after STOP. Its floor belongs
        // to the same context and must fence any successor admitted below it.
        void persistNamedTurnFloor(options.storage, floorKey, level).catch(error =>
          chatLog.error("Could not save the chat's classified tool access", { error })
        );
        const successor = active.get(id);
        if (successor && successor !== turn) successor.guardFloor(floorKey, level);
        else if (!successor && signal.aborted) stopNamedConversationTurns(baseDir, id);
      };
      publish(id,{type:"model",...modelStatus(record,taint)});
      publish(id, {
        type: "started",
        ...("requestId" in input && {requestId: input.requestId}),
        ...(isJailed && { afterSequence: preTurnSequence }),
        ...("savedUserMessageId" in input ? { savedUserMessageId: input.savedUserMessageId }
          : { ...(completion && { workerResult: true }), content: text, attachments: chatAttachments(content), timestamp: Date.now() }),
      });
      const titleSubject = entries.find((entry) => entry.role === "user")?.text ??
        chatMessageText(content);
      const { offered, readProfile } = registryFor(record);
      const runtime = await factory.create(`tidepool:${id}`, {
        ownerChat: {
          id,
          contextId,
          message: text,
          taint,
          recordToolAccess,
          bumpersEnabled: await bumpersEnabled(id),
          ...(isJailed && jailBinding(id)),
          providerRegistry: offered,
          readProfile,
          isCurrent: current,
          async controlWorker(args) {
            const history = await transcript.loadSession(runtime.session.id);
            const anchor = history.findLast(row => row.role === "user" && !row.workerResultId);
            if (!anchor || !current()) return "Error: Parent message unavailable.";
            return workers.control({ chatId: id, contextId, ...(isJailed && { jailed: true }), anchor: anchor.message_id, classification: runtime.getSessionTaint(), profile: record.agentProfile }, args, current, new Set(history.map(row => row.message_id)));
          },
          executeCanvas: async (name, input, authorized, workspacePath) =>
            await (await canvasFor(id, contextId)).execute(
              name,
              input,
              () => current() && (authorized?.() ?? true),
              runtime.getSessionTaint(),
              // A jailed chat has no workspace STLs on disk (its writes live
              // in RAM), so the canvas STL disk store stays out of the jail;
              // the tool reports it as unavailable instead of persisting.
              canvasStls && !(await jailed(id))
                ? ((filename) => canvasStls.save(workspacePath, filename))
                : undefined,
            ),
          onEvent(event) {
            if (!current()) return;
            if (event.type === "chat_message_saved" && event.role === "user" && "requestId" in input) {
              publish(id, {type: "input_saved", requestId: input.requestId});
            }
            if (event.type === "llm_start" || event.type === "tool_call" || event.type === "tool_progress") {
              turn.preview = "";
            }
            if (isChatProgressEvent(event)) {
              publish(id, { type: "event", event });
            }
          },
        },
      });
      runtimeLevel = runtime.getSessionTaint;
      persistTaint = async () => {
        const level = maxClassification(observed, runtime.getSessionTaint());
        if (level !== taint) await persistNamedTurnFloor(options.storage, floorKey, level);
      };
      if (!current()) return;
      let titleStarted = false;
      const startTitle = () => {
        if (titleStarted || record.version !== 1 || record.name !== untitled || !current()) return;
        titleStarted = true;
        const level = () => maxClassification(observed, runtime.getSessionTaint());
        void nameAfterReply(record, titleSubject, { ...runtime.session, taint: level() }, offered, signal,
          () => current() && canFlowTo(level(), "INTERNAL"));
      };
      const readChatResults = async () => {
        const renders = await (await canvasFor(id,contextId)).read(runtime.getSessionTaint());
        return current() ? chatResults(renders,entries,selectedOutput) : undefined;
      };
      if (!current()) return;
      const result = await runtime.orchestrator.executeAgentTurn({
        readChatResults,
        ...(completion && { workerResultId: completion.id }),
        savedUserMessageId,
        ...("queueId" in input && { queuedPromptId: input.queueId }),
        session: runtime.session,
        targetClassification: "RESTRICTED",
        message: content,
        signal,
        onReplyChunk(text) {
          if (!current()) return;
          turn.preview += text;
          publish(id, { type: "chunk", text });
          startTitle();
        },
      });
      if (result.ok) nameOnFinish = startTitle;
      if (current() && !result.ok) {
        publish(id, { type: "error", message: result.error });
      }
    } catch (error) {
      if (!signal.aborted) {
        publish(id, {
          type: "error",
          timestamp: Date.now(),
          message: error instanceof ProviderHttpError ? error.displayMessage : "The chat turn failed.",
        });
      }
      if (completion) throw error;
    } finally {
      try {
        if (active.get(id) === turn) {
          await persistTaint?.();
          if ("queueId" in input && input.queueId && current()) {
            const { sessionId } = await readNamedConversationContext(options.storage, id);
            const delivery = queuedChatDelivery(await jailed(id) ? jailScopeFor(id).storage : options.storage, await transcriptFor(id), sessionId, current);
            await delivery.settle(input.queueId);
          }
          const saved = records.read(id);
          const latest = saved && !saved.deleted
            ? await history(saved, preTurnSequence ?? Infinity)
            : undefined;
          if (active.get(id) === turn && saved && latest) {
            finish({
              cancelled: signal.aborted,
              // A jailed chat re-serves only the messages this turn appended;
              // its stored RAM transcript is never replayed to clients.
              messages: latest.entries,
              ...(latest.isJailed && { messageDelta: true }),
              ...modelStatus(saved, latest.taint),
            });
            nameOnFinish?.();
          }
        }
      } catch (error) {
        chatLog.error("Could not finalize the chat turn", { error });
        if (active.get(id) === turn) publish(id, { type: "error", message: "Could not load the completed chat turn." });
      } finally {
        finish({ cancelled: true });
      }
    }
  }

  // A Sentinel conversation belongs to the authenticated connection and its named tab.
  // The ordinary thread retains its own transcript and running jobs.
  type Mode = {
    chat: ReturnType<typeof createSentinelSocketMode>;
    turn?: AbortController;
  };
  const modes = new WeakMap<WebSocket, Map<string, Mode>>();

  host.registerSocketCleanup((socket) => {
    clients.delete(socket);
    for (const mode of modes.get(socket)?.values() ?? []) {
      mode.turn?.abort();
      mode.chat.reset();
    }
    modes.delete(socket);
  });
  host.registerTopicHandler("chats", (request, socket) => {
    if (!authenticatedChatEndpoint()) return;
    const current = captureOwnerSocket();
    const subscriptions = clients.get(socket) ?? new Set<string>();
    clients.set(socket, subscriptions);
    const action = request.action;
    const id = typeof request.chatId === "string" ? request.chatId : "";
    const respond = (message: object) => {
      if (current()) send(socket, { requestId: request.requestId, ...message });
    };
    void (async () => {
      if (action === "prompt_queue") {
        if (!["list", "add", "edit", "clear", "promote"].includes(String(request.operation))) throw Error("Unknown prompt queue operation.");
        await navigator.locks.request(id === "owner" ? ownerQueueLock : queueLock(id), async () => {
          const record = isValidSessionId(id) ? records.read(id) : undefined;
          const owner = id === "owner";
          if (!owner && (!record || record.archived || record.deleted || !subscriptions.has(id) || modes.get(socket)?.get(id)?.chat.active)) {
            throw Error("Open the chat before accessing queued prompts.");
          }
          const revision = visibilityRevision;
          const context = record ? await history(record) : undefined;
          const scope = owner ? options.ownerChat?.ownerContextId?.() : context?.sessionId;
          const binding = scope + (context?.isJailed ? ":ram" : ":disk");
          if (!scope || (request.operation !== "list" && request.context !== binding)) throw Error("The chat changed.");
          const allowed = () => current() && revision === visibilityRevision && (owner
            ? options.ownerChat?.ownerContextId?.() === scope
            : subscriptions.has(id) && records.read(id)?.version === record?.version && !modes.get(socket)?.get(id)?.chat.active);
          const store = context?.isJailed ? jailScopeFor(id).storage : options.storage;
          const queue = conversationPromptQueue<QueuedChatInput>(store, allowed);
          const validate = (entry: unknown) => {
            const input = parseQueuedChatInput(entry);
            const level = owner ? options.ownerChat?.ownerContextTaint?.() ?? "PUBLIC" : context!.taint;
            if (!canFlowTo(deployedInputLevel(input.content), level)) throw Error("Approve the input classification before accessing queued prompts.");
            return input;
          };
          if (request.operation !== "clear") {
            const transcript = context?.isJailed ? jailScopeFor(id).messages : messages;
            const delivery = queuedChatDelivery(store, transcript, scope, allowed);
            for (const item of await delivery.pending()) validate(item.value);
          }
          const claimed = () => owner
            ? ownerPromptClaimed(scope, String(request.queueId))
            : active.get(id)?.queueId === request.queueId;
          let reply;
          if (request.operation === "promote") {
            const { queueId, version } = request;
            if (typeof queueId !== "string" || !isValidSessionId(queueId) ||
              typeof version !== "number" || !Number.isSafeInteger(version) || version < 0 || claimed()) {
              throw Error(queuedPromptChanged);
            }
            const items = await queue.list(scope);
            reply = { items: await queue.move(scope, queueId, version, items.map(item => item.id), 0) };
          } else {
            reply = await applyPromptQueue(queue, scope, request, validate, (value, entry) => {
              if (claimed()) throw Error(queuedPromptChanged);
              return validate(editQueuedChatInput(value, entry));
            });
          }
          if (allowed()) respond({ type: "prompt_queue", chatId: id, context: binding, ...reply });
        });
        return;
      }
      if (action === "clipboard" || action === "attach_files") {
        const files = action === "attach_files" ? parseDraftFileSources(request.files) : undefined;
        const resultType = files ? "attachment_result" : "clipboard_result";
        if (id === "owner") {
          if(!options.ownerChat?.approveInputDraft) throw Error("Clipboard classification is unavailable.");
          const decision=await options.ownerChat.approveInputDraft(files);
          respond({type:resultType,...decision});
        } else {
          const saved=isValidSessionId(id) && records.read(id);
          if(!saved || saved.deleted || saved.archived || !subscriptions.has(id)) throw Error("Open the chat before pasting.");
          const {taint, contextId, floorKey, isJailed} = await history(saved);
          const decision = await approveDraftInput(contextId,taint,"RESTRICTED",()=>false,undefined,id,files);
          const reservation = startNamedConversationTurn(baseDir,id);
          if (!reservation) throw Error("Wait for the active turn to finish before pasting.");
          try {
            const latest = records.read(id);
            if (!current() || !latest || latest.deleted || latest.archived || !subscriptions.has(id)) throw Error("Clipboard approval expired.");
            const live = await history(latest);
            if (!current() || reservation.signal.aborted || live.contextId !== contextId ||
              live.isJailed !== isJailed || !canFlowTo(taint,live.taint)) throw Error("Clipboard approval expired.");
            if (!canFlowTo(decision.level,live.taint)) {
              await persistNamedTurnFloor(options.storage,floorKey,decision.level);
              publish(id,{type:"model",...modelStatus(latest,decision.level)});
            }
            respond({type:resultType,...decision,level:maxClassification(decision.level,live.taint)});
          } finally {reservation.finish();}
        }
        return;
      }
      if (action === "response_feedback" || action === "response_feedback_status") {
        const { messageId, vote } = request;
        const sequence = typeof request.sequence === "number" ? request.sequence : undefined;
        if (typeof messageId !== "string" || !isValidSessionId(messageId) ||
            (action === "response_feedback" && vote !== "up" && vote !== "down")) throw Error("Choose a response to rate.");

        let feedback;
        if (id === "owner") {
          feedback = await options.ownerChat?.loadChatFeedbackRef?.(messageId, sequence);
        } else if (isValidSessionId(id) && subscriptions.has(id) && records.read(id)?.deleted === false) {
          const context = await readNamedConversationContext(options.storage, id);
          const cloudRef = await loadChatFeedbackRef(await transcriptFor(id), context.sessionId, messageId, sequence);
          const active = await readNamedConversationContext(options.storage, id);
          if (records.read(id)?.deleted === false && active.sessionId === context.sessionId) feedback = cloudRef;
        }
        const provider = registry.get("triggerfish");
        if (!feedback || !provider?.submitResponseFeedback || !(await provider.canRateResponse?.(feedback)) || !current()) {
          chatLog.debug("Response feedback unavailable", { savedResponse: !!feedback, configured: !!provider?.submitResponseFeedback });
          throw new ResponseFeedbackUnavailable("Feedback is unavailable for this response.");
        }
        const key = "tidepool:feedback:" + id + ":" + feedback.gateway + ":" + feedback.id;
        const store = id !== "owner" && await jailed(id) ? jailScopeFor(id).storage : options.storage;
        await navigator.locks.request(key, async () => {
          if (!current() || (id !== "owner" && records.read(id)?.deleted !== false)) return;
          const saved = await store.get(key);
          if (action === "response_feedback_status") {
            respond({ type: "response_feedback_status", feedbackId: feedback.id, vote: saved });
            return;
          }
          if (vote !== "up" && vote !== "down") return;
          if (saved !== vote) {
            await provider.submitResponseFeedback!(feedback, vote);
            if (!current() || (id !== "owner" && records.read(id)?.deleted !== false)) return;
            await store.set(key, vote);
          }
          const event = { type: "response_feedback_saved", feedbackId: feedback.id, chatId: id, messageId, vote };
          respond(event);
          for (const [client, ids] of clients) {
            if (client !== socket && (id === "owner" || ids.has(id))) send(client, event);
          }
        });
        return;
      }
      if (action === "attachment_preview") {
        const { messageId, index } = request;
        const sequence = typeof request.sequence === "number" ? request.sequence : undefined;
        if (typeof messageId !== "string" || !isValidSessionId(messageId) ||
            typeof index !== "number" || !Number.isSafeInteger(index) || index < 0) return;
        let source;
        if (id === "owner") {
          source = await options.ownerChat?.loadChatPreviewSource?.(messageId, index, sequence);
        } else if (isValidSessionId(id) && subscriptions.has(id) && records.read(id)?.deleted === false) {
          const context = await readNamedConversationContext(options.storage, id);
          const image = await loadChatPreviewSource(await transcriptFor(id), context.sessionId, messageId, index, sequence);
          const active = await readNamedConversationContext(options.storage, id);
          if (records.read(id)?.deleted === false && active.sessionId === context.sessionId) source = image;
        }
        respond({ type: "attachment_preview", source });
        return;
      }
      if (action === "list") {
        await withCurrentVisibility(() => Promise.all(records.list(Number.MAX_SAFE_INTEGER, 0, true)
          .map(saved => visibleRecord(saved, subscriptions))), listed => respond({
          type: "list",
          records: listed.filter(record => record !== undefined),
        }));
        return;
      }
      if (action === "resume" || action === "delete_response") {
        const { messageId, headId } = request;
        if (typeof messageId !== "string" || !isValidSessionId(messageId) ||
          typeof headId !== "string" || !isValidSessionId(headId)) throw Error("Choose a saved message.");
        const edit = { action, messageId, headId } as const;
        if (id === "owner") {
          if (!options.ownerChat?.editHistory) throw Error("Owner chat history is unavailable.");
          const entries = await options.ownerChat.editHistory(edit, current);
          for (const client of clients.keys()) send(client, { chatId: id, type: "history_edited", messages: entries });
        } else {
          const record = isValidSessionId(id) && records.read(id);
          if (!record || record.deleted || record.archived || !subscriptions.has(id) || modes.get(socket)?.get(id)?.chat.active) {
            throw Error("Open the source chat before editing its history.");
          }
          const reservation = startNamedConversationTurn(baseDir, id);
          if (!reservation) throw Error("Wait for the active turn to finish.");
          try {
            const context = await history(record);
            // This is still the same session, including its accumulated data access.
            await persistNamedTurnFloor(options.storage, context.floorKey, context.taint);
            const store = await transcriptFor(id);
            const available = () => current() && !reservation.signal.aborted;
            const { through, rows, retainedMessageId } = await navigator.locks.request(queueLock(id), async () => {
              const storage = context.isJailed ? jailScopeFor(id).storage : options.storage;
              const delivery = queuedChatDelivery(storage, store, context.sessionId, available);
              if ((await delivery.pending()).length) throw Error("Finish or clear queued prompts before editing chat history.");
              return await truncateChatHistory(store, context.sessionId, edit, available);
            });
            workers.stopContext(context.contextId, new Set((await store.loadSession(context.sessionId)).map(row => row.message_id)));
            titles.get(id)?.abort();
            publish(id, context.isJailed
              ? { type: "history_edited", throughSequence: through, retainedMessageId }
              : { type: "history_edited", messages: chatHistoryEntries(rows) });
          } finally {
            reservation.finish();
          }
        }
        respond({ type: "history_edit_done", chatId: id });
        return;
      }
      if (action === "branch") {
        const messageId = request.messageId;
        if (typeof messageId !== "string" || !isValidSessionId(messageId)) throw Error("Choose a saved message.");
        const source = id !== "owner" && subscriptions.has(id) ? records.read(id) : undefined;
        const available = () => {
          if (!current()) return false;
          if (id === "owner") return !!options.ownerChat?.ownerContextId;
          const latest = source && records.read(source.id);
          return latest && !latest.archived && !latest.deleted && latest.version === source?.version;
        };
        if (!available()) throw Error("Open the source chat before branching.");
        const sourceJailed = id !== "owner" && await jailed(id);
        const sourceScope = sourceJailed ? jailScopeFor(id) : undefined;
        const sourceMessages = sourceScope?.messages ?? messages;
        const readSourceContext = async () => id === "owner" ? options.ownerChat?.ownerContextId?.()
          : (await readNamedConversationContext(options.storage, id)).contextId;
        const sourceContext = await readSourceContext();
        if (!sourceContext) throw Error("Source chat unavailable.");
        const session = id === "owner" ? sourceContext : namedConversationSessionId(sourceContext);
        const prefix = await sourceMessages.loadActive(session);
        const branchId = crypto.randomUUID();
        const destinationStore = sourceJailed ? jailScopeFor(branchId).storage : options.storage;
        const floorKey = "tidepool:context-floor:" + branchId;
        const canvasKey = (id === "owner" ? "tidepool:owner-canvas:" : "tidepool:canvas:") + sourceContext;
        const workspaces = join(baseDir, "workspaces");
        const destination = join(workspaces, "owner-chat-" + branchId);
        let stagedFiles = false;
        const record = await branchConversation(destinationStore, prefix, messageId,
          namedConversationSessionId(branchId), floorKey, async () => {
            if (sourceJailed) {
              // Persist only the policy and classification metadata before
              // publishing the named tab. Transcript, excerpt and files stay in RAM.
              await options.storage.set(jailKey(branchId), "true");
              await options.storage.set(floorKey, await destinationStore.get(floorKey) ?? "RESTRICTED");
            }
            if (!(await sourceMessages.loadActive(session)).some(row => row.message_id === messageId) || await readSourceContext() !== sourceContext || (id !== "owner" && await jailed(id) !== sourceJailed) || !available()) throw Error("The source chat changed. Try again.");
            const created = records.apply(crypto.randomUUID(), [{
              id: branchId, expectedVersion: 0, name: "Branched chat",
              ...(source?.agentProfile && { agentProfile: source.agentProfile }),
            }])?.[0];
            if (!created) throw Error("Could not create the branch.");
            return created;
          }, async (boundary, stage) => {
            await stage("tidepool:branch:" + branchId, JSON.stringify({
              parentChatId: id,
              title: branchTitle(boundary),
            }));
            const rows = await sourceMessages.loadActive(session, { excludeCompacted: false, resumeWindowDays: Infinity });
            const saved = id === "owner" && host.ownerCanvasSnapshot ? host.ownerCanvasSnapshot(session) : await (sourceScope?.storage ?? options.storage).get(canvasKey);
            const canvas = branchCanvas(saved, rows, boundary);
            const sourceRoot = join(workspaces, id === "owner" ? OWNER_MEMORY_AGENT_ID : "owner-chat-" + sourceContext);
            const before = rows.filter(row => row.sequence <= boundary.sequence);
            const anchors = new Set(before.map(row => row.message_id));
            const workerRows = [];
            for (const report of before) {
              if (!report.workerResultId || !await workers.completionMatches(
                sourceScope?.storage ?? options.storage, report.workerResultId, sourceContext, id, anchors,
              )) continue;
              const transcript = await sourceMessages.loadSession(report.workerResultId);
              workerRows.push(...transcript.filter(row => row.session_id === report.workerResultId &&
                Date.parse(row.timestamp) <= Date.parse(report.timestamp)));
            }
            const files = await branchFiles(before, boundary, sourceRoot, sourceJailed ? jailFor(id) : undefined, workerRows);
            if (sourceJailed) {
              const jail = jailFor(branchId);
              for (const [path, content] of files.contents) {
                const write = jail.write(path, content);
                if (!write.ok) throw Error(write.error);
              }
            } else if (files.contents.size) {
              await Deno.mkdir(workspaces, { recursive: true });
              await Deno.mkdir(destination);
              stagedFiles = true;
              await writeBranchFiles(destination, files.contents);
            }
            if (canvas.active.length || canvas.history.length) {
              await stage("tidepool:canvas:" + branchId, JSON.stringify(canvas));
            }
            return [...canvas.active, ...canvas.history].reduce((level, item) =>
              maxClassification(level, item.taint ?? "PUBLIC"), files.floor);
          }).catch(async error => {
            if (sourceJailed) {
              dropJail(branchId);
              await Promise.all([options.storage.delete(jailKey(branchId)), options.storage.delete(floorKey)]);
            }
            if (stagedFiles) await Deno.remove(destination, { recursive: true });
            throw error;
          });
        if (sourceJailed) subscriptions.add(record.id);
        await publishRecord(record);
        await withCurrentVisibility(() => visibleRecord(record, subscriptions), visible => {
          if (visible) respond({ type: "created", record: visible, jailed: sourceJailed });
        });
        return;
      }
      if (action === "create") {
        const id = crypto.randomUUID();
        // Persist the starting floor before the record can be opened by another client.
        await options.storage.set("tidepool:context-floor:" + id, "PUBLIC");
        const record = records.apply(crypto.randomUUID(), [{
          id,
          expectedVersion: 0,
          name: untitled,
        }])?.[0];
        if (!record) throw new Error("The chat could not be created.");
        await publishRecord(record);
        respond({ type: "created", record });
        return;
      }
      const record = isValidSessionId(id) ? records.read(id) : undefined;
      if (!record || record.deleted || (!subscriptions.has(id) && await jailed(id))) {
        throw new Error("This chat is unavailable.");
      }
      if (action === "delete" || action === "archive" || action === "restore") {
        if (request.version !== record.version) {
          await publishRecord(record);
          throw new Error("This chat has changed. Try the action again.");
        }
        if (action === "delete") {
          await options.storage.set(cleanupPrefix + id, "pending");
          if (!current()) return;
        }
        let updated: NamedRecord | undefined;
        try {
          updated = records.apply(crypto.randomUUID(), [{
            id,
            expectedVersion: record.version,
            ...(action === "delete" ? { deleted: true as const } : { archived: action === "archive" }),
          }])?.[0];
        } finally {
          // The tombstone may have committed even if its caller saw a storage error.
          // Cleanup runs independently of publication to subscribers.
          if (action === "delete") {
            void cleanupWorkspace(id).catch(error => {
              chatLog.error("Chat was removed from history but its private-data cleanup is still pending", {id, error});
              respond({type: "error", chatId: id, message: "Chat data cleanup is still pending."});
            });
          }
        }
        if (!updated) throw new Error("Could not update this chat. Try again.");
        if (updated.archived || updated.deleted) {
          stopNamedConversationTurns(baseDir, id);
          if (updated.archived && !updated.deleted) {
            workers.stopContext((await readNamedConversationContext(options.storage, id)).contextId);
          }
          titles.get(id)?.abort();
          await publishRecord(updated);
          for (const [client, ids] of clients) {
            ids.delete(id);
            const sessions = modes.get(client);
            const mode = sessions?.get(id);
            mode?.turn?.abort();
            mode?.chat.reset();
            sessions?.delete(id);
          }
        } else await publishRecord(updated);
        return;
      }
      if (record.archived) throw new Error("Restore this chat to open it.");
      if (action === "sentinel") {
        if (!subscriptions.has(id)) throw new Error("Open the chat first.");
        const content = parseChatContent(request.content);
        if (!content) throw new Error("Enter a message or attach up to 16 files totaling 10 MB.");
        const sessions = modes.get(socket) ?? new Map<string, Mode>();
        modes.set(socket, sessions);
        let mode = sessions.get(id);
        if (!mode) {
          if (typeof content !== "string" || chatCommandName(content) !== "/sentinel") {
            throw new Error("Sentinel chat has ended.");
          }
          const chat = options.sentinelChat;
          mode = {
            chat: createSentinelSocketMode(chat?.sentinelSnapshotPath, {
              get createAgent() {
                return chat?.createSentinelAgent;
              },
              resolveCase: chat?.resolveSentinelChatCase,
              readOutputLanguage: chat?.readSentinelOutputLanguage,
              get webContainmentConfigured() {
                return chat?.sentinelWebContainmentConfigured;
              },
            }),
          };
          sessions.set(id, mode);
        }
        if (mode.turn) throw new Error("This Sentinel chat is responding.");
        const controller = new AbortController();
        mode.turn = controller;
        const reservation = startNamedConversationTurn(baseDir, id);
        if (!reservation) {
          mode.turn = undefined;
          if (!mode.chat.active) sessions.delete(id);
          throw new Error("This chat has an active turn.");
        }
        const signal = AbortSignal.any([controller.signal, reservation.signal]);
        try {
          const handled = await mode.chat.handle(content, (event) => {
            if (!signal.aborted && records.read(id)?.deleted === false) {
              respond({ type: "sentinel_event", chatId: id, event });
            }
          }, signal);
          if (!handled && !signal.aborted) {
            throw new Error("Unknown Sentinel chat command.");
          }
        } catch (error) {
          respond({
            type: "sentinel_error",
            chatId: id,
            message: error instanceof Error
              ? error.message
              : "The Sentinel chat turn failed.",
          });
        } finally {
          mode.turn = undefined;
          if (!mode.chat.active) sessions.delete(id);
          reservation.finish();
          respond({
            type: "sentinel_end",
            chatId: id,
            active: mode.chat.active,
          });
        }
        return;
      }
      const mode = modes.get(socket)?.get(id);
      if (action === "cancel" && mode?.turn) {
        if (request.expectedTurn === undefined && request.expectedPrompt === undefined) mode.turn.abort();
        return;
      }
      if (
        mode?.chat.active &&
        ["message", "continue_message", "compact", "clear", "bumpers"].includes(String(action))
      ) {
        throw new Error("Exit Sentinel mode to use normal chat controls.");
      }
      if (action === "model_status" && subscriptions.has(id)) {
        const { taint } = await history(record);
        if (current()) respond({ type: "model", chatId: id, ...modelStatus(record, taint) });
      } else if (action === "open") {
        await withCurrentVisibility(async () => {
          const { entries, taint, contextId, isJailed } = await history(record);
          if (isJailed && !subscriptions.has(id)) throw Error("This chat is unavailable.");
          const canvas = await (await canvasFor(id, contextId)).read(taint);
          return { entries, taint, canvas, isJailed };
        }, ({ entries, taint, canvas, isJailed }) => {
          const latest = records.read(id);
          if (!current() || !latest || latest.deleted || latest.archived) return;
          subscriptions.add(id);
          const turn = active.get(id);
          respond({
            type: "opened", chatId: id, promptQueue: true,
            messages: isJailed ? [] : entries,
            canvas, running: !!turn, activeRequestId: turn?.requestId, preview: turn?.preview ?? "", jailed: isJailed,
            ...modelStatus(record, taint),
          });
        });
      } else if (action === "delete_output") {
        if (!subscriptions.has(id) || mode?.chat.active) throw Error("Open the chat first.");
        const { contextId, taint } = await history(record);
        const result = await (await canvasFor(id,contextId)).execute("tidepool_output", { action:"delete", id:request.outputId }, current, taint);
        if (result.startsWith("Error:")) throw Error(result);
      } else if (action === "cancel") {
        const turn = active.get(id);
        if (turn) {
          if (request.expectedTurn !== undefined && request.expectedTurn !== turn.requestId) return;
          function abort() {
            if (!turn || active.get(id) !== turn || turn.controller.signal.aborted) return;
            if (request.expectedTurn !== undefined) {
              respond({ type: "queued_interrupt", chatId: id, requestId: request.expectedTurn });
            }
            turn.controller.abort();
            // An abort-resistant operation gets the existing bounded grace period.
            setTimeout(turn.forceCancel, 3_000);
          }
          if (request.expectedPrompt !== undefined) {
            if (request.expectedTurn === undefined || !subscriptions.has(id)) return;
            await navigator.locks.request(queueLock(id), async () => {
              const revision = visibilityRevision;
              const { sessionId: scope, isJailed } = await history(record);
              if (await queuedChatHeadMatches(isJailed ? jailScopeFor(id).storage : options.storage,
                scope, scope + (isJailed ? ":ram" : ":disk"), request.expectedPrompt as ChatQueuedSelection,
                () => current() && revision === visibilityRevision && subscriptions.has(id) &&
                  records.read(id)?.version === record.version && active.get(id) === turn)) abort();
            });
          } else abort();
        } else respond({ type: "cancel_idle", chatId: id });
      } else if (action === "continue_message") {
        if (!subscriptions.has(id) || typeof request.messageId !== "string" || !isValidSessionId(request.messageId)) {
          throw Error("Choose a saved message in the open chat.");
        }
        await run(record, { savedUserMessageId: request.messageId }, typeof request.selectedOutput === "string" ? request.selectedOutput : undefined);
      } else if (action === "message") {
        if (!subscriptions.has(id)) throw new Error("Open the chat first.");
        const content = parseChatContent(request.content);
        if (!content) throw new Error("Enter a message or attach up to 16 files totaling 10 MB.");
        if (chatCommandName(extractText(content))) {
          throw new Error("Open the command from the Tidepool composer.");
        }
        await run(record, { content, ...(typeof request.queueId === "string" && {queueId: request.queueId}), ...(typeof request.requestId === "string" && isValidSessionId(request.requestId) && {requestId:request.requestId}) }, typeof request.selectedOutput === "string" ? request.selectedOutput : undefined);
      } else if (action === "jail_list") {
        if (!subscriptions.has(id)) throw new Error("Open the chat first.");
        const enabled = await jailed(id);
        respond({
          type: "jail_entries",
          chatId: id,
          jailed: enabled,
          entries: enabled ? jails.get(id)?.list() ?? [] : [],
        });
      } else if (action === "jail_export" || action === "jail_release") {
        if (!subscriptions.has(id) || !await jailed(id)) throw new Error("Open the jailed chat first.");
        const jail = jails.get(id);
        const path = typeof request.path === "string" ? request.path : "";
        if (!jail || !path || !current()) throw new Error("Choose a jailed entry.");
        if (action === "jail_export") {
          const exported = jail.exportEntry(path);
          if (!exported.ok) throw Error(exported.error);
          respond({ type: "jail_exported", chatId: id, version: exported.value.version, data: exported.value.bytes.toBase64() });
        } else {
          if (typeof request.version !== "string") throw Error("Choose a jailed entry.");
          // Release only the bytes that were confirmed saved on the client.
          jail.releaseExport(path, request.version);
          publish(id, { type: "jail_entries", jailed: true, entries: jail.list() });
        }
      } else if (action === "jail_save") {
        throw Error("Reload Tidepool to save a jailed file on this device.");
      } else if (
        action === "clear" || action === "compact" || action === "bumpers" ||
        action === "jail"
      ) {
        if (!subscriptions.has(id)) throw new Error("Open the chat first.");
        const reservation = startNamedConversationTurn(baseDir, id);
        if (!reservation) {
          throw new Error(
            "This chat has an active turn. Wait for it to finish before changing its context.",
          );
        }
        try {
          if (
            !current() || reservation.signal.aborted ||
            records.read(id)?.deleted
          ) return;
          if (action === "bumpers") {
            const enabled = !await bumpersEnabled(id);
            if (!current() || reservation.signal.aborted) return;
            await options.storage.set(bumpersKey(id), String(enabled));
            respond({
              type: "notice",
              chatId: id,
              message: enabled ? "Bumpers **enabled** for this chat." : "Bumpers **disabled** for this chat.",
            });
          } else if (action === "jail") {
            const enabled = !await jailed(id);
            const { contextId } = await readNamedConversationContext(options.storage, id);
            // Workers capture their workspace and tool bindings at startup.
            // Drain them before exposing the new storage policy to another turn.
            await workers.drainContext(contextId);
            if (!current() || reservation.signal.aborted || records.read(id)?.deleted) return;
            if (enabled) titles.get(id)?.abort();
            await navigator.locks.request(queueLock(id), async () => {
              await options.storage.set(jailKey(id), String(enabled));
              ++visibilityRevision;
            });
            // A fresh connection must never receive this chat's title, even
            // through a stale history row or a child's parent reference.
            for (const [client, ids] of clients) {
              if (!ids.has(id)) send(client, { type: "history_changed" });
            }
            await publishRecord(record);
            const { taint } = await history(record);
            const canvas = await (await canvasFor(id, contextId)).read(taint);
            publish(id, {
              type: "notice",
              jailed: enabled,
              canvas,
              message: enabled
                ? "Jail **enabled** for this chat. Created content stays in memory; only Save As writes to disk."
                : "Jail **disabled** for this chat. Created content can reach disk again.",
            });
          } else if (action === "clear") {
            titles.get(id)?.abort();
            const { contextId } = await readNamedConversationContext(options.storage,id);
            await workers.drainContext(contextId);
            if (!current() || reservation.signal.aborted || records.read(id)?.deleted) return;
            clearIntakeChoices(contextId);
            await navigator.locks.request(queueLock(id), async () => {
              const queueKey = promptQueueKey(namedConversationSessionId(contextId));
              await options.storage.delete(queueKey);
              await jailScopes.get(id)?.storage.delete(queueKey);
              await resetNamedConversation(options.storage, id);
              ++visibilityRevision;
            });
            const key = "tidepool:canvas:" + contextId;
            const retired = jailScopes.get(id);
            if (retired) await navigator.locks.request(key, () => retired.storage.delete(key));
            publish(id, { type: "canvas", event: { type: "canvas_clear" } });
            publish(id, { type: "cleared", ...modelStatus(record, "PUBLIC") });
          } else {
            const { sessionId, taint } = await history(record);
            if (!current() || reservation.signal.aborted) return;
            const session = updateTaint(
              restoreSession({
                id: sessionId,
                userId: "owner" as UserId,
                channelId: ("tidepool:" + id) as ChannelId,
              }),
              taint,
              "Compact named chat context",
            );
            const { saved, result } = await checkpointOwnerCompaction(
              {
                hookRunner: options.hookRunner,
                providerRegistry: registryFor(record).offered,
              },
              session,
              taint,
              await transcriptFor(id),
              { signal: reservation.signal },
            );
            respond({
              type: "notice",
              chatId: id,
              message: saved
                ? `Compacted ${result.messagesBefore} messages into a summary.`
                : "No conversation summary was saved.",
            });
          }
        } finally {
          reservation.finish();
        }
      } else if (action === "model") {
        const reference = request.model;
        if (
          active.has(id) || record.agentProfile ||
          typeof reference !== "string" ||
          (reference !== "default" &&
            !findChatModel(registry.listModels?.() ?? [], reference))
        ) {
          throw new Error("The model could not be selected for this chat.");
        }
        const { taint } = await history(record);
        if (!current() || active.has(id)) return;
        if (!canSelectChatModel(registry, taint, options.allowlists)) {
          throw new Error(
            "This chat's model is managed by its classification.",
          );
        }
        const candidate = findChatModel(
          registry.listModels?.() ?? [],
          reference,
        );
        if (!candidate && reference !== "default") {
          throw new Error("The selected model is unavailable.");
        }
        if (options.configPath) {
          if (candidate) {
            await saveActiveChatModel(options.configPath, registry, candidate, current);
            options.onModelChanged?.();
          }
        } else {
          records.saveModel("named:" + id, candidate ? chatModelRef(candidate) : "default");
        }
        publish(id, { type: "model", ...modelStatus(record, taint) });
      }
    })().catch((error: unknown) => {
      respond({
        type: action === "prompt_queue" ? "prompt_queue_error" : action === "jail_export" ? "jail_export_error" : (action === "response_feedback" || action === "response_feedback_status") ? "response_feedback_error" : action === "attach_files" ? "attachment_result" : action === "clipboard" ? "clipboard_result" : ["archive", "delete", "restore", "branch", "resume", "delete_response"].includes(String(action)) ? "record_error" : action === "sentinel" ? "sentinel_error" : "error",
        chatId: id,
        ...(error instanceof ResponseFeedbackUnavailable && { permanent: true }),
        message: error instanceof Error
          ? error.message
          : "The chat request failed.",
      });
    });
  });
}
