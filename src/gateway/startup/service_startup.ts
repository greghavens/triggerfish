/**
 * Service startup phase — builds chat session and launches network services.
 *
 * Creates the main chat session, starts Tidepool and Gateway servers,
 * wires messaging channels, starts the scheduler, and assembles
 * shutdown dependencies.
 *
 * @module
 */

import { namedConversations } from "../../core/named_records.ts";
import { readJailedConversationIds, readNamedConversationContext } from "../named_conversation_turns.ts";
import { createCodingProjects } from "../coding_projects.ts";
import { stopCodingJobs } from "./factory/coding_job_store.ts";
import {
  CodeRepositoryConnectionError,
  createCodeRepositories,
} from "../code_repositories.ts";
import { createGitHubClient, resolveGitHubToken } from "../../integrations/github/mod.ts";
import { buildGitHubClientConfig } from "./services/browser_init.ts";
import { createSsrfCheckedFetch } from "../../core/security/mod.ts";
import { sourceSettings } from "../../core/security/intake_settings.ts";
import { getEgressUpstream } from "../../core/security/egress_upstream.ts";
import { createModelManagement } from "./services/model_management.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
} from "../../core/owner_socket.ts";
import { createCanvasStlStore } from "../../tools/tidepool/canvas_stl.ts";
import { registerTidepoolProjects } from "./services/tidepool_projects.ts";
import { bindModelCallScope } from "../../agent/providers/monitoring.ts";
import {
  createSentinelFindingDelivery,
  isCurrentSentinelFindingNotification,
  readSentinelFindingNotificationScope,
} from "../notifications/sentinel_findings.ts";
import {
  createSentinelIncidentDelivery,
  isCurrentSentinelIncident,
  readSentinelIncidentScope,
} from "../notifications/sentinel_incidents.ts";
import { createManagedNotificationChannels } from "../../core/managed_notification_channels.ts";
import { createNotificationWebhookTransport } from "../notifications/webhook_transport.ts";
import { createDomainPolicy } from "../../tools/web/policy.ts";
import { buildDomainSecurityConfig } from "./factory/web_tools.ts";
import { listSelectableModelProfiles } from "../../core/model_profile_selection.ts";
import {
  enableLiveProviderRoutes,
  liveProviderRouteSettings,
} from "../../agent/providers/live_routes.ts";
import type { ModelsConfig } from "../../agent/providers/config.ts";
import { readSentinelAdmissionSettings } from "../sentinel_admission_settings.ts";
import { createWorkflowObservationVerifier } from "../scheduled_observation_tool.ts";
import { listEffectiveModelProfiles } from "../../agent/llm.ts";
import type { SentinelCoordinatorLookup } from "../sentinel_case_manager.ts";
import { dirname, join } from "@std/path";
import { openSentinelAdaptiveStore } from "../../sentinel/adaptive_store.ts";
import {
  needsSentinelAssessmentCoordinator,
  type readSentinelAssessment,
} from "../../sentinel/assessment_store.ts";
import {
  listSentinelCaseIds,
  locateSentinelCase,
  resolveSentinelCasePath,
} from "../../sentinel/cases.ts";
import { sentinelSnapshotPath } from "../../sentinel/paths.ts";
import { createKeychain } from "../../core/secrets/keychain/keychain.ts";
import { configuredSentinelWorkflowReader } from "./factory/sentinel_workflow_source.ts";
import {
  configuredDependencyReview,
  configuredSentinelRepositoryVisibilityReader,
} from "./factory/sentinel_repository_visibility_source.ts";
import { createOperatorRunToolExecutor } from "../operator_run_tool.ts";
import { createOperatorWorkflowRuns } from "../operator_workflow_runs.ts";
import {
  buildExecutionTracePayloadAuthorizer,
  buildWorkflowRecoveryExecutor,
} from "./factory/agent_recovery.ts";
import { buildOwnerSubagentRecoveryCommand } from "./factory/owner_subagent_recovery.ts";
import { buildSubagentFactory } from "./factory/subagent.ts";
import type { createLogger } from "../../core/logger/mod.ts";
import type { createSchedulerService } from "../../scheduler/service.ts";
import type { buildSchedulerConfig } from "./factory/scheduler_config.ts";
import { createTidePoolTools } from "../../tools/tidepool/mod.ts";
import { createChatSession } from "../chat.ts";
import { createSentinelSubagent } from "../sentinel_agent.ts";
import { sentinelAssessmentModelRouting } from "../sentinel_model_routing.ts";
import {
  readSentinelSharedAssetDiscoveries,
  submitSentinelAssetDiscovery,
} from "../sentinel_asset_discoveries.ts";
import {
  advanceAdaptiveSentinel,
  createSentinelModelPlanner,
  createSentinelWorkerPool,
  hasSentinelCompletedFindingWork,
  readAssignedSentinelModelReview,
  readSentinelModelSettings,
  recordSentinelModelUsage,
} from "../sentinel_adaptive_runtime.ts";
import { bindSentinelCaseAdmission } from "../sentinel_case_admission.ts";
import { startSentinelCaseManager } from "../sentinel_case_manager.ts";
import { startSentinelTopologySync } from "../sentinel_topology_sync.ts";
import { startSentinelAssessmentCoordinator } from "../sentinel_assessment_service.ts";
import type { BootstrapResult } from "./bootstrap.ts";
import type { CoreInfraResult } from "./infra/core_infra.ts";
import type { ToolInfraResult } from "./tools/tool_infra.ts";
import { resolveWorkspacePathForTaint } from "./tools/tool_executor.ts";
import {
  OWNER_MEMORY_AGENT_ID,
  type SessionId,
  type UserId,
} from "../../core/types/session.ts";
import type { ShutdownDeps } from "./shutdown.ts";
import {
  assembleChatSession,
  startGatewayServer,
  startTidepoolHost,
  wireMessageChannels,
  wrapChatSessionForGateway,
  wrapChatSessionForTidepool,
} from "./services/chat_session.ts";
import { registerTidepoolTopicHandlers } from "./services/tidepool_topics.ts";
import { resolveConfigPath } from "../../cli/config/paths.ts";
import { registerTidepoolChats } from "./services/tidepool_chats.ts";
import {
  createTidepoolManagementHandler,
  currentManagementConfirmation,
  managementUsesConfirmation,
  withManagementConfirmation,
} from "./services/tidepool_management.ts";

function configuredNotificationChannels(
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
) {
  const sentinelIncidents =
    bootstrap.config.sentinel?.notify_incident_increases === true;
  return {
    store: createManagedNotificationChannels(coreInfra.storage),
    ...createNotificationWebhookTransport(
      toolInfra.mainKeychain,
      createDomainPolicy(buildDomainSecurityConfig(bootstrap.config)),
    ),
    readSentinelFindingScope: (caseId: string) =>
      readSentinelFindingNotificationScope(bootstrap.baseDir, caseId),
    isCurrentSentinelFinding: (
      source: Parameters<typeof isCurrentSentinelFindingNotification>[1],
    ) => isCurrentSentinelFindingNotification(bootstrap.baseDir, source),
    readSentinelIncidentScope: sentinelIncidents
      ? (caseId: string) => readSentinelIncidentScope(bootstrap.baseDir, caseId)
      : undefined,
    isCurrentSentinelIncident: sentinelIncidents
      ? (source: Parameters<typeof isCurrentSentinelIncident>[1]) =>
        isCurrentSentinelIncident(bootstrap.baseDir, source)
      : undefined,
  };
}

/** Create the main chat session from assembled infrastructure. */
export function buildMainChatSession(
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
  isTidepoolCallRef: { value: boolean },
  isOwnerTurnRef: { value: boolean },
  onSentinelAdmissionChanged?: () => void,
  goalWorkflowMonitor?: { stop?: () => void },
) {
  const liveRouteAllowlist =
    (bootstrap.config.models as ModelsConfig).live_route_allowlists;
  const authorizeExecutionEvidence = buildExecutionTracePayloadAuthorizer(
    bootstrap.config,
    toolInfra.mainKeychain,
  );
  const readLiveWorkflow = configuredSentinelWorkflowReader(
    bootstrap.config,
    bootstrap.baseDir,
    createKeychain,
  );
  const workflows = createOperatorWorkflowRuns(
    toolInfra.workflowRunRegistry,
    bootstrap.config.operator_workflows ?? [],
    join(bootstrap.baseDir, "operator-workflow-runs.db"),
    createWorkflowObservationVerifier(
      bootstrap.baseDir,
      authorizeExecutionEvidence,
      Date.now,
      readLiveWorkflow,
    ),
  );
  workflows.recoverWaiting();
  if (goalWorkflowMonitor) {
    goalWorkflowMonitor.stop = workflows.startGoalEnrollmentMonitor().stop;
  }
  const fetchGitHub = createSsrfCheckedFetch();
  const codeRepositories = createCodeRepositories(
    bootstrap.baseDir,
    coreInfra.storage,
    async (signal) => {
      if (!bootstrap.config.github || bootstrap.config.github.enabled === false) {
        throw new CodeRepositoryConnectionError(
          "Enable the GitHub integration in Triggerfish to use Code repositories.",
        );
      }
      if (
        bootstrap.config.network?.egress?.mode === "tor" && !getEgressUpstream()
      ) {
        throw new CodeRepositoryConnectionError(
          "Protected network access to GitHub is unavailable.",
        );
      }
      const token = await resolveGitHubToken({
        secretStore: toolInfra.mainKeychain,
      });
      if (!token.ok || signal?.aborted) return;
      const config = buildGitHubClientConfig(bootstrap.config, token.value);
      return {
        token: token.value,
        apiBase: config.baseUrl,
        client: createGitHubClient({
          ...config,
          fetchFn: (input, init) => {
            const timeout = AbortSignal.timeout(15_000);
            return fetchGitHub(input, {
              ...init,
              signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
          },
        }),
      };
    },
  );
  const executeProject = createCodingProjects(
    bootstrap.baseDir,
    bootstrap.config.coding_projects ?? {},
    coreInfra.factory,
    enableLiveProviderRoutes(
      toolInfra.registry,
      bootstrap.baseDir,
      liveRouteAllowlist,
    ),
    coreInfra.storage,
    liveRouteAllowlist,
    {
      resourceReader: toolInfra.mcpWiring?.resourceReader,
      documentationLookup: toolInfra.mcpWiring?.documentationLookup,
      repositories: codeRepositories,
      defaults: bootstrap.config.coding_defaults,
      hookRunner: toolInfra.hookRunner,
      inputClassifications: () => sourceSettings(bootstrap.config),
    },
  );
  const models = createModelManagement(
    bootstrap.baseDir,
    bootstrap.config,
    toolInfra.registry,
    toolInfra.mainKeychain,
  );
  return assembleChatSession({
    reloadModels: (current) => models.reload(current),
    executeCodingAction: async (input, send, signal) => {
      if (
        input && typeof input === "object" && "action" in input &&
        input.action === "reconnect_connector"
      ) {
        const current = captureOwnerSocket();
        if (!current() || signal?.aborted) return;
        if (
          "id" in input && typeof input.id === "string" &&
          toolInfra.mcpWiring?.reconnectHttpConnector(input.id)
        ) {
          send({
            type: "coding_result",
            project: "",
            text: "Connector reconnect initiated.",
          });
        } else {send({
            type: "error",
            message: "The configured HTTP connector is unavailable.",
          });}
        return;
      }
      if (
        !input || typeof input !== "object" || !("action" in input) ||
        input.action !== "reload_models"
      ) {
        await executeProject(input, send, signal);
        return;
      }
      const current = captureOwnerSocket();
      if (!current()) return;
      try {
        await models.reload(() => current() && !signal?.aborted);
        if (current()) {
          send({
            type: "coding_result",
            project: "",
            text: "Model configuration reloaded.",
          });
        }
      } catch {
        if (current()) {
          send({
            type: "error",
            message: "The model configuration could not be reloaded.",
          });
        }
      }
    },
    customToolsBaseDir: bootstrap.baseDir,
    enableOwnerContextCompaction:
      bootstrap.config.owner_context_compaction === true,
    sideQuestionTracePath: join(bootstrap.baseDir, "execution-traces.db"),
    ownerRecoveryTracePath: join(bootstrap.baseDir, "execution-traces.db"),
    resolveSideQuestionSession: (id) =>
      coreInfra.enhancedSessionManager.get(id as SessionId),
    operatorRunExecutor: createOperatorRunToolExecutor({
      baseDir: bootstrap.baseDir,
      readJailedConversationIds: () => readJailedConversationIds(coreInfra.storage),
      notificationChannels: configuredNotificationChannels(
        bootstrap,
        coreInfra,
        toolInfra,
      ),
      resumeScheduledExecution: coreInfra.schedulerService
        ?.resumeScheduledExecution,
      readLiveWorkflow,
      dependencyReview: configuredDependencyReview(
        bootstrap.config,
        bootstrap.baseDir,
        createKeychain,
      ),
      scopeSentryConnector: toolInfra.mcpWiring?.executor
        ? {
          lookup: () => toolInfra.mcpWiring?.getConnectorTools("scopesentry"),
          execute: toolInfra.mcpWiring.executor,
        }
        : undefined,
      readRepositoryVisibility: configuredSentinelRepositoryVisibilityReader(
        bootstrap.config,
        bootstrap.baseDir,
        createKeychain,
      ),
      sentinelModelAccess:
        bootstrap.config.sentinel?.allow_model_access === true,
      sentinelGatewayWorkerLimit:
        bootstrap.config.sentinel?.model_worker_limit ?? 2,
      sentinelAdmission:
        bootstrap.config.sentinel?.assessment_concurrency !== undefined
          ? {
            configuredLimit: bootstrap.config.sentinel.assessment_concurrency,
            onChanged: onSentinelAdmissionChanged,
          }
          : undefined,
      authorizeExecutionTracePayload: authorizeExecutionEvidence,
      workflows,
      confirm: (request) =>
        (currentManagementConfirmation() ??
          toolInfra.state.activeConfirmPrompt)(request),
      webContainmentConfigured:
        bootstrap.config.web?.domains?.sentinel_containment === true,
      pluginRegistry: toolInfra.pluginRegistry,
      liveModelRoutes: liveRouteAllowlist
        ? liveProviderRouteSettings(
          toolInfra.registry,
          bootstrap.baseDir,
          liveRouteAllowlist,
        )
        : undefined,
      profiles: (ceiling) =>
        listEffectiveModelProfiles(toolInfra.registry, ceiling),
      approvalReviewerProfiles: () =>
        listSelectableModelProfiles(
          toolInfra.registry,
          "INTERNAL",
          liveRouteAllowlist,
        ),
      sentinelProfiles: bootstrap.config.sentinel?.allow_model_access === true
        ? sentinelAssessmentModelRouting(
          toolInfra.registry,
          bootstrap.config.sentinel.model_profile_allowlists,
        ).list
        : undefined,
    }),
    runTeamRecoveryCommand: toolInfra.runTeamRecoveryCommand,
    runSubagentRecoveryCommand: buildOwnerSubagentRecoveryCommand(
      buildSubagentFactory(coreInfra.factory, {
        executionTracePath: join(bootstrap.baseDir, "execution-traces.db"),
      }),
      buildWorkflowRecoveryExecutor(
        bootstrap.config,
        bootstrap.baseDir,
        toolInfra.mainKeychain,
        undefined,
        undefined,
        false,
        { checklistRole: "delegated" },
      ),
      (source) =>
        buildWorkflowRecoveryExecutor(
          bootstrap.config,
          bootstrap.baseDir,
          toolInfra.mainKeychain,
          undefined,
          source,
          false,
          { checklistRole: "delegated" },
        ),
    ),
    recoverAgentTurn: buildWorkflowRecoveryExecutor(
      bootstrap.config,
      bootstrap.baseDir,
      toolInfra.mainKeychain,
      () => toolInfra.state.session.taint,
      undefined,
      true,
      {
        readLiveWorkflow: configuredSentinelWorkflowReader(
          bootstrap.config,
          bootstrap.baseDir,
          createKeychain,
        ),
        authorizeExecutionTracePayload: authorizeExecutionEvidence,
      },
    ),
    goalCompletionPath: join(bootstrap.baseDir, "goal-completion.db"),
    async runManagedGoalCommand(command, ceiling, traceAccess) {
      if (
        command === "/goal scheduler" || command.startsWith("/goal scheduler ")
      ) {
        return await coreInfra.schedulerGoalCommand?.(
          command,
          ceiling,
          traceAccess,
        ) ??
          "No scheduled goal completion is configured.";
      }
      return await coreInfra.factory.runDelegatedGoalCommand?.(
        command,
        ceiling,
        traceAccess,
      );
    },
    async runTorCommand(command) {
      const controller = coreInfra.torNetworkRef.value;
      if (!controller) return "Tor control is unavailable.";
      const sub = command.trim().split(/\s+/)[1]?.toLowerCase();
      if (sub === "on") {
        const result = await controller.enable();
        return result.ok
          ? "Tor egress enabled — routing all outbound traffic through Tor."
          : `Could not enable Tor: ${result.error}`;
      }
      if (sub === "off") {
        const result = await controller.disable();
        return result.ok
          ? "Tor egress disabled — outbound traffic goes direct."
          : `Could not disable Tor: ${result.error}`;
      }
      if (sub === "rotate" || sub === "newnym") {
        const result = await controller.newnym();
        return result.ok
          ? "Requested a new Tor exit circuit."
          : `Circuit rotation failed: ${result.error}`;
      }
      const view = controller.statusView();
      const stateText = !view.enabled
        ? "disabled"
        : view.state === "connected"
        ? "connected"
        : view.state === "bootstrapping" || view.state === "starting"
        ? `bootstrapping${
          view.bootstrapPercent !== undefined
            ? ` ${view.bootstrapPercent}%`
            : ""
        }`
        : `down${view.failClosed ? " — outbound blocked" : ""}`;
      return [
        `Tor egress: ${view.enabled ? "enabled" : "disabled"}`,
        `State: ${stateText}`,
        view.error ? `Error: ${view.error}` : undefined,
      ].filter((line): line is string => line !== undefined).join("\n");
    },
    sentinelSnapshotPath: sentinelSnapshotPath(bootstrap.baseDir),
    sentinelSharedInventoryBaseDir: bootstrap.baseDir,
    resolveSentinelChatCase(caseId) {
      if (!listSentinelCaseIds(bootstrap.baseDir).includes(caseId)) {
        return undefined;
      }
      return resolveSentinelCasePath(bootstrap.baseDir, caseId);
    },
    hookRunner: toolInfra.hookRunner,
    registry: toolInfra.registry,
    spinePath: toolInfra.spinePath,
    mcpWiring: toolInfra.mcpWiring,
    isTidepoolCallRef,
    tidepoolToolsRef: toolInfra.tidepoolToolsRef,
    toolExecutor: toolInfra.toolExecutor,
    skillsPrompt: toolInfra.skillsPrompt,
    triggersPrompt: toolInfra.triggersPrompt,
    mainKeychain: toolInfra.mainKeychain,
    state: toolInfra.state,
    config: bootstrap.config,
    visionProvider: toolInfra.visionProvider,
    getVisionProvider: toolInfra.getVisionProvider,
    toolClassifications: toolInfra.toolClassifications,
    integrationClassifications: toolInfra.integrationClassifications,
    classifyGitHubRepo: toolInfra.classifyGitHubRepo,
    browserHandle: toolInfra.browserHandle,
    log: bootstrap.log,
    pairingService: coreInfra.pairingService,
    pathClassifier: toolInfra.pathClassifier,
    domainClassifier: toolInfra.domainClassifier,
    toolFloorRegistry: toolInfra.toolFloorRegistry,
    getActiveSkillContext: toolInfra.skillContextTracker
      ? () => toolInfra.skillContextTracker!.getActive()
      : undefined,
    triggerStore: coreInfra.triggerStore,
    broadcastChatEvent: (event) => {
      coreInfra.gatewayServerRef.value?.broadcastChatEvent(event);
      coreInfra.tidepoolHostRef.value?.broadcastChatEvent(event);
    },
    workspacePaths: {
      publicPath: toolInfra.mainWorkspace.publicPath,
      internalPath: toolInfra.mainWorkspace.internalPath,
      confidentialPath: toolInfra.mainWorkspace.confidentialPath,
      restrictedPath: toolInfra.mainWorkspace.restrictedPath,
    },
    getWorkspacePath: () =>
      resolveWorkspacePathForTaint(
        toolInfra.state.session.taint,
        {
          publicPath: toolInfra.mainWorkspace.publicPath,
          internalPath: toolInfra.mainWorkspace.internalPath,
          confidentialPath: toolInfra.mainWorkspace.confidentialPath,
          restrictedPath: toolInfra.mainWorkspace.restrictedPath,
        },
      ),
    serviceAvailability: toolInfra.serviceAvailability,
    pluginRegistry: toolInfra.pluginRegistry,
    personaOptions: {
      memoryStore: toolInfra.memoryStore,
      agentId: OWNER_MEMORY_AGENT_ID,
      getSessionTaint: () => toolInfra.state.session.taint,
      isOwnerSession: () => isOwnerTurnRef.value,
    },
    isOwnerTurnRef,
    messageStore: coreInfra.messageStore,
    lineageStore: coreInfra.lineageStore,
    storage: coreInfra.storage,
    ownerId: "owner",
  });
}

/** Start the Tidepool host and wire tool references + topic handlers. */
export async function launchTidepoolService(
  toolInfra: ToolInfraResult,
  chatSession: ReturnType<typeof createChatSession>,
  isTidepoolCallRef: { value: boolean },
  notificationService: CoreInfraResult["notificationService"],
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  coordinatorState?: SentinelCoordinatorLookup,
  port?: number,
) {
  const tidepoolChatSession = wrapChatSessionForTidepool(
    chatSession,
    isTidepoolCallRef,
    toolInfra.state,
    toolInfra.cliSecretPrompt,
    toolInfra.cliCredentialPrompt,
    toolInfra.cliConfirmPrompt,
  );
  const canvasStls = createCanvasStlStore(join(bootstrap.baseDir, "canvas-stl"));
  try {
    await canvasStls.collectOrphans(coreInfra.storage, async () => {
      const chats = namedConversations(bootstrap.baseDir).list(Number.MAX_SAFE_INTEGER, 0, true);
      const liveContexts = new Set<string>();
      for (const chat of chats) {
        const context = await readNamedConversationContext(coreInfra.storage, chat.id);
        liveContexts.add(context.contextId);
      }
      return liveContexts;
    });
  } catch (err) {
    bootstrap.log.warn("Canvas STL cleanup deferred until next startup", { err });
  }
  const tidepoolHost = await startTidepoolHost(
    tidepoolChatSession,
    notificationService,
    bootstrap.log,
    port,
    coreInfra.storage,
    canvasStls,
    (host) => registerTidepoolChats({
      configPath: resolveConfigPath(bootstrap.baseDir),
      onModelChanged: () => {
        const event = { type: "model_status", provider: chatSession.providerName, model: chatSession.modelName } as const;
        coreInfra.gatewayServerRef.value?.broadcastChatEvent(event);
        host.broadcastChatEvent(event);
      },
      sentinelChat: tidepoolChatSession,
      ownerChat: tidepoolChatSession,
      storage: coreInfra.storage,
      host,
      canvasStls,
      baseDir: bootstrap.baseDir,
      factory: coreInfra.factory,
      messages: coreInfra.messageStore,
      registry: toolInfra.registry,
      allowlists: bootstrap.config.models.live_route_allowlists,
      hookRunner: toolInfra.hookRunner,
      mainModel: () => {
        const { providerName, modelName } = chatSession;
        return providerName === "triggerfish" && modelName === "auto"
          ? providerName
          : `${providerName}/${modelName}`;
      },
    }),
  );
  toolInfra.tidepoolToolsRef.value = createTidePoolTools(
    tidepoolHost,
    null,
    async (filename) => {
      const endpoint = authenticatedChatEndpoint();
      const context = chatSession.ownerContextId?.();
      const saved = await canvasStls.save(
        endpoint ? chatSession.workspacePath : null,
        filename,
      );
      return endpoint === authenticatedChatEndpoint() &&
          context === chatSession.ownerContextId?.()
        ? saved
        : { ok: false, error: "Chat closed." };
    },
  );
  toolInfra.mcpBroadcastRefs.tidepoolHost = tidepoolHost;
  registerTidepoolProjects(tidepoolHost, {
    storage: coreInfra.storage,
    baseDir: bootstrap.baseDir,
    ownerContextId: () => chatSession.ownerContextId?.(),
    messages: coreInfra.messageStore,
  });

  registerTidepoolTopicHandlers(
    tidepoolHost,
    toolInfra,
    bootstrap,
    coreInfra,
    coordinatorState,
    chatSession.readSentinelDiscoverySource,
    chatSession.readSentinelTrafficDownloadPage,
    chatSession.readSentinelWorkerNarrative,
    chatSession.runSavedWorkflow,
    chatSession.readSentinelCaseEvidence,
    chatSession,
  );
  const management = chatSession.runTidepoolManagement;
  if (management) {
    tidepoolHost.registerTopicHandler(
      "management",
      createTidepoolManagementHandler(
        (call, signal, sendEvent) =>
          management(call, signal, async (execute) => {
            if (!managementUsesConfirmation(call)) return await execute();
            let nonce: string | undefined;
            const confirm = chatSession.createTidepoolConfirmPrompt((event) => {
              if (event.type === "confirm_prompt") nonce = event.nonce;
              sendEvent(event);
            });
            const cancel = () => {
              if (nonce) chatSession.handleConfirmPromptResponse(nonce, false);
            };
            const prompt = (message: string) =>
              signal.aborted ? Promise.resolve(false) : confirm(message);
            signal.addEventListener("abort", cancel, { once: true });
            try {
              return await withManagementConfirmation(prompt, execute);
            } finally {
              cancel();
              signal.removeEventListener("abort", cancel);
            }
          }),
        chatSession.approvalInbox,
        chatSession.readTidepoolToolCatalog,
        bootstrap.baseDir,
      ),
    );
  }

  return tidepoolHost;
}

/** Start the Gateway WebSocket service. */
export async function launchGatewayService(
  toolInfra: ToolInfraResult,
  chatSession: ReturnType<typeof createChatSession>,
  coreInfra: CoreInfraResult,
  log: BootstrapResult["log"],
) {
  const gatewayChatSession = wrapChatSessionForGateway(
    chatSession,
    toolInfra.state,
    toolInfra.cliSecretPrompt,
    toolInfra.cliCredentialPrompt,
    toolInfra.cliConfirmPrompt,
  );
  const server = await startGatewayServer(
    gatewayChatSession,
    coreInfra.schedulerService,
    coreInfra.enhancedSessionManager,
    coreInfra.notificationService,
    log,
  );
  toolInfra.mcpBroadcastRefs.gatewayServer = server;
  return server;
}

/** Start Tidepool and Gateway servers, returning handles for shutdown. */
export async function startNetworkServices(
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
  chatSession: ReturnType<typeof createChatSession>,
  isTidepoolCallRef: { value: boolean },
  coordinatorState?: SentinelCoordinatorLookup,
) {
  const tidepoolHost = await launchTidepoolService(
    toolInfra,
    chatSession,
    isTidepoolCallRef,
    coreInfra.notificationService,
    bootstrap,
    coreInfra,
    coordinatorState,
  );
  const server = await launchGatewayService(
    toolInfra,
    chatSession,
    coreInfra,
    bootstrap.log,
  );
  // Populate deferred refs so onTriggerOutput can broadcast to all surfaces
  coreInfra.gatewayServerRef.value = server;
  coreInfra.tidepoolHostRef.value = tidepoolHost;
  return { tidepoolHost, server };
}

/** Log scheduler start status and trigger interval. */
function logSchedulerStart(
  schedulerService: ReturnType<typeof createSchedulerService>,
  schedulerConfig: ReturnType<typeof buildSchedulerConfig>,
  log: ReturnType<typeof createLogger>,
): void {
  schedulerService.start();
  log.info("Scheduler started");
  if (schedulerConfig.trigger.enabled) {
    log.info(`Trigger: every ${schedulerConfig.trigger.intervalMinutes}m`);
  }
  log.info("Triggerfish is running!");
}

/** Assemble shutdown dependency bag from service handles. */
export function assembleShutdownDeps(
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
  log: ReturnType<typeof createLogger>,
  signalDaemonState: Awaited<ReturnType<typeof wireMessageChannels>>,
  server: Awaited<ReturnType<typeof startGatewayServer>>,
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
): ShutdownDeps {
  return {
    signalDaemonState,
    schedulerService: coreInfra.schedulerService,
    stopCodingJobs: () => stopCodingJobs(coreInfra.storage),
    server,
    tidepoolHost,
    memoryDb: toolInfra.memoryDb,
    storage: coreInfra.storage,
    log,
  };
}

/** Build chat session and start Tidepool + Gateway servers. */
export async function startServicesAndChannels(
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
): Promise<ShutdownDeps> {
  const isTidepoolCallRef = { value: false };
  const isOwnerTurnRef = { value: true };
  const caseManagerRef: {
    current?: ReturnType<typeof startSentinelCaseManager>;
  } = {};
  const goalWorkflowMonitor: { stop?: () => void } = {};
  const chatSession = buildMainChatSession(
    bootstrap,
    coreInfra,
    toolInfra,
    isTidepoolCallRef,
    isOwnerTurnRef,
    () => caseManagerRef.current?.refresh(),
    goalWorkflowMonitor,
  );
  bootstrap.log.info("Main session created");
  toolInfra.mcpBroadcastRefs.chatSession = chatSession;

  const configuredAdmissionLimit = bootstrap.config.sentinel
    ?.assessment_concurrency;
  const releaseCaseAdmission = configuredAdmissionLimit !== undefined
    ? bindSentinelCaseAdmission(
      bootstrap.baseDir,
      (id, generation) =>
        caseManagerRef.current?.isAdmitted(id, generation) === true,
    )
    : undefined;
  const { tidepoolHost, server } = await startNetworkServices(
    bootstrap,
    coreInfra,
    toolInfra,
    chatSession,
    isTidepoolCallRef,
    (id) => caseManagerRef.current?.coordinatorState(id),
  ).catch((error) => {
    goalWorkflowMonitor.stop?.();
    releaseCaseAdmission?.();
    throw error;
  });
  const signalDaemonState = await wireMessageChannels(
    bootstrap.config,
    chatSession,
    coreInfra.notificationService,
    toolInfra.channelAdapters,
  );
  logSchedulerStart(
    coreInfra.schedulerService,
    coreInfra.schedulerConfig,
    bootstrap.log,
  );
  const shutdown = assembleShutdownDeps(
    coreInfra,
    toolInfra,
    bootstrap.log,
    signalDaemonState,
    server,
    tidepoolHost,
  );
  const topologySync = startSentinelTopologySync(
    bootstrap.baseDir,
    () =>
      bootstrap.log.warn(
        "Sentinel could not refresh a shared topology overlay",
      ),
  );
  const snapshotPath = sentinelSnapshotPath(bootstrap.baseDir);
  const webContainmentConfigured =
    bootstrap.config.web?.domains?.sentinel_containment === true;
  type AssessmentState = NonNullable<ReturnType<typeof readSentinelAssessment>>;
  const liveWorkflowReader = configuredSentinelWorkflowReader(
    bootstrap.config,
    bootstrap.baseDir,
    createKeychain,
  );
  const repositoryVisibilityReader =
    configuredSentinelRepositoryVisibilityReader(
      bootstrap.config,
      bootstrap.baseDir,
      createKeychain,
    );
  const authorizeSentinelExecutionEvidence =
    buildExecutionTracePayloadAuthorizer(
      bootstrap.config,
      toolInfra.mainKeychain,
    );
  const modelRouting = sentinelAssessmentModelRouting(
    toolInfra.registry,
    bootstrap.config.sentinel?.model_profile_allowlists,
  );
  const workerFactory = bootstrap.config.sentinel?.allow_model_access === true
    ? (casePath: string) =>
    (
      state: AssessmentState,
      assignedTaskId?: string,
      assignedTaskLeaseToken?: string,
      role?: "planner" | "reporter" | "recheck",
    ) => {
      const routing = modelRouting.workerOptions(
        state.plan.modelProfile,
        state.plan.runId
          ? {
            path: casePath,
            runId: state.plan.runId,
            revision: state.revision,
            role: role ?? "worker",
          }
          : undefined,
      );
      const caseId = locateSentinelCase(casePath)?.caseId;
      const runId = state.plan.runId;
      const scope = caseId && runId &&
          (role === "planner" || (assignedTaskId && assignedTaskLeaseToken))
        ? {
          caseId,
          runId,
          revision: state.revision,
          assignmentId: assignedTaskId,
        }
        : undefined;
      return createSentinelSubagent({
        ...routing,
        ...(scope &&
          {
            providerRegistry: bindModelCallScope(
              routing.providerRegistry,
              scope,
            ),
          }),
        hookRunner: toolInfra.hookRunner,
        pluginRegistry: toolInfra.pluginRegistry,
        snapshotPath: casePath,
        sharedInventoryBaseDir: bootstrap.baseDir,
        authorizeExecutionTracePayload: authorizeSentinelExecutionEvidence,
        plannerExecutionEvidenceRunId: role === "planner"
          ? state.plan.runId
          : undefined,
        snapshotOverride: state.result?.sharedGraph.snapshot,
        assessmentRevision: state.revision,
        assignedTaskId,
        assignedTaskLeaseToken,
        submitAssetDiscovery: assignedTaskId && assignedTaskLeaseToken
          ? ({ evidenceRevision, task, claim, requestId, signal }) =>
            Promise.resolve(
              signal.aborted || task.id !== assignedTaskId
                ? undefined
                : submitSentinelAssetDiscovery(
                  casePath,
                  {
                    taskId: assignedTaskId,
                    token: assignedTaskLeaseToken,
                    evidenceRevision,
                  },
                  claim,
                  requestId,
                ),
            )
          : undefined,
        readSharedAssetDiscoveries: assignedTaskId && assignedTaskLeaseToken
          ? ({ evidenceRevision, task, id, signal, after }) =>
            task.id === assignedTaskId
              ? readSentinelSharedAssetDiscoveries(
                casePath,
                {
                  taskId: assignedTaskId,
                  token: assignedTaskLeaseToken,
                  evidenceRevision,
                },
                id,
                signal,
                after,
              )
              : Promise.resolve([])
          : undefined,
        readRetainedWorkflow: liveWorkflowReader,
        readRepositoryVisibility: repositoryVisibilityReader,
        futureWorkflowScopes: bootstrap.config.sentinel?.github_workflow_reads,
        readLiveWorkflowStatus:
          liveWorkflowReader && assignedTaskId && assignedTaskLeaseToken
            ? ({ task, evidenceRevision, signal, authorize, resumeOnly }) => {
              const caseId = locateSentinelCase(casePath)?.caseId;
              if (
                !caseId || !task.nodeId || task.id !== assignedTaskId
              ) return Promise.resolve(undefined);
              const withStore = <T>(
                read: (
                  store: ReturnType<typeof openSentinelAdaptiveStore>,
                ) => T,
              ) => {
                const store = openSentinelAdaptiveStore(
                  join(dirname(casePath), "sentinel-adaptive.db"),
                );
                try {
                  return read(store);
                } finally {
                  store.close();
                }
              };
              return liveWorkflowReader({
                caseId,
                assetId: task.nodeId,
                evidenceRevision,
                signal,
                authorize,
                resumeOnly,
                loadSaved: () =>
                  withStore((store) =>
                    store.readLeasedGitHubWorkflowResult(
                      task.revision,
                      task.id,
                      assignedTaskLeaseToken,
                      evidenceRevision,
                    )
                  ),
                saveResult: (receipt) =>
                  withStore((store) =>
                    store.recordLeasedGitHubWorkflowResult(
                      task.revision,
                      task.id,
                      assignedTaskLeaseToken,
                      evidenceRevision,
                      receipt,
                    )
                  ),
                isCurrent: () =>
                  !!readAssignedSentinelModelReview(
                    casePath,
                    evidenceRevision,
                    assignedTaskId,
                    assignedTaskLeaseToken,
                  ),
              });
            }
            : undefined,
        onUsage(usage) {
          try {
            recordSentinelModelUsage(casePath, state.revision, usage);
          } catch {
            bootstrap.log.warn("Sentinel model usage could not be recorded");
          }
        },
        outputLanguage: bootstrap.config.sentinel?.output_language,
        readOutputLanguage: () =>
          readSentinelModelSettings(casePath)?.outputLanguage,
        webContainmentConfigured,
      });
    }
    : undefined;
  const reserveModelWorker = createSentinelWorkerPool(
    bootstrap.config.sentinel?.model_worker_limit ?? 2,
  );
  const reserveMainWorker = () => reserveModelWorker(snapshotPath);
  const createWorker = workerFactory?.(snapshotPath);
  const modelPlanner = createWorker
    ? createSentinelModelPlanner(
      snapshotPath,
      createWorker,
      reserveMainWorker,
      Date.now,
      webContainmentConfigured,
      bootstrap.config.sentinel?.planner_heartbeat_seconds,
    )
    : undefined;
  const stopMainAdaptive = () => {
    reserveModelWorker.cancelWait(snapshotPath);
    modelPlanner?.stop();
  };
  const notifyIncidentIncrease =
    bootstrap.config.sentinel?.notify_incident_increases === true
      ? (caseId: string) => async (revision: number) => {
        let outcome: "delivered" | "queued" | undefined;
        await coreInfra.notificationService.deliver({
          userId: "owner" as UserId,
          classification: "INTERNAL",
          priority: "normal",
          sentinelReceipt: { caseId, revision },
          onImmediateOutcome: (state) => outcome = state,
          message:
            "Sentinel detected an increase in incident candidates. Review the assessment in Tidepool.",
        });
        return outcome;
      }
      : undefined;
  const notifyManagedIncidentIncrease = notifyIncidentIncrease
    ? createSentinelIncidentDelivery(
      bootstrap.baseDir,
      configuredNotificationChannels(bootstrap, coreInfra, toolInfra),
      toolInfra.hookRunner,
    )
    : undefined;
  const notifyManagedFindings = createSentinelFindingDelivery(
    bootstrap.baseDir,
    configuredNotificationChannels(bootstrap, coreInfra, toolInfra),
    toolInfra.hookRunner,
  );
  const sentinelAssessment = startSentinelAssessmentCoordinator({
    snapshotPath,
    webContainmentConfigured,
    notifyIncidentIncrease: notifyIncidentIncrease?.("main"),
    notifyManagedIncidentIncrease,
    notifyManagedFindings,
    advanceAdaptive(state) {
      advanceAdaptiveSentinel(snapshotPath, state);
      modelPlanner?.advance(state);
    },
    createWorker,
    reserveWorker: reserveMainWorker,
    stopAdaptive: stopMainAdaptive,
    onError() {
      bootstrap.log.warn(
        "Sentinel assessment could not complete a refresh or review",
      );
    },
  });
  const caseManager = startSentinelCaseManager(
    bootstrap.baseDir,
    (casePath, caseId) => {
      const reserveCaseWorker = () => {
        if (caseManagerRef.current?.mayStartWork(caseId) !== false) {
          return reserveModelWorker(casePath);
        }
        reserveModelWorker.cancelWait(casePath);
      };
      const createCaseWorker = workerFactory?.(casePath);
      const planner = createCaseWorker
        ? createSentinelModelPlanner(
          casePath,
          createCaseWorker,
          reserveCaseWorker,
          Date.now,
          webContainmentConfigured,
          bootstrap.config.sentinel?.planner_heartbeat_seconds,
        )
        : undefined;
      const stopCaseAdaptive = () => {
        reserveModelWorker.cancelWait(casePath);
        planner?.stop();
      };
      const coordinator = startSentinelAssessmentCoordinator({
        snapshotPath: casePath,
        webContainmentConfigured,
        notifyIncidentIncrease: notifyIncidentIncrease?.(caseId),
        notifyManagedIncidentIncrease,
        notifyManagedFindings,
        advanceAdaptive(state) {
          advanceAdaptiveSentinel(casePath, state);
          planner?.advance(state);
        },
        createWorker: createCaseWorker,
        reserveWorker: reserveCaseWorker,
        stopAdaptive: stopCaseAdaptive,
        onError() {
          bootstrap.log.warn("Named Sentinel assessment could not refresh");
        },
      });
      return {
        canYield: () =>
          !planner?.hasInFlightWork() && !coordinator.hasInFlightWork(),
        stop() {
          stopCaseAdaptive();
          coordinator.stop();
        },
      };
    },
    {
      concurrency: configuredAdmissionLimit,
      readConcurrency: configuredAdmissionLimit !== undefined
        ? () =>
          readSentinelAdmissionSettings(
            bootstrap.baseDir,
            configuredAdmissionLimit,
          ).effectiveLimit
        : undefined,
      isActiveCase: needsSentinelAssessmentCoordinator,
      ...(workerFactory &&
        { hasCompletedCaseWork: hasSentinelCompletedFindingWork }),
    },
  );
  caseManagerRef.current = caseManager;
  return {
    ...shutdown,
    sentinelAssessment: {
      stop() {
        topologySync.stop();
        goalWorkflowMonitor.stop?.();
        caseManager.stop();
        stopMainAdaptive();
        sentinelAssessment.stop();
      },
      releaseAdmission: releaseCaseAdmission,
    },
  };
}
