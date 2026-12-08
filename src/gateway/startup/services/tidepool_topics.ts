import {
  resolvePluginsRoot,
  scanPluginsDirectory,
} from "../../../plugin/loader.ts";
import { editableSourceSettings } from "./source_settings.ts";
import { createModelManagement } from "./model_management.ts";
import type { ChatSession } from "../../chat_session_interface.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../../core/types/classification.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { OrchestratorFactory } from "../../../scheduler/service_types.ts";
import type { CronManager } from "../../../scheduler/cron/parser.ts";
import type { WorkflowRunRegistry } from "../../../workflow/registry_types.ts";
import type { A2UIHost } from "../../../tools/tidepool/host/host_types.ts";
/**
 * Tidepool topic handler registration and supporting providers.
 *
 * Wires screen-specific WebSocket topic handlers (logs, health,
 * agents, memory, settings) into the Tidepool host.
 *
 * @module
 */

import type { SentinelCoordinatorLookup } from "../../sentinel_case_manager.ts";
import {
  createTidepoolAgentsHandler,
  createTidepoolConfigHandler,
  createTidepoolHealthHandler,
  createTidepoolLogSink,
  createTidepoolMemoryHandler,
  createTidepoolWorkflowsHandler,
} from "../../../tools/tidepool/host/mod.ts";
import {
  createAgentsTopicDispatcher,
  createHealthTopicDispatcher,
  createLogsTopicDispatcher,
  createMemoryTopicDispatcher,
  createNetworkTopicDispatcher,
  createSettingsTopicDispatcher,
  createWorkflowsTopicDispatcher,
} from "../../../tools/tidepool/host/host_topic_dispatch.ts";
import {
  createWorkflowStore,
  parseWorkflowYaml,
} from "../../../workflow/mod.ts";
import type { SimplifiedTask } from "../../../tools/tidepool/host/host_workflows_types.ts";
import type { BootstrapResult } from "../bootstrap.ts";
import type { CoreInfraResult } from "../infra/core_infra.ts";
import type { ToolInfraResult } from "../tools/tool_infra.ts";
import type { startTidepoolHost } from "./chat_session.ts";
import { createTidepoolSentinelHandler } from "./tidepool_sentinel.ts";
import { createHealthSnapshotProvider } from "./tidepool_health.ts";
import { wireTidepoolLogSink } from "./tidepool_log_sink.ts";
import { buildAgentListDataAsync } from "./tidepool_agents.ts";

// Re-export for backward compatibility
export type { AgentListData } from "./tidepool_agents.ts";
export { buildAgentListDataAsync } from "./tidepool_agents.ts";

/** Register WebSocket topic handlers for all Tidepool screens. */
export function registerTidepoolTopicHandlers(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
  toolInfra: ToolInfraResult,
  bootstrap: BootstrapResult,
  coreInfra: CoreInfraResult,
  coordinatorState?: SentinelCoordinatorLookup,
  readDiscoverySource?: ChatSession["readSentinelDiscoverySource"],
  readTrafficDownloadPage?: ChatSession["readSentinelTrafficDownloadPage"],
  readWorkerNarrative?: ChatSession["readSentinelWorkerNarrative"],
  runSavedWorkflow?: ChatSession["runSavedWorkflow"],
  readCaseEvidence?: ChatSession["readSentinelCaseEvidence"],
  catalog?: Pick<ChatSession, "readTidepoolToolCatalog" | "knownChannelUsers">,
): void {
  tidepoolHost.registerTopicHandler(
    "sentinel",
    createTidepoolSentinelHandler(
      bootstrap,
      coordinatorState,
      readDiscoverySource,
      readTrafficDownloadPage,
      readWorkerNarrative,
      readCaseEvidence,
    ),
  );
  const models = createModelManagement(
    bootstrap.baseDir,
    bootstrap.config,
    toolInfra.registry,
    toolInfra.mainKeychain,
  );
  tidepoolHost.registerTopicHandler(
    "models",
    (message, socket) => void models.handle(message, socket),
  );
  tidepoolHost.registerSocketCleanup((socket) => models.close(socket));
  registerLogsHandler(tidepoolHost);
  registerHealthHandler(tidepoolHost, coreInfra, bootstrap);
  registerAgentsHandler(tidepoolHost, coreInfra, toolInfra);
  registerMemoryHandler(tidepoolHost, toolInfra);
  registerSettingsHandler(
    tidepoolHost,
    bootstrap,
    coreInfra,
    toolInfra,
    catalog,
  );
  registerWorkflowsHandler(tidepoolHost, {
    storage: coreInfra.storage,
    factory: coreInfra.factory,
    cronManager: coreInfra.cronManager,
    workflowRunRegistry: toolInfra.workflowRunRegistry,
    sessionTaint: () => toolInfra.state.session.taint,
    sessionUser: () => toolInfra.state.session.userId,
    runSavedWorkflow,
  });
  const torNetwork = coreInfra.torNetworkRef.value;
  if (torNetwork) {
    tidepoolHost.registerTopicHandler(
      "network",
      createNetworkTopicDispatcher(torNetwork),
    );
  }
}

/** Wire logs topic: create sink, register handler, pipe log file. */
function registerLogsHandler(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
): void {
  const logSink = createTidepoolLogSink();
  tidepoolHost.registerTopicHandler(
    "logs",
    createLogsTopicDispatcher(logSink),
  );
  tidepoolHost.registerSocketCleanup((socket) => logSink.unsubscribe(socket));
  wireTidepoolLogSink(logSink);
}

/** Wire health topic with snapshot provider. */
function registerHealthHandler(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
  coreInfra: CoreInfraResult,
  bootstrap: BootstrapResult,
): void {
  const healthHandler = createTidepoolHealthHandler();
  healthHandler.setSnapshotProvider(
    createHealthSnapshotProvider(coreInfra, bootstrap),
  );
  tidepoolHost.registerTopicHandler(
    "health",
    createHealthTopicDispatcher(healthHandler),
  );
  tidepoolHost.registerSocketCleanup((socket) =>
    healthHandler.unsubscribeLive(socket)
  );
}

/** Wire agents topic with session list provider. */
function registerAgentsHandler(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
  coreInfra: CoreInfraResult,
  toolInfra: ToolInfraResult,
): void {
  const agentsHandler = createTidepoolAgentsHandler();
  tidepoolHost.registerTopicHandler(
    "agents",
    createAgentsTopicDispatcher(
      agentsHandler,
      () => buildAgentListDataAsync(coreInfra, toolInfra),
    ),
  );
  tidepoolHost.registerSocketCleanup((socket) =>
    agentsHandler.removeSocket(socket)
  );
}

/** Wire memory topic if a store is available. */
function registerMemoryHandler(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
  toolInfra: ToolInfraResult,
): void {
  if (!toolInfra.memoryStore) return;
  const memoryHandler = createTidepoolMemoryHandler(
    toolInfra.memoryStore,
    toolInfra.memorySearchProvider,
  );
  tidepoolHost.registerTopicHandler(
    "memory",
    createMemoryTopicDispatcher(
      memoryHandler,
      () => toolInfra.state.session.taint,
    ),
  );
}

/** Wire the classification editor to the registered channels, contacts, tools, and plugins. */
function registerSettingsHandler(
  tidepoolHost: Awaited<ReturnType<typeof startTidepoolHost>>,
  bootstrap: BootstrapResult,
  core: CoreInfraResult,
  tools: ToolInfraResult,
  catalog?: Pick<ChatSession, "readTidepoolToolCatalog" | "knownChannelUsers">,
): void {
  const configHandler = createTidepoolConfigHandler(
    bootstrap.config as unknown as Record<string, unknown>,
  );
  tidepoolHost.registerTopicHandler(
    "settings",
    createSettingsTopicDispatcher(
      editableSourceSettings(
        configHandler,
        bootstrap.config,
        bootstrap.baseDir,
        core.fsPathMap,
        async () => ({
          tools: [
            ...(catalog?.readTidepoolToolCatalog?.() ?? []),
            ...tools.pluginRegistry.getToolDefinitions(),
          ].map((tool) => tool.name),
          integrations: Object.entries(tools.serviceAvailability).filter((
            [, available],
          ) => available).map(([name]) => name),
          channels: Object.fromEntries(
            Array.from(
              tools.channelAdapters,
              ([name, channel]) => [name, channel.classification],
            ),
          ),
          installedPlugins: await scanPluginsDirectory(resolvePluginsRoot()),
          plugins: Object.fromEntries(
            tools.pluginRegistry.getAllPlugins().map(
              (plugin) => [
                plugin.loaded.exports.manifest.name,
                plugin.loaded.exports.manifest.classification,
              ],
            ),
          ),
          contacts: Object.fromEntries(
            await Promise.all(
              Object.keys(bootstrap.config.channels).map(async (channel) => [
                channel,
                [
                  ...new Set([
                    ...(catalog?.knownChannelUsers?.(channel) ?? []),
                    ...await core.pairingService.getLinkedUsers(channel),
                  ]),
                ].sort(),
              ]),
            ),
          ),
        }),
      ),
    ),
  );
}

/** Convert parsed workflow tasks to the simplified shape the UI needs. */
function buildSimplifiedTasks(yaml: string): SimplifiedTask[] {
  const parsed = parseWorkflowYaml(yaml);
  if (!parsed.ok) return [];
  return parsed.value.do.map((entry) => ({
    name: entry.name,
    type: entry.task.type,
    condition: entry.task.if,
    callType: entry.task.type === "call"
      ? (entry.task as { call: string }).call
      : undefined,
    flowDirective: typeof entry.task.then === "string"
      ? entry.task.then
      : undefined,
    metadata: entry.task.metadata
      ? { description: entry.task.metadata.description as string | undefined }
      : undefined,
  }));
}

/** Wire workflows topic with store, run registry, executor, and cron. */
export function registerWorkflowsHandler(
  tidepoolHost: A2UIHost,
  options: {
    readonly storage: StorageProvider;
    readonly factory: OrchestratorFactory;
    readonly cronManager?: CronManager;
    readonly workflowRunRegistry: WorkflowRunRegistry;
    readonly sessionTaint: () => ClassificationLevel;
    readonly sessionUser: () => string;
    readonly runSavedWorkflow?: ChatSession["runSavedWorkflow"];
  },
): void {
  const { factory, sessionTaint, sessionUser, runSavedWorkflow } = options;
  const store = createWorkflowStore(options.storage);
  const handler = createTidepoolWorkflowsHandler(
    store,
    options.workflowRunRegistry,
    {
      async workflowExecutor(_tool, { name }, signal, classification) {
        if (typeof name !== "string") {
          throw new Error("Workflow name is required.");
        }
        if (runSavedWorkflow && canFlowTo(classification, sessionTaint())) {
          return await runSavedWorkflow(name, signal);
        }
        const runtime = await factory.create("tidepool-workflow", {
          savedWorkflowClassification: classification,
        });
        if (!runtime.runSavedWorkflow) {
          throw new Error("Workflow execution is unavailable.");
        }
        return await runtime.runSavedWorkflow(name, signal);
      },
      cronManager: options.cronManager,
      parseWorkflow: buildSimplifiedTasks,
    },
  );
  tidepoolHost.registerTopicHandler(
    "workflows",
    createWorkflowsTopicDispatcher(
      handler,
      sessionTaint,
      { sessionUserProvider: sessionUser, minimumStartCeiling: "INTERNAL" },
    ),
  );
  tidepoolHost.registerSocketCleanup((socket) => handler.removeSocket(socket));
}
