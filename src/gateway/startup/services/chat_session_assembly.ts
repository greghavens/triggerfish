/**
 * Chat session lifecycle callbacks and assembly.
 *
 * Builds the main chat session with session lifecycle callbacks
 * (taint escalation, reset, bumpers) and orchestrator config.
 *
 * @module
 */

import { configuredReplyReviewer } from "../../../plugin/reply_review.ts";
import { decodePluginToolName } from "../../../plugin/mod.ts";
import { authenticatedChatEndpoint } from "../../../core/owner_socket.ts";
import { publishMeshToCanvas } from "./tidepool_chat_canvas.ts";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import { createSession, updateTaint } from "../../../core/types/session.ts";
import type { ChannelId, UserId } from "../../../core/types/session.ts";
import {
  BUMPER_BLOCK_MESSAGE,
  toggleBumpers,
  wouldBumpersBlock,
} from "../../../core/session/bumpers.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { createLogger } from "../../../core/logger/mod.ts";
import type { createAutoLaunchBrowserExecutor } from "../../../tools/browser/mod.ts";
import { createChatSession } from "../../chat.ts";
import {
  resolveToolsForProfile,
} from "../../tools/agent_tools.ts";
import {
  buildUnconfiguredServicesPrompt,
  filterProfileByAvailability,
  listAvailableServiceGroups,
  NO_SERVICES_AVAILABLE,
  TOOL_PROFILES,
} from "../../tools/defs/tool_profiles.ts";
import { createChatToolPrompt } from "../../tools/defs/tool_profile_defs.ts";
import { TOOL_BEHAVIOR_PROMPT } from "../../../agent/orchestrator/tool_behavior_prompt.ts";
import {
  buildExtraSystemPromptGetter,
  buildExtraToolsGetter,
} from "../tools/tool_executor.ts";
import type { MainSessionState } from "../tools/tool_executor.ts";
import { persistSessionRecord } from "../tools/tool_infra_session.ts";

/** Build session lifecycle callbacks (escalate, reset, bumpers). */
export function buildSessionLifecycleCallbacks(
  state: MainSessionState,
  browserHandle: ReturnType<typeof createAutoLaunchBrowserExecutor>,
  log: ReturnType<typeof createLogger>,
  opts?: { readonly storage?: StorageProvider; readonly ownerId?: string },
) {
  return {
    getSessionTaint: () => state.session.taint,
    escalateTaint: (level: ClassificationLevel, reason: string) => {
      state.session = updateTaint(state.session, level, reason);
    },
    resetSession: () => {
      state.session = createSession({
        userId: "owner" as UserId,
        channelId: "daemon" as ChannelId,
      });
      if (opts?.storage) {
        persistSessionRecord(opts.storage, state.session.id as string)
          .catch((err: unknown) => {
            log.error("Main session ID persistence failed after reset", {
              operation: "resetSession",
              err,
            });
          });
      }
      browserHandle.close().catch((err: unknown) => {
        log.debug("Browser close failed during session reset", {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    checkBumpersBlock: (level: ClassificationLevel): string | null => {
      if (wouldBumpersBlock(state.session, level)) {
        log.warn("Bumpers blocked taint escalation", {
          operation: "checkBumpersBlock",
          currentTaint: state.session.taint,
          requestedLevel: level,
        });
        return BUMPER_BLOCK_MESSAGE;
      }
      return null;
    },
    toggleSessionBumpers: (): boolean => {
      state.session = toggleBumpers(state.session);
      log.warn("Bumpers toggled", {
        operation: "toggleSessionBumpers",
        bumpersEnabled: state.session.bumpersEnabled,
      });
      if (opts?.storage && opts?.ownerId) {
        const key = `prefs:${opts.ownerId}:bumpers_default`;
        const value = JSON.stringify(state.session.bumpersEnabled);
        opts.storage.set(key, value).catch((err: unknown) => {
          log.error("Bumper preference persistence failed", {
            operation: "toggleSessionBumpers",
            err,
          });
        });
      }
      return state.session.bumpersEnabled;
    },
    getBumpersEnabled: () => state.session.bumpersEnabled,
  };
}

/** Shared deps shape for assembleChatSession. */
export type { ChatSessionDeps } from "./chat_session.ts";

/** Build the dynamic getter and prompt options for the chat session. */
export function buildChatSessionDynamicOptions(
  deps: import("./chat_session.ts").ChatSessionDeps,
) {
  const registry = deps.pluginRegistry;
  const extraTools = buildExtraToolsGetter(
    deps.mcpWiring,
    deps.isTidepoolCallRef,
    deps.tidepoolToolsRef,
  );
  const extraPrompts = buildExtraSystemPromptGetter(
    deps.mcpWiring,
    deps.isTidepoolCallRef,
    () => deps.state.session.taint,
    deps.workspacePaths,
    deps.personaOptions,
    () => deps.state.session.bumpersEnabled,
  );
  const owner = () => deps.isOwnerTurnRef?.value !== false;
  return {
    getExtraTools: () => [
      ...extraTools(),
      ...(owner() ? registry?.getToolDefinitions() ?? [] : []),
      // Service-gated tools follow the live availability (config reloads).
      ...resolveToolsForProfile(
        listAvailableServiceGroups(TOOL_PROFILES.cli, deps.serviceAvailability),
      ),
    ],
    getExtraSystemPromptSections: async () => {
      const unconfigured = buildUnconfiguredServicesPrompt(
        deps.serviceAvailability,
      );
      return [
        ...await extraPrompts(),
        ...(owner() ? registry?.getSystemPrompts() ?? [] : []),
        ...(unconfigured ? [unconfigured] : []),
      ];
    },
    configureToolCall(name: string, args: Record<string, unknown>) {
      if (!registry) return;
      const decoded = decodePluginToolName(name, registry.getPluginNames());
      if (!decoded) return;
      const plugin = registry.getPlugin(decoded.pluginName);
      return {
        args,
        isCurrent: () =>
          owner() && registry.getPlugin(decoded.pluginName) === plugin,
      };
    },
    getOfferedToolPrompt: createChatToolPrompt(TOOL_PROFILES.cli),
    systemPromptSections: [
      TOOL_BEHAVIOR_PROMPT,
      deps.skillsPrompt,
      deps.triggersPrompt,
    ],
    replyReviewer: () => configuredReplyReviewer(deps.config.plugins?.["jev-no-bullshit"]),
    getEnableStreaming: () => {
      const preference = deps.config.models.streaming;
      return preference === undefined ? undefined : preference === true;
    },
    debug: deps.config.debug === true ||
      Deno.env.get("TRIGGERFISH_DEBUG") === "1",
    getDebug: () =>
      deps.config.debug === true || Deno.env.get("TRIGGERFISH_DEBUG") === "1",
  };
}

/** The accepted `sentinel` section of the chat session's gateway. */
function sentinelSettings(
  deps: import("./chat_session.ts").ChatSessionDeps,
) {
  return deps.readSentinelSettings
    ? deps.readSentinelSettings()
    : deps.config.sentinel;
}

/** Create the main chat session with all orchestrator config. */
export function assembleChatSession(
  deps: import("./chat_session.ts").ChatSessionDeps,
) {
  const lifecycle = buildSessionLifecycleCallbacks(
    deps.state,
    deps.browserHandle,
    deps.log,
    { storage: deps.storage, ownerId: deps.ownerId },
  );
  const filteredProfile = filterProfileByAvailability(
    TOOL_PROFILES.cli,
    NO_SERVICES_AVAILABLE,
  );
  return createChatSession({
    executeCodingAction: deps.executeCodingAction,
    operatorRunExecutor: deps.operatorRunExecutor,
    customToolsBaseDir: deps.customToolsBaseDir,
    reloadModels: deps.reloadModels,
    enableOwnerContextCompaction: deps.enableOwnerContextCompaction,
    sideQuestionTracePath: deps.sideQuestionTracePath,
    ownerRecoveryTracePath: deps.ownerRecoveryTracePath,
    resolveSideQuestionSession: deps.resolveSideQuestionSession,
    recoverAgentTurn: deps.recoverAgentTurn,
    runSubagentRecoveryCommand: deps.runSubagentRecoveryCommand,
    runTeamRecoveryCommand: deps.runTeamRecoveryCommand,
    goalCompletionPath: deps.goalCompletionPath,
    runManagedGoalCommand: deps.runManagedGoalCommand,
    runTorCommand: deps.runTorCommand,
    sentinelSnapshotPath: deps.sentinelSnapshotPath,
    sentinelSharedInventoryBaseDir: deps.sentinelSharedInventoryBaseDir,
    resolveSentinelChatCase: deps.resolveSentinelChatCase,
    get sentinelWebContainmentConfigured() {
      return deps.config.web?.domains?.sentinel_containment === true;
    },
    // Sentinel settings are getters: each new Sentinel agent reads the
    // accepted section, so a reload applies without a restart.
    get allowSentinelModelAccess() {
      return sentinelSettings(deps)?.allow_model_access === true;
    },
    get sentinelModelProfileAllowlists() {
      return sentinelSettings(deps)?.model_profile_allowlists;
    },
    liveModelRouteAllowlists: () => deps.config.models.live_route_allowlists,
    agentModelProfileAllowlists: () => deps.config.models.live_route_allowlists,
    get sentinelOutputLanguage() {
      return sentinelSettings(deps)?.output_language;
    },
    hookRunner: deps.hookRunner,
    providerRegistry: deps.registry,
    getGenerationConnections: () => deps.config.models,
    publishGeneratedMesh: (data, current) =>
      publishMeshToCanvas(data, (name, input) => {
        if (!current() || !deps.isTidepoolCallRef.value ||
          !authenticatedChatEndpoint()) {
          return Promise.resolve("Canvas output unavailable.");
        }
        return deps.toolExecutor(name, input);
      }),
    providerConfigPath: deps.customToolsBaseDir
      ? resolveConfigPath(deps.customToolsBaseDir)
      : undefined,
    spinePath: deps.spinePath,
    tools: resolveToolsForProfile(filteredProfile),
    ...buildChatSessionDynamicOptions(deps),
    toolExecutor: deps.toolExecutor,
    secretStore: deps.mainKeychain,
    session: deps.state.session,
    getSession: () => deps.state.session,
    visionProvider: deps.visionProvider,
    getVisionProvider: deps.getVisionProvider,
    toolClassifications: deps.toolClassifications,
    integrationClassifications: deps.integrationClassifications,
    classifyGitHubRepo: deps.classifyGitHubRepo,
    ...lifecycle,
    pairingService: deps.pairingService,
    pathClassifier: deps.pathClassifier,
    domainClassifier: deps.domainClassifier,
    toolFloorRegistry: deps.toolFloorRegistry,
    get primaryModelName() {
      return deps.config.models.primary.model;
    },
    getActiveSkillContext: deps.getActiveSkillContext,
    triggerStore: deps.triggerStore,
    broadcastChatEvent: deps.broadcastChatEvent,
    workspacePath: deps.workspacePaths.publicPath,
    getWorkingDirectory: deps.toolExecutor.getWorkingDirectory,
    getWorkspacePath: deps.getWorkspacePath,
    isOwnerTurnRef: deps.isOwnerTurnRef,
    messageStore: deps.messageStore,
    namedConversationStorage: deps.storage,
    lineageStore: deps.lineageStore,
  });
}
