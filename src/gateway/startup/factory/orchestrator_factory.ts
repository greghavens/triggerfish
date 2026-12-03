import { pinSubagentModel } from "../../../agent/providers/subagent_model.ts";
import { delegatedSubagentIdentity } from "./delegated_agent_recovery.ts";
import { withReviewedAgentModel } from "../../../agent/providers/reviewed_agent_model.ts";
import { isCustomToolName } from "../../../core/custom_tool_intent.ts";
import { createCustomToolBindings } from "../../custom_tool_bindings.ts";
import { buildManagedDelegatedObservationGrant } from "./managed_delegated_observation_grant.ts";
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
/**
 * Orchestrator factory for scheduler, trigger, and subagent sessions.
 *
 * Creates a fresh workspace, session, and orchestrator per call,
 * capturing shared infrastructure (provider registry, policy engine,
 * hook runner, tool definitions) for execution isolation.
 * @module
 */

import { join } from "@std/path";
import type { TriggerFishConfig } from "../../../core/config.ts";
import { sentinelLocalObservationKind } from "../../../core/config_types.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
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
import type { OrchestratorConfig } from "../../../agent/orchestrator/orchestrator_config.ts";
import { createSavedSourceAuthorization } from "../../../agent/dispatch/saved_source_authorization.ts";
import { createWorkspace } from "../../../exec/workspace.ts";
import type { ToolFloorRegistry } from "../../../core/security/tool_floors.ts";
import { TRIGGER_SESSION_SYSTEM_PROMPT } from "../../tools/trigger/trigger_tools.ts";
import {
  buildWorkspacePrompt,
  resolveWorkspacePathForTaint,
} from "../tools/tool_executor.ts";
import type { EnhancedSessionManager } from "../../sessions.ts";
import type { CronManager } from "../../../scheduler/cron/parser.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import { createMessageStore } from "../../../core/conversation/mod.ts";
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
import {
  buildDelegatedGoalCompletion,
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
  fsDefault?: ClassificationLevel,
  schedulerToolFloorRegistry?: ToolFloorRegistry,
  serviceAvailability?: ServiceAvailability,
  scheduledGoals?: SchedulerGoalController,
): OrchestratorFactory {
  const infra = initializeFactoryInfra(config, baseDir);
  const diagnostics = createCustomToolBindings(baseDir);
  const delegatedGoals = buildDelegatedGoalCompletion(
    baseDir,
    config.delegated_goal_completion,
    storage ? createMessageStore(storage) : undefined,
    config.delegated_goal_completion?.length
      ? buildManagedDelegatedObservationGrant(
        config,
        baseDir,
        storage,
        buildExecutionTracePayloadAuthorizer(config, infra.keychain),
        configuredSentinelWorkflowReader(config, baseDir, () => infra.keychain),
      )
      : undefined,
  );
  const skillState = { discovered: false, prompt: "" };
  let cachedAvailability: ServiceAvailability | undefined = serviceAvailability;

  return {
    ...(delegatedGoals && {
      runDelegatedGoalCommand: delegatedGoals.runCommand,
    }),
    async create(channelId: string, options?: OrchestratorCreateOptions) {
      await discoverSkillsOnce(infra.skillLoader, skillState);
      if (!cachedAvailability) {
        cachedAvailability = await detectServiceAvailability(
          config,
          infra.keychain,
        );
      }

      const isTrigger = options?.isTrigger ?? false;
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
        config.models.subagent_allowlists,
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
      const ceiling = options?.ceiling ?? null;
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
        config.sentinel,
        options,
      );
      const teamObservation = options?.teamObservation;
      if (teamObservation && !observationGrant) {
        throw new Error("Invalid trusted team observation grant");
      }
      const teamChecklistRunId = options?.delegatedKind === "team"
        ? options.executionChecklistRunId
        : undefined;
      const agentId = teamChecklistRunId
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
      if (!options?.workspace) {
        await symlinkSpineToWorkspace(infra.spinePath, workspace.path);
      }

      let session = recoverySessionId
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
      const githubExecutor = await buildSchedulerGitHubExecutor({
        keychain: infra.keychain,
        config,
        sessionTaint: session.taint,
        sourceSessionId: session.id,
        workspacePath: workspace.path,
      });

      const skillContextTracker = createSkillContextTracker();

      // An isolated delivery has its own durable turn journal and scratch space.
      // Do not copy its messages into the member's shared session history.
      const factoryMessageStore =
        storage && !teamObservation && !teamChecklistRunId
          ? createMessageStore(storage)
          : undefined;
      const factoryLineageStore =
        storage && !teamObservation && !teamChecklistRunId
          ? createLineageStore(storage)
          : undefined;

      const localObservation = observationGrant &&
        sentinelLocalObservationKind(observationGrant.observation_id);
      const authorizeObservation = observationGrant
        ? buildExecutionTracePayloadAuthorizer(config, infra.keychain)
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
                config,
                baseDir,
                () => infra.keychain,
              )
              : undefined,
          )
          : undefined;
      const toolExecutor = assembleSchedulerToolExecutor({
        infra,
        session,
        workspace,
        cronManager,
        storage,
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
        memoryAgentId: isTrigger ? OWNER_MEMORY_AGENT_ID : undefined,
        lineageStore: factoryLineageStore,
      });

      const delegated = options?.delegatedKind !== undefined;
      const scheduledGoalSource = options?.scheduledGoalSource;
      const configureScheduledGoal = !delegated && !recoverySessionId &&
        factoryMessageStore && scheduledGoalSource &&
        scheduledGoals?.supportsReport(scheduledGoalSource);
      const recoveredScheduledGoal = !delegated && recoverySessionId &&
          options.scheduledGoalRecovery &&
          (localObservation ||
            config.agent_recovery?.github_repositories?.length) &&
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
            config.agent_recovery?.github_repositories?.length) &&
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
      const baseProfileName = delegated
        ? "subagent"
        : isTrigger
        ? "triggerSession"
        : "cronJob";
      const toolProfile = filterProfileByAvailability(
        TOOL_PROFILES[baseProfileName],
        cachedAvailability,
      );

      const tools = [
        ...resolveToolsForProfile(toolProfile),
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
      const scopedToolExecutor: typeof toolExecutor = (
        name,
        input,
        context,
      ) => {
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
        providerRegistry: subagentRegistry ??
          (eventRecipient?.profile
            ? withReviewedAgentModel(
              infra.registry,
              () => eventRecipient.isCurrent() ? eventRecipient.profile : null,
              config.models.live_route_allowlists,
            )
            : infra.registry),
        spinePath: infra.spinePath,
        maxIterations: options?.maxIterations,
        maxToolResponseChars: isTrigger ? 8_000 : undefined,
        tools,
        ...(diagnosticRecipient && { getExtraTools: diagnosticDefinitions }),
        toolExecutor: scopedToolExecutor,
        messageStore: factoryMessageStore,
        lineageStore: factoryLineageStore,
        systemPromptSections: [
          TOOL_BEHAVIOR_PROMPT,
          ...resolvePromptsForProfile(toolProfile),
          ...(!eventRecipient && skillState.prompt ? [skillState.prompt] : []),
          ...(options?.systemPromptSections ?? []),
          ...(isTrigger ? [TRIGGER_SESSION_SYSTEM_PROMPT] : []),
        ],
        getExtraSystemPromptSections: () => [
          buildWorkspacePrompt(session.taint, workspacePaths),
        ],
        visionProvider: infra.visionProvider,
        toolClassifications: readObservation
          ? new Map([...infra.toolClassifications ?? [], [
            scheduledObservationTool.name,
            "INTERNAL" as const,
          ]])
          : infra.toolClassifications,
        integrationClassifications: infra.integrationClassifications,
        classifyGitHubRepo: infra.classifyGitHubRepo,
        getSessionTaint: () => session.taint,
        escalateTaint: (level: ClassificationLevel, reason: string) => {
          session = updateTaint(session, level, reason);
        },
        pathClassifier: buildSchedulerPathClassifier(
          fsPathMap,
          fsDefault,
          workspace,
          {
            resolveCwd: () =>
              resolveWorkspacePathForTaint(session.taint, workspacePaths),
          },
        ),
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
        // Any session created with a ceiling is a non-owner machine session:
        // the ceiling is an enforced read/tool gate, not just an output gate.
        ...(isTrigger || ceiling !== null
          ? {
            isTriggerSession: () => true,
            getNonOwnerCeiling: () => ceiling,
          }
          : {}),
      };
      const orchestrator = createOrchestrator(orchestratorConfig);

      return {
        orchestrator: options?.delegatedKind && delegatedGoals
          ? delegatedGoals.wrap(orchestrator, options.delegatedKind, session.id)
          : configureScheduledGoal
          ? scheduledGoals!.wrap(orchestrator, scheduledGoalSource!, session.id)
          : orchestrator,
        session,
        toolExecutor: delegated ? scopedToolExecutor : toolExecutor,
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
