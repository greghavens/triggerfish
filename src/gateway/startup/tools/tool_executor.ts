/**
 * Main session tool executor assembly.
 *
 * Combines all individual tool executors into the composite executor
 * used by the main daemon session, including auxiliary LLM-powered
 * executors and dynamic tool/prompt getters.
 *
 * @module
 */

import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { createSession } from "../../../core/types/session.ts";
import type { createProviderRegistry } from "../../../agent/llm.ts";
import type { createSqliteStorage } from "../../../core/storage/sqlite.ts";
import type {
  CredentialPromptCallback,
  SecretPromptCallback,
} from "../../../tools/secrets.ts";
import type { createExecTools } from "../../../exec/tools.ts";
import type { FilesystemSandbox } from "../../../exec/sandbox/mod.ts";
import type { createPersistentCronManager } from "../../../scheduler/cron/cron.ts";
import type { createTodoManager } from "../../../tools/mod.ts";
import {
  createHealthcheckToolExecutor,
  createLlmTaskToolExecutor,
  createReleaseNotesToolExecutor,
  createSummarizeToolExecutor,
} from "../../../tools/mod.ts";
import { fetchChangelogRange } from "../../../cli/daemon/updater/changelog.ts";
import { VERSION } from "../../../cli/version.ts";
import type { createAutoLaunchBrowserExecutor } from "../../../tools/browser/mod.ts";
import type { createTidepoolToolExecutor } from "../../../tools/tidepool/mod.ts";
import { TIDEPOOL_SYSTEM_PROMPT } from "../../../tools/tidepool/mod.ts";
import { BUMPERS_SYSTEM_PROMPT } from "../../../core/session/bumpers.ts";
import type { createImageToolExecutor } from "../../../tools/image/mod.ts";
import type { createExploreToolExecutor } from "../../../tools/explore/mod.ts";
import type { createSessionToolExecutor } from "../../tools/session/session_tools.ts";
import type { createGitHubToolExecutor } from "../../../integrations/github/mod.ts";
import type { createCalDavToolExecutor } from "../../../integrations/caldav/mod.ts";
import type { createClaudeToolExecutor } from "../../../exec/claude.ts";
import type { createSecretToolExecutor } from "../../../tools/secrets.ts";
import type { createTriggerToolExecutor } from "../../tools/trigger/trigger_tools.ts";
import type { createSkillToolExecutor } from "../../../tools/skills/mod.ts";
import type { SkillContextTracker } from "../../../tools/skills/mod.ts";
import type { createPlanToolExecutor } from "../../../agent/plan/plan.ts";
import type { createMemoryToolExecutor } from "../../../tools/memory/mod.ts";
import type { buildWebTools } from "../factory/web_tools.ts";
import type { buildSubagentFactory } from "../factory/subagent.ts";
import type {
  buildObsidianExecutor,
  discoverSkills,
} from "../infra/subsystems.ts";
import { buildGoogleExecutor } from "../factory/google_executor.ts";
import { createToolExecutor, TOOL_GROUPS } from "../../tools/agent_tools.ts";
import type { SubsystemExecutor } from "../../tools/executor/executor_types.ts";
import type { buildTeamExecutor } from "../factory/team_executor.ts";
import type { wireMcpServers } from "../infra/mcp.ts";
import type { PluginRegistry } from "../../../plugin/registry.ts";
import { PLUGIN_TOOL_DEFINITIONS } from "../../../plugin/tools.ts";
import {
  createWorkflowStore,
  createWorkflowToolExecutor,
  type WorkflowRunRegistry,
} from "../../../workflow/mod.ts";
import type { MemoryStore } from "../../../tools/memory/store.ts";
import { loadPersonaContext } from "../../../tools/memory/mod.ts";
import { createSshToolExecutor } from "../../../tools/ssh/mod.ts";
import { createLogger } from "../../../core/logger/logger.ts";

const log = createLogger("persona-prompt");

/** Callback for out-of-band user confirmation. */
export type ConfirmPromptCallback = (message: string) => Promise<boolean>;

/** Mutable state bag for the main daemon session. */
export interface MainSessionState {
  session: ReturnType<typeof createSession>;
  activeSecretPrompt: SecretPromptCallback;
  activeCredentialPrompt: CredentialPromptCallback;
  activeConfirmPrompt: ConfirmPromptCallback;
}

/** Classification-partitioned workspace directory paths. */
export interface WorkspacePaths {
  readonly publicPath: string;
  readonly internalPath: string;
  readonly confidentialPath: string;
  readonly restrictedPath: string;
}

const TAINT_TO_PATH_KEY: Record<ClassificationLevel, keyof WorkspacePaths> = {
  PUBLIC: "publicPath",
  INTERNAL: "internalPath",
  CONFIDENTIAL: "confidentialPath",
  RESTRICTED: "restrictedPath",
};

/** Map a session taint level to the corresponding workspace directory. */
export function resolveWorkspacePathForTaint(
  taint: ClassificationLevel,
  paths: WorkspacePaths,
): string {
  return paths[TAINT_TO_PATH_KEY[taint]];
}

/** Build a dynamic system prompt section describing the agent's workspace. */
export function buildWorkspacePrompt(
  _taint: ClassificationLevel,
  _paths: WorkspacePaths,
): string {
  return [
    "## Workspace",
    "Triggerfish selects the workspace for this session. Its root is `.`.",
    'For a command at the workspace root, set cwd to "." and use relative filenames. For example, call run_command with {"command":"cat notes.txt","cwd":"."}.',
    'For a command in a workspace subdirectory, set cwd to that relative directory. For example, use {"command":"cat notes.txt","cwd":"reports"} or {"command":"cat reports/notes.txt","cwd":"."}.',
    'File tool paths such as "reports/notes.txt" are relative to the workspace root. A leading "./" or "../" selects the last shell directory. Reuse the relative path returned by a file tool and leave host paths out of commands and cwd.',
    "A cwd argument applies only to that command. Prefer it over changing directories with cd, which can affect the default directory of later calls.",
    'If a local file is missing, inspect the workspace root with {"command":"ls","cwd":"."} and reuse the relative path you find.',
    "Keep file writes within the workspace.",
    "Search for local files only in the current workspace. Widen a search to another location only when the user explicitly asks you to search there. An attachment path or an empty search result does not grant that scope.",
    "This applies to shell commands and delegated searches too. For a saved Canvas item, use its chat output ID and source.",
  ].join("\n");
}

/** Build LLM-powered auxiliary executors (task, summarize, healthcheck, release notes). */
export function buildAuxiliaryExecutors(
  registry: ReturnType<typeof createProviderRegistry>,
  storage: ReturnType<typeof createSqliteStorage>,
  skillLoader: Awaited<ReturnType<typeof discoverSkills>>["loader"],
) {
  return {
    llmTaskExecutor: registry ? createLlmTaskToolExecutor(registry) : undefined,
    summarizeExecutor: registry
      ? createSummarizeToolExecutor(registry)
      : undefined,
    healthcheckExecutor: createHealthcheckToolExecutor({
      providerRegistry: registry,
      storageProvider: storage,
      skillLoader,
    }),
    releaseNotesExecutor: createReleaseNotesToolExecutor(
      fetchChangelogRange,
      VERSION,
    ),
  };
}

/** Assemble the composite tool executor for the main session. */
export function assembleMainToolExecutor(
  deps: {
    readonly execTools: ReturnType<typeof createExecTools>;
    readonly filesystemSandbox?: FilesystemSandbox;
    readonly cronManager: Awaited<
      ReturnType<typeof createPersistentCronManager>
    >;
    readonly todoManager: ReturnType<typeof createTodoManager>;
    readonly searchProvider: ReturnType<typeof buildWebTools>["searchProvider"];
    readonly webFetcher: ReturnType<typeof buildWebTools>["webFetcher"];
    readonly memoryExecutor: ReturnType<typeof createMemoryToolExecutor>;
    readonly planExecutor: ReturnType<typeof createPlanToolExecutor>;
    readonly browserExecutor: ReturnType<
      typeof createAutoLaunchBrowserExecutor
    >["executor"];
    readonly tidepoolExecutor: ReturnType<typeof createTidepoolToolExecutor>;
    readonly imageExecutor: ReturnType<typeof createImageToolExecutor>;
    readonly sessionExecutor: ReturnType<typeof createSessionToolExecutor>;
    readonly exploreExecutor: ReturnType<typeof createExploreToolExecutor>;
    readonly state: MainSessionState;
    readonly githubExecutor: ReturnType<typeof createGitHubToolExecutor>;
    readonly caldavExecutor?: ReturnType<typeof createCalDavToolExecutor>;
    readonly notionExecutor?: SubsystemExecutor;
    readonly xExecutor?: SubsystemExecutor;
    readonly obsidianExecutor:
      | Awaited<ReturnType<typeof buildObsidianExecutor>>
      | undefined;
    readonly registry: ReturnType<typeof createProviderRegistry>;
    readonly storage: ReturnType<typeof createSqliteStorage>;
    readonly skillLoader: Awaited<ReturnType<typeof discoverSkills>>["loader"];
    readonly claudeExecutor: ReturnType<typeof createClaudeToolExecutor>;
    readonly mcpExecutor: SubsystemExecutor | undefined;
    readonly subagentFactory: ReturnType<typeof buildSubagentFactory>;
    readonly secretExecutor: ReturnType<typeof createSecretToolExecutor>;
    readonly triggerExecutor: ReturnType<typeof createTriggerToolExecutor>;
    readonly skillExecutor: ReturnType<typeof createSkillToolExecutor>;
    readonly triggerManageExecutor?: SubsystemExecutor;
    readonly skillContextTracker?: SkillContextTracker;
    readonly simulateExecutor?: SubsystemExecutor;
    readonly teamExecutor?: ReturnType<typeof buildTeamExecutor>;
    readonly workflowRunRegistry?: WorkflowRunRegistry;
    readonly pluginExecutor?: SubsystemExecutor;
    readonly pluginToolExecutor?: SubsystemExecutor;
    readonly configManageExecutor?: SubsystemExecutor;
    readonly mcpManageExecutor?: SubsystemExecutor;
    readonly daemonManageExecutor?: SubsystemExecutor;
    readonly spineManageExecutor?: SubsystemExecutor;
  },
) {
  const aux = buildAuxiliaryExecutors(
    deps.registry,
    deps.storage,
    deps.skillLoader,
  );

  const workflowExecutor = deps.storage
    ? createWorkflowToolExecutor({
      store: createWorkflowStore(deps.storage),
      getSessionTaint: () => deps.state.session.taint,
      registry: deps.workflowRunRegistry,
    })
    : undefined;

  const sshExecutor = createSshToolExecutor();

  const toolExecutor = createToolExecutor({
    ...deps,
    googleExecutor: buildGoogleExecutor({
      getSessionTaint: () => deps.state.session.taint,
      sourceSessionId: deps.state.session.id,
    }),
    ...aux,
    providerRegistry: deps.registry,
    workflowExecutor,
    sshExecutor,
  });
  return toolExecutor;
}

/** Build the dynamic extra tools getter for the chat session. */
export function buildExtraToolsGetter(
  mcpWiring: ReturnType<typeof wireMcpServers> | null,
  isTidepoolCallRef: { value: boolean },
  tidepoolToolsRef: {
    value: import("../../../tools/tidepool/mod.ts").TidePoolTools | undefined;
  },
  pluginRegistry?: PluginRegistry,
) {
  return () => [
    ...(mcpWiring ? mcpWiring.getToolDefinitions() : []),
    ...(pluginRegistry ? pluginRegistry.getToolDefinitions() : []),
    ...(pluginRegistry ? PLUGIN_TOOL_DEFINITIONS : []),
    ...(isTidepoolCallRef.value && tidepoolToolsRef.value
      ? TOOL_GROUPS.tidepool()
      : []),
  ];
}

/** Options for persona auto-recall in the system prompt getter. */
export interface PersonaRecallOptions {
  readonly memoryStore: MemoryStore;
  readonly agentId: string;
  readonly getSessionTaint: () => ClassificationLevel;
  /** Only inject persona context when the active session is the owner. */
  readonly isOwnerSession: () => boolean;
}

/** Build the dynamic extra system prompt sections getter. */
export function buildExtraSystemPromptGetter(
  mcpWiring: ReturnType<typeof wireMcpServers> | null,
  isTidepoolCallRef: { value: boolean },
  getSessionTaint: () => ClassificationLevel,
  workspacePaths: WorkspacePaths,
  personaOptions?: PersonaRecallOptions,
  getBumpersEnabled?: () => boolean,
  pluginRegistry?: PluginRegistry,
) {
  // Cache persona context with a short TTL to avoid querying the store
  // on every single LLM iteration within a rapid tool loop.
  let cachedPersona = "";
  let cacheTimestamp = 0;
  const CACHE_TTL_MS = 30_000; // 30 seconds

  return async () => {
    const sections: string[] = [];
    // MCP and plugin sections arrive pre-fenced as external metadata
    // (see fenceExternalMetadata in core/security/prompt_fencing.ts) —
    // never inject their raw text here.
    if (mcpWiring) {
      const mcpPrompt = mcpWiring.getSystemPrompt();
      if (mcpPrompt) sections.push(mcpPrompt);
    }
    if (isTidepoolCallRef.value) sections.push(TIDEPOOL_SYSTEM_PROMPT);
    if (getBumpersEnabled?.()) sections.push(BUMPERS_SYSTEM_PROMPT);
    if (pluginRegistry) {
      sections.push(...pluginRegistry.getSystemPrompts());
    }
    sections.push(buildWorkspacePrompt(getSessionTaint(), workspacePaths));

    if (personaOptions && personaOptions.isOwnerSession()) {
      const now = Date.now();
      if (now - cacheTimestamp > CACHE_TTL_MS) {
        try {
          cachedPersona = await loadPersonaContext({
            store: personaOptions.memoryStore,
            agentId: personaOptions.agentId,
            sessionTaint: personaOptions.getSessionTaint(),
          });
          cacheTimestamp = now;
        } catch (err) {
          log.error("Persona context load failed", {
            operation: "buildExtraSystemPromptGetter",
            err,
          });
        }
      }
      if (cachedPersona.length > 0) sections.push(cachedPersona);
    }

    return sections;
  };
}
