/**
 * Tool executor assembly for scheduler agent sessions.
 *
 * Builds the composite tool executor used by scheduler, trigger,
 * and subagent sessions, including memory, GitHub, plan, session,
 * Google, and skill executors.
 * @module
 */

import { join } from "@std/path";
import type { TriggerFishConfig } from "../../../core/config.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import {
  type ClassificationSource,
  currentClassification,
} from "../infra/live_security_config.ts";
import type { SessionId } from "../../../core/types/session.ts";
import type { createSession } from "../../../core/types/session.ts";
import type { createProviderRegistry } from "../../../agent/llm.ts";
import type { resolveVisionProvider } from "../../../agent/providers/config.ts";
import type { createWorkspace } from "../../../exec/workspace.ts";
import { createExecTools } from "../../../exec/tools.ts";
import { scopedMemoryJail } from "../../../exec/memory_jail.ts";
import { createFilesystemSandbox } from "../../../exec/sandbox/mod.ts";
import { createPathClassifier } from "../../../core/security/path_classification.ts";
import {
  createHealthcheckToolExecutor,
  createLlmTaskToolExecutor,
  createSummarizeToolExecutor,
  createTodoManager,
} from "../../../tools/mod.ts";
import {
  createMemoryStore,
  createMemoryToolExecutor,
} from "../../../tools/memory/mod.ts";
import {
  createPlanManager,
  createPlanToolExecutor,
} from "../../../agent/plan/plan.ts";
import type { createGitHubToolExecutor } from "../../../integrations/github/mod.ts";
import { buildGitHubExecutor } from "../services/browser_init.ts";
import type { createKeychain } from "../../../core/secrets/keychain/keychain.ts";
import { createSessionToolExecutor } from "../../tools/session/session_tools.ts";
import type { EnhancedSessionManager } from "../../sessions.ts";
import type { CronManager } from "../../../scheduler/cron/parser.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { WorkflowRunRegistry } from "../../../workflow/registry_types.ts";
import { scopedExecutionChecklistStorage } from "../../../core/execution_traces.ts";
import type { ExecutionChecklistScope } from "../../../core/execution_checklists.ts";
import { allowRecoverableChecklistItems } from "../../execution_checklist_recovery.ts";
import type { LineageStore } from "../../../core/session/lineage_types.ts";
import { createSkillLoader } from "../../../tools/skills/loader.ts";
import { createSkillDraftApprovals } from "../../../tools/skills/draft_approvals.ts";
import {
  createSkillScanner,
  createSkillToolExecutor,
} from "../../../tools/skills/mod.ts";
import type { SkillContextTracker } from "../../../tools/skills/mod.ts";
import { createToolExecutor } from "../../tools/agent_tools.ts";
import type { SubsystemExecutor } from "../../tools/executor/executor_types.ts";
import type { buildWebTools } from "../factory/web_tools.ts";
import { buildGoogleExecutor } from "../factory/google_executor.ts";
import { resolveWorkspacePathForTaint } from "./tool_executor.ts";
import { createSimulateToolExecutor } from "../../tools/simulate/mod.ts";
import {
  createWorkflowStore,
  createWorkflowToolExecutor,
} from "../../../workflow/mod.ts";

/** Shared infrastructure captured once at factory creation. */
export interface FactoryInfra {
  readonly registry: ReturnType<typeof createProviderRegistry>;
  readonly searchProvider: ReturnType<typeof buildWebTools>["searchProvider"];
  readonly webFetcher: ReturnType<typeof buildWebTools>["webFetcher"];
  readonly domainClassifier: ReturnType<
    typeof buildWebTools
  >["domainClassifier"];
  readonly keychain: ReturnType<typeof createKeychain>;
  readonly toolClassifications: ReadonlyMap<string, ClassificationLevel>;
  readonly integrationClassifications: ReadonlyMap<string, ClassificationLevel>;
  readonly classifyGitHubRepo: (
    repoFullName: string,
  ) => ClassificationLevel | null;
  readonly visionProvider: ReturnType<typeof resolveVisionProvider>;
  /** The vision provider of the current configuration. */
  readonly getVisionProvider?: () => ReturnType<typeof resolveVisionProvider>;
  readonly skillLoader: ReturnType<typeof createSkillLoader>;
}

/** Build memory tool executor for a scheduler agent. */
function buildSchedulerMemoryExecutor(opts: {
  readonly storage: StorageProvider;
  readonly agentId: string;
  readonly sessionTaint: ClassificationLevel;
  readonly sourceSessionId: SessionId;
  readonly lineageStore?: LineageStore;
}) {
  const store = createMemoryStore({ storage: opts.storage });
  return createMemoryToolExecutor({
    store,
    agentId: opts.agentId,
    sessionTaint: opts.sessionTaint,
    sourceSessionId: opts.sourceSessionId,
    lineageStore: opts.lineageStore,
  });
}

/**
 * Build GitHub tool executor for a scheduler agent.
 *
 * IMPORTANT: `keychain` must be the UNGATED keychain (infra.keychain).
 * This function reads the GitHub PAT as infrastructure plumbing — the
 * agent is not accessing a secret, the tool is.  Passing a gated keychain
 * here triggers secret-classification taint escalation during factory
 * setup, breaking the trigger session before the agent even runs.
 */
export function buildSchedulerGitHubExecutor(opts: {
  readonly keychain: ReturnType<typeof createKeychain>;
  readonly config: TriggerFishConfig;
  readonly sessionTaint: ClassificationLevel;
  readonly sourceSessionId: SessionId;
  readonly workspacePath?: string;
}) {
  return buildGitHubExecutor(
    opts.config,
    () => ({ id: opts.sourceSessionId, taint: opts.sessionTaint }),
    { keychain: opts.keychain, workspacePath: opts.workspacePath },
  ).executor;
}

/** Build skill loader for scheduler agents. */
export function buildSchedulerSkillLoader(
  baseDir: string,
  srcDir: string,
) {
  const bundledDir = join(srcDir, "..", "..", "skills", "bundled");
  const managedDir = join(baseDir, "skills");
  const workspaceDir = join(baseDir, "workspaces", "main", "skills");
  return createSkillLoader({
    draftApprovals: {
      workspace: workspaceDir,
      registry: createSkillDraftApprovals(join(baseDir, "skill-approvals.db")),
    },
    directories: [bundledDir, managedDir, workspaceDir],
    dirTypes: {
      [bundledDir]: "bundled",
      [managedDir]: "managed",
      [workspaceDir]: "workspace",
    },
  });
}

/** Build path classifier for scheduler workspace if config available. */
export function buildSchedulerPathClassifier(
  fsPathMap: ReadonlyMap<string, ClassificationLevel> | undefined,
  fsDefault: ClassificationSource | undefined,
  workspace: Awaited<ReturnType<typeof createWorkspace>>,
  opts?: { readonly resolveCwd?: () => string },
) {
  if (!fsPathMap) return undefined;
  return createPathClassifier(
    {
      paths: fsPathMap,
      get defaultClassification() {
        return currentClassification(fsDefault ?? "CONFIDENTIAL");
      },
    },
    {
      basePath: workspace.path,
      publicPath: workspace.publicPath,
      internalPath: workspace.internalPath,
      confidentialPath: workspace.confidentialPath,
      restrictedPath: workspace.restrictedPath,
    },
    opts?.resolveCwd ? { resolveCwd: opts.resolveCwd } : undefined,
  );
}

/** Assemble composite tool executor for a scheduler session. */
export function assembleSchedulerToolExecutor(opts: {
  readonly infra: FactoryInfra;
  readonly session: ReturnType<typeof createSession>;
  readonly workspace: Awaited<ReturnType<typeof createWorkspace>>;
  readonly cronManager?: CronManager;
  readonly storage?: StorageProvider;
  readonly workflowRunRegistry?: WorkflowRunRegistry;
  readonly activeTodosOnly?: boolean;
  readonly triggerManageExecutor?: SubsystemExecutor;
  readonly executionChecklist?:
    & { readonly path: string }
    & Omit<ExecutionChecklistScope, "sessionId">
    & { readonly allowLegacySessionList?: boolean };
  readonly enhancedSessionManager?: EnhancedSessionManager;
  readonly agentId: string;
  readonly githubExecutor: ReturnType<typeof createGitHubToolExecutor>;
  /** Per-session skill context tracker for tool/domain enforcement. */
  readonly skillContextTracker?: SkillContextTracker;
  /** Live getter for session taint, used for taint-aware command cwd. */
  readonly getSessionTaint?: () => ClassificationLevel;
  readonly restrictCommandPaths?: boolean;
  /** Override memory namespace (e.g. triggers share the owner namespace). */
  readonly memoryAgentId?: string;
  readonly lineageStore?: LineageStore;
  /** Memory-only jail: commands get mount-ns filesystem containment. */
  readonly jailed?: boolean;
  /** RAM store for write_file/edit_file content of a jailed chat. */
  readonly jail?: import("../../../exec/memory_jail.ts").MemoryJail;
  /** RAM-backed storage for a jailed chat's memory tool (no disk). */
  readonly jailedStorage?: StorageProvider;
}) {
  const { infra, session, workspace, agentId, storage } = opts;

  const sessionStorage = opts.jailedStorage ?? storage;
  const memoryExecutor = sessionStorage
    ? buildSchedulerMemoryExecutor({
      storage: sessionStorage,
      agentId: opts.memoryAgentId ?? agentId,
      sessionTaint: session.taint,
      sourceSessionId: session.id,
      lineageStore: opts.lineageStore,
    })
    : undefined;

  const sessionExecutor = opts.enhancedSessionManager
    ? createSessionToolExecutor({
      sessionManager: opts.enhancedSessionManager,
      callerSessionId: session.id,
      callerTaint: session.taint,
    })
    : undefined;

  const workspacePaths = {
    publicPath: workspace.publicPath,
    internalPath: workspace.internalPath,
    confidentialPath: workspace.confidentialPath,
    restrictedPath: workspace.restrictedPath,
  };
  const getTaint = opts.getSessionTaint ?? (() => session.taint);
  const workspacePath = () => resolveWorkspacePathForTaint(getTaint(), workspacePaths);
  const filesystemSandbox = createFilesystemSandbox({ resolveWorkspacePath: workspacePath });
  const jail = opts.jail;
  const activeJail = jail ? () => scopedMemoryJail(jail, getTaint().toLowerCase()) : undefined;

  const workflowExecutor = sessionStorage
    ? createWorkflowToolExecutor({
      store: createWorkflowStore(sessionStorage),
      getSessionTaint: getTaint,
      allowShellExecution: false,
      registry: opts.jailed ? undefined : opts.workflowRunRegistry,
      allowRunControl: false,
    })
    : undefined;
  const checklistScope = opts.executionChecklist && {
    role: opts.executionChecklist.role,
    runId: opts.executionChecklist.runId,
    sessionId: session.id,
  };

  const toolExecutor = createToolExecutor({
    execTools: createExecTools(workspace, {
      cwdOverride: workspacePath,
      restrictCommandPaths: opts.restrictCommandPaths,
      jailed: opts.jailed,
      jail: activeJail,
    }),
    filesystemSandbox,
    jail: activeJail,
    jailWorkspacePath: workspacePath,
    cronManager: opts.cronManager,
    triggerManageExecutor: opts.triggerManageExecutor,
    // Scope lists to the trusted session identity retained in run traces.
    // Preserve the namespace already used by recoverable sessions.
    todoManager: sessionStorage
      ? createTodoManager({
        storage: opts.executionChecklist && checklistScope
          ? scopedExecutionChecklistStorage(
            opts.executionChecklist.path,
            checklistScope,
            opts.executionChecklist.allowLegacySessionList
              ? storage
              : undefined,
          )
          : sessionStorage,
        agentId: `recovery-${session.id}`,
        activeOnly: opts.activeTodosOnly,
        getClassification: getTaint,
        ...(checklistScope && {
          allowScopedItems: (items) =>
            allowRecoverableChecklistItems(checklistScope, items),
        }),
      })
      : undefined,
    searchProvider: infra.searchProvider,
    webFetcher: infra.webFetcher,
    memoryExecutor,
    planExecutor: createPlanToolExecutor(
      createPlanManager({
        plansDir: `${workspace.path}/plans`,
        ...(activeJail && {
          saveMarkdown(id, markdown) {
            const result = activeJail().write(`plans/${id}.md`, markdown);
            if (!result.ok) throw Error(result.error);
          },
        }),
      }),
      session.id,
    ),
    sessionExecutor,
    googleExecutor: buildGoogleExecutor({
      getSessionTaint: () => session.taint,
      sourceSessionId: session.id,
    }),
    githubExecutor: opts.githubExecutor,
    llmTaskExecutor: createLlmTaskToolExecutor(infra.registry),
    summarizeExecutor: createSummarizeToolExecutor(infra.registry),
    healthcheckExecutor: createHealthcheckToolExecutor({
      providerRegistry: infra.registry,
      storageProvider: storage,
      skillLoader: infra.skillLoader,
    }),
    skillExecutor: createSkillToolExecutor({
      skillLoader: infra.skillLoader,
      skillContextTracker: opts.skillContextTracker,
      getSessionTaint: () => session.taint,
      skillScanner: createSkillScanner(),
    }),
    skillContextTracker: opts.skillContextTracker,
    providerRegistry: infra.registry,
    simulateExecutor: createSimulateToolExecutor({
      getSessionTaint: getTaint,
      isOwner: () => false,
      isTrigger: () => true,
      toolClassifications: infra.toolClassifications
        ? new Map(infra.toolClassifications)
        : undefined,
      integrationClassifications: infra.integrationClassifications
        ? new Map(infra.integrationClassifications)
        : undefined,
      getWorkspacePath: () =>
        resolveWorkspacePathForTaint(getTaint(), workspacePaths),
    }),
    workflowExecutor,
  });
  return toolExecutor;
}
