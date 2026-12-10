/**
 * Orchestrator factory for scheduler, trigger, and subagent sessions.
 *
 * Creates a fresh workspace, session, and orchestrator per call,
 * capturing shared infrastructure (provider registry, policy engine,
 * hook runner, tool definitions) for execution isolation.
 * @module
 */

import { chatWorkerTools } from "../../../core/types/orchestrator.ts";
import { recordedFileChange } from "../../../core/conversation/file_change.ts";
import { backgroundAgent } from "../services/chat_workers.ts";
import { publishMeshToCanvas } from "../services/tidepool_chat_canvas.ts";
import { readCanvasOutput } from "../../../core/conversation/chat_results.ts";
import { configuredReplyReviewer } from "../../../plugin/reply_review.ts";
import { pinSubagentModel } from "../../../agent/providers/subagent_model.ts";
import { delegatedSubagentIdentity } from "./delegated_agent_recovery.ts";
import { withReviewedAgentModel } from "../../../agent/providers/reviewed_agent_model.ts";
import { isCustomToolName } from "../../../core/custom_tool_intent.ts";
import { createCustomToolBindings } from "../../custom_tool_bindings.ts";
import { liveConfigRegistry } from "../live_config/live_config_registry.ts";
import { createLiveDelegatedGoals } from "../live_config/recovery/delegated_goals.ts";
import { managedObservationGrantDigest } from "./managed_scheduled_observation_grant.ts";
import { readRecoveredGoalState } from "./recovered_goal_state.ts";
import { backgroundGoalStateTool } from "./background_goal_state.ts";
import {
  scheduledGoalReportTool,
  type SchedulerGoalController,
} from "./scheduler_goal_completion.ts";
import {
  createScheduledObservationRead,
  scheduledObservationTool,
  selectAgentObservationRead,
} from "../../scheduled_observation_tool.ts";
import { buildExecutionTracePayloadAuthorizer } from "./agent_recovery.ts";
import { configuredSentinelWorkflowReader } from "./sentinel_workflow_source.ts";
import { dirname, join } from "@std/path";
import { isCodingPath } from "../../../core/coding_config.ts";
import { projectPath } from "../../project_instructions.ts";
import { projectFormattedInput } from "../../project_format.ts";
import type { TriggerFishConfig } from "../../../core/config.ts";
import { sentinelLocalObservationKind } from "../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { ClassificationSource } from "../infra/live_security_config.ts";
import {
  canFlowTo,
  maxClassification,
} from "../../../core/types/classification.ts";
import {
  createSession,
  OWNER_MEMORY_AGENT_ID,
  restoreSession,
  updateTaint,
} from "../../../core/types/session.ts";
import type {
  ChannelId,
  SessionId,
  SessionState,
  UserId,
} from "../../../core/types/session.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import { createOrchestrator } from "../../../agent/orchestrator/orchestrator.ts";
import { withAgentProfileRuntime } from "../../../agent/orchestrator/agent_profile_runtime.ts";
import { namedConversationSessionId } from "../../named_conversation_turns.ts";
import type { OrchestratorConfig } from "../../../agent/orchestrator/orchestrator_config.ts";
import { createSavedSourceAuthorization } from "../../../agent/dispatch/saved_source_authorization.ts";
import { createWorkspace } from "../../../exec/workspace.ts";
import type { ToolFloorRegistry } from "../../../core/security/tool_floors.ts";
import {
  BUMPER_BLOCK_MESSAGE,
  BUMPERS_SYSTEM_PROMPT,
  wouldBumpersBlock,
} from "../../../core/session/bumpers.ts";
import { TRIGGER_SESSION_SYSTEM_PROMPT } from "../../tools/trigger/trigger_tools.ts";
import {
  buildWorkspacePrompt,
  resolveWorkspacePathForTaint,
} from "../tools/tool_executor.ts";
import type { EnhancedSessionManager } from "../../sessions.ts";
import type { CronManager } from "../../../scheduler/cron/parser.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { WorkflowRunRegistry } from "../../../workflow/registry_types.ts";
import { createMessageStore } from "../../../core/conversation/mod.ts";
import { createTriggerStore } from "../../../scheduler/triggers/store.ts";
import { createMemoryStore } from "../../../tools/memory/mod.ts";
import { createTriggerManageExecutor } from "../../tools/trigger/trigger_manage_executor.ts";
import { resolveSchedulerTriggerConfig } from "./scheduler_config.ts";
import { createLineageStore } from "../../../core/session/lineage.ts";
import type {
  OrchestratorCreateOptions,
  OrchestratorFactory,
} from "../../../scheduler/service_types.ts";
import {
  resolvePromptsForProfile,
  resolveToolsForProfile,
} from "../../tools/agent_tools.ts";
import {
  filterProfileByAvailability,
  TOOL_PROFILES,
} from "../../tools/defs/tool_profiles.ts";
import { createChatToolPrompt } from "../../tools/defs/tool_profile_defs.ts";
import { TOOL_BEHAVIOR_PROMPT } from "../../../agent/orchestrator/tool_behavior_prompt.ts";
import type { ServiceAvailability } from "../../tools/defs/tool_profiles.ts";
import { detectServiceAvailability } from "../tools/tool_infra.ts";
import {
  assembleSchedulerToolExecutor,
  buildSchedulerGitHubExecutor,
  buildSchedulerPathClassifier,
} from "../tools/scheduler_tool_assembly.ts";
import { createSkillContextTracker } from "../../../tools/skills/mod.ts";
import {
  discoverSkillsOnce,
  initializeFactoryInfra,
  symlinkSpineToWorkspace,
} from "./orchestrator_factory_infra.ts";
import { isValidSessionId } from "../tools/tool_infra_session.ts";
import { subscribeConfig } from "../services/config_bus.ts";
import {
  delegatedGoalReportTool,
} from "./delegated_goal_completion.ts";

const log = createLogger("orchestrator-factory");

/**
 * Create an OrchestratorFactory from config.
 *
 * The factory captures shared infrastructure (provider registry, policy
 * engine, hook runner, tool definitions) and creates a fresh workspace,
 * session, and orchestrator per call for execution isolation.
 */
export function createOrchestratorFactory(
  config: TriggerFishConfig,
  baseDir: string,
  cronManager?: CronManager,
  storage?: StorageProvider,
  enhancedSessionManager?: EnhancedSessionManager,
  fsPathMap?: ReadonlyMap<string, ClassificationLevel>,
  fsDefault?: ClassificationSource,
  schedulerToolFloorRegistry?: ToolFloorRegistry,
  serviceAvailability?: ServiceAvailability,
  configuredScheduledGoals?:
    | SchedulerGoalController
    | (() => SchedulerGoalController | undefined),
  workflowRunRegistry?: WorkflowRunRegistry,
): OrchestratorFactory & {
  registry: ReturnType<typeof initializeFactoryInfra>["registry"];
  /** The factory's policy engine; config reload swaps its tool-approval rules. */
  policyEngine: ReturnType<typeof initializeFactoryInfra>["policyEngine"];
} {
  const infra = initializeFactoryInfra(config, baseDir);
  const ownerMemory = storage && createMemoryStore({ storage });
  const triggerStore = storage && createTriggerStore(storage);
  const diagnostics = createCustomToolBindings(baseDir);
  const liveConfig = liveConfigRegistry(config);
  const liveDelegatedGoals = liveConfig.track(
    createLiveDelegatedGoals(config, log, {
      baseDir,
      storage,
      keychain: infra.keychain,
    }),
  );
  const readScheduledGoals = typeof configuredScheduledGoals === "function"
    ? configuredScheduledGoals
    : () => configuredScheduledGoals;
  const skillState = { discovered: false, prompt: "" };
  let cachedAvailability: ServiceAvailability | undefined = serviceAvailability;
  // Detected availability follows the config: every accepted file drops the
  // cache so the next orchestrator re-detects the enabled services.
  if (!serviceAvailability) {
    subscribeConfig(config, {
      name: "orchestrator.service_availability",
      apply: () => void (cachedAvailability = undefined),
    });
  }

  return {
    registry: infra.registry,
    policyEngine: infra.policyEngine,
    runDelegatedGoalCommand: (...args) =>
      liveDelegatedGoals.current()?.runCommand(...args) ??
        Promise.resolve(undefined),
    async create(channelId: string, options?: OrchestratorCreateOptions) {
      // Each orchestrator binds the goal controllers and live settings
      // current at creation; a later reload applies to the next one.
      const delegatedGoals = liveDelegatedGoals.current();
      const scheduledGoals = readScheduledGoals();
      const current = liveConfig.read();
      await discoverSkillsOnce(infra.skillLoader, skillState);
      if (!cachedAvailability) {
        cachedAvailability = await detectServiceAvailability(
          config,
          infra.keychain,
        );
      }

      const isTrigger = options?.isTrigger ?? false;
      const ownerChat = options?.ownerChat;
      const chatWorker = options?.chatWorker;
      const storageScope = ownerChat ?? chatWorker;
      const jailed = storageScope?.jailed === true;
      if (jailed && (!storageScope.jail || !storageScope.jailMessages || !storageScope.jailedStorage)) {
        throw Error("Chat memory storage is unavailable.");
      }
      if (chatWorker && (!isValidSessionId(chatWorker.contextId) || ownerChat || isTrigger ||
        options?.delegatedKind !== "subagent" || !options.ceiling || !options.recoverySessionId ||
        options.ceiling !== options.recoverySessionTaint)) throw Error("Invalid chat worker scope.");
      const savedWorkflowClassification = options?.savedWorkflowClassification;
      if (
        savedWorkflowClassification &&
        (isTrigger || ownerChat || options?.ceiling || options?.delegatedKind ||
          options?.recoverySessionId || options?.codingTurn ||
          options?.persistent)
      ) throw new Error("Invalid saved workflow scope.");
      if (
        ownerChat && (!isValidSessionId(ownerChat.id) ||
          (ownerChat.contextId !== undefined && !isValidSessionId(ownerChat.contextId)) || isTrigger ||
          options?.ceiling || options?.delegatedKind ||
          options?.recoverySessionId || options?.codingTurn)
      ) throw new Error("Invalid owner chat scope.");
      const eventRecipient = options?.eventRecipient;
      const selectedSubagentModel = options?.subagentModel;
      const subagentTools = options?.subagentToolNames;
      if (
        (selectedSubagentModel || subagentTools) &&
        options?.delegatedKind !== "subagent"
      ) {
        throw new Error(
          "A subagent assignment requires the delegated subagent role.",
        );
      }
      const subagentRegistry = selectedSubagentModel && pinSubagentModel(
        infra.registry,
        selectedSubagentModel,
        () => config.models.subagent_allowlists,
      );
      const eventTools = new Set([
        "read_file",
        "list_directory",
        "glob_files",
        "search_files",
      ]);
      if (eventRecipient && (!isTrigger || options?.ceiling !== "INTERNAL")) {
        throw new Error("Invalid event agent runtime");
      }
      const ceiling = savedWorkflowClassification ?? options?.ceiling ?? null;
      const recoverySessionId = options?.recoverySessionId;
      const recoveryTaint = options?.recoverySessionTaint;
      if (
        recoverySessionId !== undefined && !isValidSessionId(recoverySessionId)
      ) {
        throw new Error("Invalid trusted recovery session ID");
      }
      if (
        recoveryTaint !== undefined &&
        (!recoverySessionId || !ceiling || !canFlowTo(recoveryTaint, ceiling))
      ) {
        throw new Error("Invalid trusted recovery session taint");
      }
      const observationGrant = selectAgentObservationRead(
        current.sentinel,
        options,
      );
      const teamObservation = options?.teamObservation;
      if (teamObservation && !observationGrant) {
        throw new Error("Invalid trusted team observation grant");
      }
      const teamChecklistRunId = options?.delegatedKind === "team"
        ? options.executionChecklistRunId
        : undefined;
      const agentId = chatWorker ? (chatWorker.main ? OWNER_MEMORY_AGENT_ID : `owner-chat-${chatWorker.contextId}`) : ownerChat
        ? `owner-chat-${ownerChat.contextId ?? ownerChat.id}`
        : teamChecklistRunId
        ? `recovery-team-${teamChecklistRunId}`
        : teamObservation
        ? `recovery-team-${teamObservation.source.deliveryId}`
        : recoverySessionId
        ? `recovery-${recoverySessionId}`
        : `scheduler-${channelId}-${Date.now()}`;
      if (isTrigger || ceiling !== null) {
        log.info("Ceiling-enforced machine session created", {
          operation: "createSchedulerOrchestrator",
          channelId,
          isTrigger,
          ceiling,
        });
      }

      const workspace = options?.workspace ?? await createWorkspace({
        agentId,
        basePath: join(baseDir, "workspaces"),
      });
      if (!options?.workspace && !jailed) {
        await symlinkSpineToWorkspace(infra.spinePath, workspace.path);
      }

      let session = ownerChat
        ? updateTaint(
          restoreSession({
            id: namedConversationSessionId(ownerChat.contextId ?? ownerChat.id),
            userId: "owner" as UserId,
            channelId: channelId as ChannelId,
            bumpersEnabled: ownerChat.bumpersEnabled,
          }),
          ownerChat.taint,
          "Restore saved chat context",
        )
        : recoverySessionId
        ? restoreSession({
          id: recoverySessionId,
          userId: "owner" as UserId,
          channelId: channelId as ChannelId,
        })
        : await resolveFactorySession(channelId, {
          persistent: options?.persistent ?? false,
          storage,
        });
      if (recoveryTaint !== undefined) {
        session = updateTaint(
          session,
          recoveryTaint,
          "Restore trusted recovery scope",
        );
      }
      if (savedWorkflowClassification) {
        session = updateTaint(
          session,
          savedWorkflowClassification,
          "Run saved workflow",
        );
      }
      if (options?.codingTurn) {
        session = updateTaint(
          session,
          options.codingTurn.classification,
          "Coding project scope",
        );
      }
      if (selectedSubagentModel) {
        session = updateTaint(
          session,
          selectedSubagentModel.classification,
          "Parent subagent assignment",
        );
      }
      if (eventRecipient) {
        session = updateTaint(
          session,
          "INTERNAL",
          "Trusted agent event metadata",
        );
      }

      // ── IMPORTANT: infra.keychain for all integration executors ─────────
      // Integration executors access secrets as infrastructure plumbing.
      // NEVER create a gated/classified keychain here.
      const githubExecutor = buildSchedulerGitHubExecutor({
        keychain: infra.keychain,
        config,
        sessionTaint: session.taint,
        sourceSessionId: session.id,
        workspacePath: workspace.path,
      });

      const skillContextTracker = createSkillContextTracker();

      // An isolated delivery has its own durable turn journal and scratch space.
      // Do not copy its messages into the member's shared session history.
      // A jailed chat keeps its session log in RAM only: the chat service
      // hands over a memory-backed store and nothing reaches disk. Lineage
      // tracking is disk state, so it is omitted for jailed chats.
      const factoryMessageStore = jailed
        ? storageScope.jailMessages
        : storage && !teamObservation && !teamChecklistRunId
        ? createMessageStore(storage)
        : undefined;
      const factoryLineageStore = jailed
        ? undefined
        : storage && !teamObservation && !teamChecklistRunId
        ? createLineageStore(storage)
        : undefined;

      const localObservation = observationGrant &&
        sentinelLocalObservationKind(observationGrant.observation_id);
      const authorizeObservation = observationGrant
        ? buildExecutionTracePayloadAuthorizer(current, infra.keychain)
        : undefined;
      const readObservation =
        observationGrant && (localObservation || authorizeObservation)
          ? createScheduledObservationRead(
            baseDir,
            observationGrant,
            authorizeObservation,
            teamObservation?.authorizeScope,
            localObservation === "finding_recheck" ||
              localObservation === "finding"
              ? configuredSentinelWorkflowReader(
                current,
                baseDir,
                () => infra.keychain,
              )
              : undefined,
          )
          : undefined;
      const triggerManageExecutor = ownerChat && ownerMemory
        ? createTriggerManageExecutor({
          triggerMdPath: join(baseDir, "TRIGGER.md"),
          triggerConfig: resolveSchedulerTriggerConfig(current),
          triggerStore,
          memoryStore: ownerMemory,
          getSessionId: () => session.id,
          agentId: OWNER_MEMORY_AGENT_ID,
          getSessionTaint: () => session.taint,
          ownerMessage: ownerChat.message,
          readOnly: jailed,
        })
        : undefined;
      const toolExecutor = assembleSchedulerToolExecutor({
        infra,
        session,
        workspace,
        cronManager,
        storage,
        workflowRunRegistry,
        ...(options?.executionChecklistRunId && {
          executionChecklist: {
            path: join(baseDir, "execution-traces.db"),
            role: options.delegatedKind ? "delegated" : "scheduled",
            runId: options.executionChecklistRunId,
            allowLegacySessionList: recoverySessionId !== undefined &&
              options.delegatedKind !== "team",
          },
        }),
        enhancedSessionManager,
        agentId,
        githubExecutor,
        skillContextTracker,
        getSessionTaint: () => session.taint,
        restrictCommandPaths: ownerChat?.bumpersEnabled,
        jailed,
        jail: storageScope?.jail,
        jailedStorage: storageScope?.jailedStorage,
        memoryAgentId: isTrigger ? OWNER_MEMORY_AGENT_ID : undefined,
        lineageStore: factoryLineageStore,
        activeTodosOnly: ownerChat !== undefined,
        triggerManageExecutor,
      });

      const delegated = options?.delegatedKind !== undefined;
      const scheduledGoalSource = options?.scheduledGoalSource;
      const configureScheduledGoal = !delegated && !recoverySessionId &&
        factoryMessageStore && scheduledGoalSource &&
        scheduledGoals?.supportsReport(scheduledGoalSource);
      const recoveredScheduledGoal = !delegated && recoverySessionId &&
          options.scheduledGoalRecovery &&
          (localObservation ||
            current.agent_recovery?.github_repositories?.length) &&
          options.executionChecklistRunId ===
            options.scheduledGoalRecovery.id &&
          scheduledGoals?.supportsReport(options.scheduledGoalRecovery)
        ? options.scheduledGoalRecovery
        : undefined;
      const ordinaryDelegatedSession = options?.delegatedKind === "team"
        ? !teamObservation && !teamChecklistRunId
        : !recoverySessionId;
      const canReportGoal = !!(options?.delegatedKind && delegatedGoals &&
        factoryMessageStore && ordinaryDelegatedSession &&
        delegatedGoals.supportsReport(options.delegatedKind));
      const recoveredGoalRun =
        recoverySessionId && options.executionChecklistRunId &&
          (localObservation ||
            current.agent_recovery?.github_repositories?.length) &&
          options.delegatedKind &&
          delegatedGoals?.supportsReport(options.delegatedKind)
          ? options.delegatedKind === "subagent" &&
              options.delegatedObservationSource
            ? {
              id: options.executionChecklistRunId,
              binding: {
                kind: "subagent" as const,
                parentSessionId:
                  options.delegatedObservationSource.parentSessionId,
              },
            }
            : options.delegatedKind === "team" && options.teamGoalRecovery
            ? {
              id: options.executionChecklistRunId,
              binding: {
                kind: "team" as const,
                ...options.teamGoalRecovery,
              },
            }
            : undefined
          : undefined;
      const baseProfileName = ownerChat
        ? "ownerChat"
        : delegated
        ? "subagent"
        : isTrigger
        ? "triggerSession"
        : "cronJob";
      const toolProfile = filterProfileByAvailability(
        chatWorker ? ["exec_file", "tidepool"] : ownerChat?.executeCanvas
          ? [...TOOL_PROFILES.ownerChat, "tidepool"]
          : TOOL_PROFILES[baseProfileName],
        cachedAvailability,
      ).filter((group) => group !== "triggerManage" || triggerManageExecutor !== undefined);

      const tools = [
        ...resolveToolsForProfile(toolProfile),
        ...(ownerChat?.controlWorker ? [backgroundAgent] : []),
        ...(chatWorker ? [readCanvasOutput] : []),
        ...(readObservation ? [scheduledObservationTool] : []),
        ...(canReportGoal || recoveredGoalRun ? [delegatedGoalReportTool] : []),
        ...(canReportGoal || configureScheduledGoal || recoveredGoalRun ||
            recoveredScheduledGoal
          ? [backgroundGoalStateTool]
          : []),
        ...(configureScheduledGoal || recoveredScheduledGoal
          ? [scheduledGoalReportTool]
          : []),
      ].filter(({ name }) =>
        (!chatWorker || chatWorkerTools.has(name)) &&
        (!eventRecipient ||
          (eventTools.has(name) && eventRecipient.tools.includes(name))) &&
        (!subagentTools || subagentTools.includes(name))
      );
      const delegatedDiagnostic = options?.delegatedKind === "subagent" &&
          recoverySessionId
        ? options.delegatedObservationSource
        : undefined;
      const delegatedDiagnosticIdentity = delegatedDiagnostic &&
        await delegatedSubagentIdentity(
          delegatedDiagnostic.parentSessionId as SessionId,
          delegatedDiagnostic.executionId,
        );
      const exactDelegatedDiagnostic =
        delegatedDiagnosticIdentity?.sessionId === recoverySessionId &&
          delegatedDiagnosticIdentity?.channelId === channelId
          ? delegatedDiagnostic
          : undefined;
      const cronDiagnosticJobId = !delegated && !isTrigger &&
        options?.cronJobId;
      const diagnosticRecipient = ceiling && canFlowTo("INTERNAL", ceiling) &&
          tools.some(({ name }) => name === "healthcheck")
        ? exactDelegatedDiagnostic
          ? { delegated: exactDelegatedDiagnostic }
          : cronDiagnosticJobId
          ? { cronJobId: cronDiagnosticJobId }
          : undefined
        : undefined;
      const diagnosticBinding = (name: string) =>
        diagnosticRecipient && !tools.some((tool) => tool.name === name)
          ? diagnostics.read(name, diagnosticRecipient)
          : undefined;
      const diagnosticDefinitions = () =>
        diagnosticRecipient
          ? diagnostics.definitions(diagnosticRecipient).filter(({ name }) =>
            !tools.some((tool) => tool.name === name)
          )
          : [];
      const executeDiagnostic = async (
        name: string,
        input: Record<string, unknown>,
      ) => {
        const approved = Object.keys(input).length === 0 &&
          diagnosticBinding(name);
        const unavailable =
          "Error: The custom diagnostic binding is unavailable.";
        if (!approved || !ceiling) return unavailable;
        const current = () =>
          diagnosticBinding(name)?.revision === approved.revision;
        let observed: string | undefined;
        const diagnostic = createOrchestrator({
          ...orchestratorConfig,
          toolExecutor: async (tool, args, context) => {
            if (tool !== "healthcheck" || !current()) return unavailable;
            observed = await toolExecutor(tool, args, context);
            return observed;
          },
        });
        const result = await diagnostic.executeOperatorTool({
          name: "healthcheck",
          args: { components: [approved.component] },
        }, {
          session,
          targetClassification: ceiling,
          suppressToolEvents: true,
        });
        return result.ok && current() && result.value === observed
          ? JSON.stringify({
            _classification: "INTERNAL",
            diagnostic: result.value,
            revision: approved.revision,
          })
          : unavailable;
      };
      const delegatedTools = delegated &&
        new Set(tools.map(({ name }) => name));
      const ownerTools = ownerChat && new Set(tools.map(({ name }) => name));
      const scopedToolExecutor: typeof toolExecutor = async (
        name,
        input,
        context,
      ) => {
        if (chatWorker) {
          if (!chatWorker.isCurrent() || (!delegatedTools || !delegatedTools.has(name))) return Promise.resolve("Worker tool unavailable.");
          const result = name === "tidepool_output" || name === "read_canvas_output"
            ? await chatWorker.executeCanvas(name, input)
            : await toolExecutor(name, input, context);
          const change = recordedFileChange(name, result);
          if (change) await chatWorker.recordChange(change.operation + " " + change.path);
          if (name === "tidepool_output" && /^(Updated|Deleted|Restored) Canvas output /.test(result)) {
            await chatWorker.recordChange(result);
          }
          return result;
        }
        if (ownerChat) {
          if (!ownerChat.isCurrent() || !ownerTools?.has(name)) {
            return Promise.resolve("Tool unavailable in this chat.");
          }
          if (ownerChat.controlWorker && name === backgroundAgent.name) return ownerChat.controlWorker(input);
          if (ownerChat.executeCanvas && name.startsWith("tidepool_")) {
            return ownerChat.executeCanvas(
              name,
              input,
              ownerChat.isCurrent,
              resolveWorkspacePathForTaint(session.taint, workspace),
            );
          }
        }
        if (
          eventRecipient &&
          (!eventRecipient.isCurrent() ||
            !tools.some((tool) => tool.name === name))
        ) {
          return Promise.resolve(
            "Error: The event agent binding is unavailable.",
          );
        }
        if (
          isCustomToolName(name) && !tools.some((tool) => tool.name === name)
        ) {
          return executeDiagnostic(name, input);
        }
        if (delegatedTools && !delegatedTools.has(name)) {
          return Promise.resolve("Error: Tool is outside the delegated role.");
        }
        if (name === backgroundGoalStateTool.name) {
          const authorize = createSavedSourceAuthorization(
            orchestratorConfig,
            session,
          );
          if (recoveredGoalRun || recoveredScheduledGoal) {
            return readRecoveredGoalState(input, authorize);
          }
          if (canReportGoal) {
            return delegatedGoals!.statusFromTurn(input, session.id, authorize);
          }
          if (configureScheduledGoal) {
            return scheduledGoals!.statusFromTurn(input, session.id, authorize);
          }
        }
        if (recoveredGoalRun && name === delegatedGoalReportTool.name) {
          return delegatedGoals!.reportRecovered(
            input,
            recoveredGoalRun.id,
            session.id,
            recoveredGoalRun.binding,
            createSavedSourceAuthorization(orchestratorConfig, session),
          );
        }
        if (canReportGoal && name === delegatedGoalReportTool.name) {
          return delegatedGoals!.reportFromTurn(input, session.id);
        }
        if (recoveredScheduledGoal && name === scheduledGoalReportTool.name) {
          return scheduledGoals!.reportRecovered(
            input,
            recoveredScheduledGoal,
            session.id,
            createSavedSourceAuthorization(orchestratorConfig, session),
          );
        }
        if (configureScheduledGoal && name === scheduledGoalReportTool.name) {
          return scheduledGoals!.reportFromTurn(input, session.id);
        }
        return readObservation && name === scheduledObservationTool.name
          ? readObservation(
            input,
            createSavedSourceAuthorization(orchestratorConfig, session),
          )
          : toolExecutor(name, input, context);
      };

      const workspacePaths = {
        publicPath: workspace.publicPath,
        internalPath: workspace.internalPath,
        confidentialPath: workspace.confidentialPath,
        restrictedPath: workspace.restrictedPath,
      };

      const managedSource = canReportGoal
        ? `delegated:${options.delegatedKind}`
        : configureScheduledGoal
        ? `scheduler:${scheduledGoalSource.kind}:${scheduledGoalSource.sourceId}`
        : undefined;
      const orchestratorConfig: OrchestratorConfig = {
        ...(managedSource && {
          managedTranscriptIdentity: {
            source: managedSource,
            channelId: session.channelId,
            createdAt: session.createdAt.toISOString(),
            isTrigger: isTrigger || ceiling !== null,
            ceiling,
            ...(configureScheduledGoal && scheduledGoalSource.kind === "cron" &&
              options.cronJobId === scheduledGoalSource.sourceId &&
              observationGrant && !localObservation && readObservation && {
              observationGrantDigest: managedObservationGrantDigest(
                observationGrant,
              ),
            }),
          },
        }),
        hookRunner: eventRecipient
          ? {
            ...infra.hookRunner,
            async evaluateHook(hook, context) {
              const decision = await infra.hookRunner.evaluateHook(
                hook,
                context,
              );
              return eventRecipient.isCurrent()
                ? decision
                : { ...decision, allowed: false, action: "BLOCK" };
            },
          }
          : diagnosticRecipient
          ? {
            ...infra.hookRunner,
            async evaluateHook(hook, context) {
              const name = context.input.tool_name;
              const response = context.input.tool_response;
              const scoped = isCustomToolName(name) &&
                !tools.some((tool) => tool.name === name);
              if (
                !scoped || hook !== "POST_TOOL_RESPONSE" ||
                typeof response !== "string" || !response.startsWith("{")
              ) {
                return await infra.hookRunner.evaluateHook(hook, context);
              }
              const revision: unknown = JSON.parse(response).revision;
              const decision = await infra.hookRunner.evaluateHook(
                hook,
                context,
              );
              return typeof revision === "string" &&
                  diagnosticBinding(name)?.revision === revision
                ? decision
                : { ...decision, allowed: false, action: "BLOCK" };
            },
          }
          : infra.hookRunner,
        replyReviewer: () => configuredReplyReviewer(config.plugins?.["jev-no-bullshit"]),
        providerRegistry: chatWorker?.providerRegistry ?? ownerChat?.providerRegistry ?? subagentRegistry ??
          (eventRecipient?.profile
            ? withReviewedAgentModel(
              infra.registry,
              () => eventRecipient.isCurrent() ? eventRecipient.profile : null,
              () => config.models.live_route_allowlists,
            )
            : infra.registry),
        ...(ownerChat && { getGenerationConnections: () => config.models }),
        ...(ownerChat?.executeCanvas && {
          publishGeneratedMesh: (data: string, current: () => boolean) =>
            publishMeshToCanvas(data, (name, input) =>
              ownerChat.executeCanvas!(name, input, current)
            ),
        }),
        spinePath: infra.spinePath,
        maxIterations: options?.maxIterations,
        maxToolResponseChars: isTrigger ? 8_000 : undefined,
        tools,
        ...(diagnosticRecipient && { getExtraTools: diagnosticDefinitions }),
        toolExecutor: scopedToolExecutor,
        messageStore: factoryMessageStore,
        lineageStore: factoryLineageStore,
        ...(ownerChat && { getOfferedToolPrompt: createChatToolPrompt(toolProfile) }),
        systemPromptSections: [
          TOOL_BEHAVIOR_PROMPT,
          ...(ownerChat ? [] : resolvePromptsForProfile(toolProfile)),
          ...(!eventRecipient && skillState.prompt ? [skillState.prompt] : []),
          ...(options?.systemPromptSections ?? []),
          ...(isTrigger ? [TRIGGER_SESSION_SYSTEM_PROMPT] : []),
        ],
        getExtraSystemPromptSections: () => [
          buildWorkspacePrompt(session.taint, workspacePaths),
          ...(ownerChat?.bumpersEnabled ? [BUMPERS_SYSTEM_PROMPT] : []),
        ],
        ...(ownerChat?.bumpersEnabled && {
          checkBumpersBlock: (level: ClassificationLevel) =>
            wouldBumpersBlock(session, level) ? BUMPER_BLOCK_MESSAGE : null,
        }),
        visionProvider: infra.visionProvider,
        getVisionProvider: infra.getVisionProvider,
        toolClassifications: readObservation
          ? new Map([...infra.toolClassifications ?? [], [
            scheduledObservationTool.name,
            "INTERNAL" as const,
          ]])
          : infra.toolClassifications,
        integrationClassifications: infra.integrationClassifications,
        classifyGitHubRepo: infra.classifyGitHubRepo,
        getSessionTaint: () => session.taint,
        recordToolAccess: ownerChat?.recordToolAccess,
        escalateTaint: (level: ClassificationLevel, reason: string) => {
          session = updateTaint(session, level, reason);
          ownerChat?.recordToolAccess?.(session.taint);
        },
        pathClassifier: buildSchedulerPathClassifier(
          fsPathMap ?? (ownerChat?.bumpersEnabled ? new Map() : undefined),
          fsDefault,
          workspace,
          {
            resolveCwd: () =>
              resolveWorkspacePathForTaint(session.taint, workspacePaths),
          },
        ),
        getWorkingDirectory: toolExecutor.getWorkingDirectory,
        getWorkspacePath: () =>
          resolveWorkspacePathForTaint(session.taint, workspacePaths),
        domainClassifier: infra.domainClassifier,
        toolFloorRegistry: diagnosticRecipient
          ? {
            getFloor(name) {
              const previous = schedulerToolFloorRegistry?.getFloor(name) ??
                null;
              return diagnosticBinding(name)
                ? maxClassification(previous ?? "PUBLIC", "INTERNAL")
                : previous;
            },
            canInvoke(name, taint) {
              const floor = this.getFloor(name);
              return floor === null || canFlowTo(floor, taint);
            },
          }
          : schedulerToolFloorRegistry,
        getActiveSkillContext: () => skillContextTracker.getActive(),
        ...(ownerChat && {
          onEvent: ownerChat.onEvent,
          enableStreaming: config.models.streaming !== false,
          isOwnerSession: ownerChat.isCurrent,
          isToolSessionCurrent: (id: string) =>
            id === session.id && ownerChat.isCurrent(),
        }),
        // Any session created with a ceiling is a non-owner machine session:
        // the ceiling is an enforced read/tool gate, not just an output gate.
        ...(isTrigger || ceiling !== null
          ? {
            isTriggerSession: () => true,
            getNonOwnerCeiling: () => ceiling,
          }
          : {}),
      };
      const project = options?.codingTurn;
      const projectReadTools = [
        "read_file",
        "list_directory",
        "glob_files",
        "search_files",
      ];
      const projectTools = new Set(
        project?.mode === "plan" ? projectReadTools : [
          ...projectReadTools,
          "write_file",
          "edit_file",
        ],
      );
      const orchestrator = createOrchestrator(
        project
          ? {
            ...orchestratorConfig,
            providerRegistry: project.registry,
            tools: orchestratorConfig.tools?.filter(({ name }) =>
              projectTools.has(name)
            ),
            getExtraTools: undefined,
            onEvent: project.onEvent,
            toolExecutor: async (name, input, context) => {
              if (!projectTools.has(name)) {
                return "Tool unavailable in a coding project.";
              }
              const raw = input.path;
              const relative =
                typeof raw === "string" && raw.startsWith("repo/")
                  ? raw.slice(5)
                  : undefined;
              if (raw !== "repo" && !isCodingPath(relative)) {
                return "Use a repository path beginning with repo/.";
              }
              let instructions: readonly string[] | undefined;
              const writing = name === "write_file" || name === "edit_file";
              try {
                const path = await projectPath(
                  project.repository,
                  relative,
                  name === "write_file",
                );
                const directory =
                  relative && (await Deno.lstat(path).catch((error) => {
                      if (
                        !(error instanceof Deno.errors.NotFound) || !writing
                      ) throw error;
                      return undefined;
                    }))?.isDirectory
                    ? relative
                    : relative
                    ? dirname(relative)
                    : undefined;
                instructions = await project.pathInstructions?.(
                  directory === "." ? undefined : directory,
                );
                if (instructions?.length && writing) {
                  return `Project instructions for this file. Review them and retry the edit.\n\n${
                    instructions.join("\n\n")
                  }`;
                }
                if (relative && writing) {
                  await project.beforeFileEdit?.(relative);
                }
              } catch {
                return "The path is unavailable in this checkout.";
              }
              const authorize = context?.authorizeRecursiveSearchFile;
              const prepared = relative && project.formatOnEdit &&
                  (name === "write_file" || name === "edit_file")
                ? await projectFormattedInput(
                  project.repository,
                  relative,
                  name,
                  input,
                  context?.signal,
                )
                : input;
              const result = await scopedToolExecutor(
                name,
                prepared,
                authorize && {
                      ...context,
                      authorizeRecursiveSearchFile: (path) => {
                        const relative =
                          path.startsWith(project.repository + "/")
                            ? path.slice(project.repository.length + 1)
                            : path.startsWith("repo/")
                            ? path.slice(5)
                            : undefined;
                        return isCodingPath(relative)
                          ? authorize(path)
                          : Promise.resolve(null);
                      },
                    } || context,
              );
              const output = name === "list_directory"
                ? result.split("\n").filter((line) =>
                  !/(?:^|\/)\.git\/?$/i.test(line)
                ).join("\n")
                : result;
              return instructions?.length
                ? instructions.join("\n\n") + "\n\n" + output
                : output;
            },
          }
          : (ownerChat?.readProfile ?? chatWorker?.readProfile)
          ? withAgentProfileRuntime(orchestratorConfig, (ownerChat?.readProfile ?? chatWorker?.readProfile)!)
          : orchestratorConfig,
      );

      return {
        orchestrator: options?.delegatedKind && delegatedGoals
          ? delegatedGoals.wrap(orchestrator, options.delegatedKind, session.id)
          : configureScheduledGoal
          ? scheduledGoals!.wrap(orchestrator, scheduledGoalSource!, session.id)
          : orchestrator,
        session,
        toolExecutor: delegated ? scopedToolExecutor : toolExecutor,
        ...(savedWorkflowClassification && {
          async runSavedWorkflow(name: string, signal?: AbortSignal) {
            signal?.throwIfAborted();
            const result = await orchestrator.executeOperatorTool({
              name: "workflow_run",
              args: { name },
            }, {
              session,
              targetClassification: savedWorkflowClassification,
              suppressToolEvents: true,
              requireActiveTool: true,
              signal,
            });
            if (!result.ok) throw new Error("Workflow execution was blocked.");
            return result.value;
          },
        }),
        // Live taint accessor: `session` is reassigned by escalateTaint, so
        // callers must read taint here, not from the creation-time snapshot.
        getSessionTaint: () => session.taint,
      };
    },
  };
}

/** Restore or create a session for the orchestrator factory. */
function resolveFactorySession(
  channelId: string,
  opts: { readonly persistent: boolean; readonly storage?: StorageProvider },
): Promise<SessionState> {
  const sessionOpts = {
    userId: "owner" as UserId,
    channelId: channelId as ChannelId,
  };
  if (!opts.persistent || !opts.storage) {
    return Promise.resolve(createSession(sessionOpts));
  }
  return restoreOrCreatePersistedSession(
    channelId,
    sessionOpts,
    opts.storage,
  );
}

/** Parse or migrate a raw persisted session record. Returns session ID or null. */
async function parsePersistedSessionRecord(
  storageKey: string,
  raw: string,
  channelId: string,
  storage: StorageProvider,
): Promise<{ readonly id: string; readonly createdAt?: string } | null> {
  try {
    const record = JSON.parse(raw) as { id: string; createdAt: string };
    if (isValidSessionId(record.id)) return record;
  } catch {
    if (isValidSessionId(raw)) {
      const migrated = JSON.stringify({
        id: raw,
        createdAt: new Date().toISOString(),
      });
      await storage.set(storageKey, migrated);
      log.info("Migrated legacy persisted session ID for channel", {
        operation: "parsePersistedSessionRecord",
        channelId,
        sessionId: raw,
      });
      return { id: raw };
    }
  }
  log.warn("Persisted session record has invalid format, generating new", {
    operation: "parsePersistedSessionRecord",
    channelId,
  });
  return null;
}

/** Restore a persisted session ID from storage, or create and persist a new one. */
async function restoreOrCreatePersistedSession(
  channelId: string,
  sessionOpts: { readonly userId: UserId; readonly channelId: ChannelId },
  storage: StorageProvider,
): Promise<SessionState> {
  const storageKey = `session-id:${channelId}`;
  const raw = await storage.get(storageKey);
  if (raw) {
    const parsed = await parsePersistedSessionRecord(
      storageKey,
      raw,
      channelId,
      storage,
    );
    if (parsed) {
      return restoreSession({
        ...sessionOpts,
        id: parsed.id as SessionId,
        ...(parsed.createdAt ? { createdAt: new Date(parsed.createdAt) } : {}),
      });
    }
  }
  const session = createSession(sessionOpts);
  const record = JSON.stringify({
    id: session.id as string,
    createdAt: new Date().toISOString(),
  });
  await storage.set(storageKey, record);
  log.info("Persisted new session ID for channel", {
    operation: "restoreOrCreatePersistedSession",
    channelId,
    sessionId: session.id,
  });
  return session;
}
