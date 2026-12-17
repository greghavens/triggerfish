/** Project-scoped tools and delegated coding turns. @module */

import {
  askOwnerQuestions,
  ownerQuestionAvailable,
  ownerQuestionTool,
} from "../../owner_question.ts";
import { redactCredentialText } from "../../../core/logger/redactor.ts";
import { basename, dirname, join } from "@std/path";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { assembleSecurityContext } from "../../../agent/dispatch/security_context.ts";
import {
  assessBumpersForToolCall,
  authorizeSavedToolCalls,
  dispatchSecurityEnforcedToolCall,
  enforcePostToolResponse,
  evaluatePreToolCallHook,
} from "../../../agent/dispatch/security_pipeline.ts";
import type { CodingJobReceipt } from "./coding_job_store.ts";
import type { RecoveryToolCall } from "../../../core/types/orchestrator.ts";
import {
  agentProfilePermitsTool,
  withAgentProfileRuntime,
} from "../../../agent/orchestrator/agent_profile_runtime.ts";
import type { OrchestratorConfig } from "../../../agent/orchestrator/orchestrator_config.ts";
import { WRITE_PROTECTED_BASENAMES } from "../../../core/security/constants.ts";
import { isCodingPath } from "../../../core/coding_config.ts";
import { createGitHubToolExecutor } from "../../../integrations/github/tools.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import type { SessionState } from "../../../core/types/session.ts";
import type {
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutor,
} from "../../../core/types/tool.ts";
import type { Workspace } from "../../../exec/workspace_types.ts";
import type {
  CodingTurnScope,
  OrchestratorCreateOptions,
  OrchestratorFactory,
} from "../../../scheduler/service_types.ts";
import {
  codeTerminalModelOutputBytes,
  codeTerminalTool,
  isCodeTerminalRequest,
  nativeCodeTerminalCall,
} from "../../code_terminals.ts";
import { runProjectReplCell } from "../../../exec/project_repl.ts";
import { codeLspTool, runCodeLsp } from "../../code_lsp.ts";
import { runProjectCommand } from "../../project_command.ts";
import {
  type FileVersion,
  readFileVersion,
  sameFileVersion,
} from "../../project_file_versions.ts";
import {
  projectFormattedInput,
  projectFormattedText,
} from "../../project_format.ts";
import { projectPath } from "../../project_instructions.ts";
import { authorizeProjectCommandMount, projectSnapshot } from "../../project_snapshot.ts";
import { enforceSkillDomainRestriction } from "../../../tools/web/tools.ts";
import { filterToolsForActiveSkill } from "../../../tools/skills/enforcer.ts";
import {
  maximumProjectScriptBytes,
  maximumProjectScriptReadBytes,
  runProjectScript,
} from "../../../exec/project_script.ts";
import {
  applyProjectCommandOutputs,
  mapProjectPatchPaths,
  prepareProjectPatch,
  ProjectSnapshotLimitError,
  restoreSnapshotChanges,
  type SnapshotChange,
} from "../../project_snapshots.ts";
import {
  checkoutPatchPaths,
  parseCheckoutPatch,
} from "../../../core/conversation/checkout_patch.ts";
import { withEditFilePatchText } from "../../tools/defs/exec_tool_defs.ts";
import { parseFileEdits } from "../../../exec/sandbox/file_edits.ts";
import { checkConfigManaged } from "../../tools/executor/executor_filesystem.ts";
import { resolveToolsForProfile } from "../../tools/agent_tools.ts";
import {
  codingDelegateJobTool,
  codingDelegateTool,
  codingSubagentPresentation,
  codingDelegationAvailable,
  createCodingDelegates,
  nestedCodingDelegateTool,
} from "./coding_delegates.ts";
import { createLogger } from "../../../core/logger/mod.ts";

const log = createLogger("coding-runtime");

// This name remains the permission identity for the enhanced fetch. Old
// history and reviewed profiles keep their original names.
const documentationGrant = "browse_documentation";

const resourceTools: readonly ToolDefinition[] = [
  {
    name: "list_mcp_resources",
    description: "List approved text resources and URI templates from configured MCP documentation servers.",
    parameters: {
      server: { type: "string", description: "Configured server name. Omit to list approved servers." },
    },
  },
  {
    name: "read_mcp_resource",
    description: "Read an advertised text resource by its server and exact URI or approved template expansion.",
    parameters: {
      server: { type: "string", required: true, description: "Server from the resource catalog." },
      uri: { type: "string", required: true, description: "URI from that server's resource catalog." },
    },
  },
];

const executeTool: ToolDefinition = {
  name: "execute",
  description:
    "Compose up to four authorized checkout reads in offline JavaScript. Declare exact repo/... files, use read(path) for each ordinary read result, and return a JSON value from the script.",
  parameters: {
    paths: {
      type: "array",
      items: { type: "string" },
      required: true,
      description: "Up to four exact repo/... file paths. No dynamic reads.",
    },
    code: {
      type: "string",
      required: true,
      description: "JavaScript function body. Return a JSON value.",
    },
  },
};

const executeWithCells: ToolDefinition = {
  ...executeTool,
  description: executeTool.description +
    " Select cell for pure JavaScript declarations and functions that persist after a completed turn. Fresh evaluates from an empty cell state. Reset clears cell state.",
  parameters: {
    mode: { type: "string", enum: ["script", "cell", "fresh", "reset"],
      description: "Omit for a disposable script. Cell, fresh and reset accept no checkout paths." },
    paths: { ...executeTool.parameters.paths, required: false },
    code: { ...executeTool.parameters.code, required: false,
      description: "JavaScript function body returning JSON. For cell or fresh, use declarations and a top-level return. Omit for reset." },
  },
};

const changeDirectoryTool: ToolDefinition = {
  name: "cd",
  description: "Set this Code session's default checkout working directory from the next model step. The checkout and all tool permissions stay the same.",
  parameters: {
    path: {
      type: "string",
      description: "Checkout directory, beginning with repo/ or repo for its root. Null or omitted resets the session default.",
    },
  },
};

const pathTools = [
  "read_file",
  "list_directory",
  "glob_files",
  "search_files",
];
const directoryReadTools = ["list_directory", "glob_files", "search_files"];
function usesDefaultCheckoutDirectory(name: string, input: Readonly<Record<string, unknown>>) {
  return directoryReadTools.includes(name) &&
    (input.path === "." || input.path === "./" ||
      input.path === undefined && input.directory === undefined && input.search_path === undefined);
}
const editTools = ["write_file", "edit_file"];
function repositoryPath(value: unknown): string | undefined | null {
  if (value === "repo") return undefined;
  const path = typeof value === "string" && value.startsWith("repo/")
    ? value.slice(5)
    : null;
  return isCodingPath(path) ? path : null;
}

function pathInScope(
  path: string | undefined,
  scope: string | undefined,
): boolean {
  return !scope || path === scope || path?.startsWith(scope + "/") === true;
}

function commandOutputPaths(input: unknown): readonly string[] | null {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > 16) return null;
  const outputs = new Set<string>();
  for (const value of input) {
    const path = repositoryPath(value);
    if (!path || outputs.has(path)) return null;
    outputs.add(path);
  }
  return [...outputs];
}

function toolsForProject(
  project: CodingTurnScope,
  todo: boolean,
): readonly ToolDefinition[] {
  const build = project.mode === "build";
  const files = new Set(build ? [...pathTools, ...editTools] : pathTools);
  const base = resolveToolsForProfile(["exec_file"]).filter(({ name }) =>
    files.has(name)
  ).map((tool) =>
    tool.name === "edit_file" ? withEditFilePatchText(tool) : tool
  );
  const command = build &&
    resolveToolsForProfile(["exec_command"]).find(({ name }) =>
      name === "run_command"
    );
  return [
    ...base,
    ...(!project.delegated && project.authorizeExecution && Deno.build.os === "linux"
      ? [project.evaluateReplCell ? executeWithCells : executeTool] : []),
    codeLspTool,
    ...(build && !project.delegated && project.executeTerminal
      ? [codeTerminalTool]
      : []),
    ...(!project.delegated && ownerQuestionAvailable()
      ? [ownerQuestionTool]
      : []),
    ...(command
      ? [{
        ...command,
        description: project.commandCheckout
          ? "Run a shell command in the repository checkout, including Git history. Use scope or outputs for an isolated command."
          : "Run a shell command in an isolated copy of the checkout. On success, selected output files can be saved as an undoable snapshot.",
        parameters: {
          ...command.parameters,
          cwd: {
            type: "string" as const,
            description:
              "Use repo, repo/subdirectory, or '.' for the selected directory. Defaults to the selected directory.",
          },
          timeout_ms: {
            type: "number" as const,
            description:
              "Timeout in milliseconds, up to 120000. Default 60000.",
          },
          scope: {
            type: "string" as const,
            description:
              "Optional repo/... directory to copy into the sandbox when the full checkout is too large. The working directory must be inside this scope.",
          },
          outputs: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional exact repo/... paths of files to publish after a successful command, including generated binaries or intentional deletions. Up to 16 files and a combined 8 MiB of resulting bytes.",
          },
        },
      }]
      : []),
    // Workers below the operator depth limit get only synchronous new
    // assignments; job management stays with the root Code turn.
    ...(codingDelegationAvailable(project)
      ? [project.delegated ? nestedCodingDelegateTool : codingDelegateTool]
      : []),
    ...(!project.delegated ? [codingDelegateJobTool] : []),
    ...(!project.delegated && project.workingDirectory?.prepareChange ? [changeDirectoryTool] : []),
    ...(todo
      ? resolveToolsForProfile(["todo"]).filter(({ name }) =>
        build || name === "todo_read"
      )
      : []),
    ...(!project.delegated && project.mcpResources?.available(project.classification)
      ? resourceTools
      : []),
    ...(project.classification === "PUBLIC"
      ? resolveToolsForProfile(["web"])
      : []),
  ];
}

export function configureCodingRuntime(options: {
  readonly project: CodingTurnScope;
  readonly config: OrchestratorConfig;
  readonly session: SessionState;
  readonly workspace: Workspace;
  readonly factory: OrchestratorFactory;
  readonly hasStorage: boolean;
  readonly streaming: boolean;
  readonly clipboardClassification: () =>
    import("../../../core/types/classification.ts").ClassificationLevel;
  readonly systemPromptSections?:
    OrchestratorCreateOptions["systemPromptSections"];
  readonly toolExecutor: ToolExecutor;
}): {
  readonly config: OrchestratorConfig;
  readonly close: (preserveBackground?: boolean) => Promise<void>;
  readonly authorizeRestore: (path: string, signal?: AbortSignal) => Promise<boolean>;
  readonly authorizeRead: (
    path: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
  readonly authorizeSavedMutation: (
    name: "write_file" | "edit_file",
    args: Record<string, unknown>,
    result: string,
    signal?: AbortSignal,
  ) => Promise<boolean>;
} {
  const { project, config, session, workspace, factory, toolExecutor } =
    options;
  const delegates = createCodingDelegates(
    factory,
    workspace,
    project,
    options.systemPromptSections,
    session.id,
  );
  const taintCanFlow = () =>
    canFlowTo(config.getSessionTaint?.() ?? session.taint, project.classification);
  const directory = !project.delegated ? project.workingDirectory : undefined;
  const workingDirectory = () => directory ? directory.current() : project.directory;
  const active = (context?: ToolExecutionContext) =>
    !context?.signal?.aborted && context?.isDispatchCurrent?.() !== false &&
    project.isCurrent?.() !== false && project.readProfile?.() !== null &&
    taintCanFlow();
  const githubExecutor = createGitHubToolExecutor(undefined);
  function checkoutDirectory(command = false) {
    try {
      const relative = workingDirectory() ?? (command ? undefined : project.scope);
      if ((relative !== undefined && !isCodingPath(relative)) ||
        !pathInScope(relative, project.scope)) return;
      const physical = relative ? join(project.repository, relative) : project.repository;
      if (Deno.realPathSync(physical) !== physical) return;
      const entry = Deno.lstatSync(physical);
      if (!entry.isDirectory) return;
      return {
        path: relative ? "repo/" + relative : "repo",
        device: entry.dev,
        inode: entry.ino,
      };
    } catch {
      return;
    }
  }
  const mcpAuthority = {
    classification: project.classification,
    retainDeliveryAuthority: project.retainMcpDeliveryAuthority,
    current: () => active(),
    session: () => ({ ...session, taint: config.getSessionTaint?.() ?? session.taint }),
    async reauthorize() {
      await project.reauthorize?.();
      if (!active() || await Deno.realPath(project.repository) !== project.repository) {
        throw Error("The Code checkout is unavailable.");
      }
    },
  };
  const mcpResources = project.delegated ? undefined : project.mcpResources?.forSession(mcpAuthority);
  const reviewed = project.readProfile?.();
  const mcpDocumentation = !project.delegated && reviewed?.definition?.tools
    ? project.mcpDocumentation?.forSession({
      ...mcpAuthority,
      async reauthorize() {
        await mcpAuthority.reauthorize();
        await project.reauthorizeDocumentation?.();
      },
      permitted(name) {
        const profile = project.readProfile?.();
        const declared = profile?.definition?.tools;
        const skill = config.getActiveSkillContext?.() ?? project.activeSkill;
        return !!profile && profile.id === reviewed.id && profile.version === reviewed.version &&
          !!declared && !declared.some((tool) => tool.includes("*")) && declared.includes(name) &&
          (skill?.requiresTools?.includes(name) ?? true);
      },
    })
    : undefined;
  const documentationNames = new Set(mcpDocumentation?.tools.map(({ name }) => name));
  const activeSkill = () => config.getActiveSkillContext?.() ?? project.activeSkill ?? null;
  const permitsWebOperation = (name: string) => {
    const profile = project.readProfile?.();
    const skill = activeSkill();
    return project.classification === "PUBLIC" && profile !== null &&
      (!profile || agentProfilePermitsTool(profile, name)) &&
      (skill?.requiresTools?.includes(name) ?? true);
  };
  const allowDocumentation = permitsWebOperation(documentationGrant);
  const allowBasicFetch = permitsWebOperation("web_fetch");
  const tools = [
    ...toolsForProject(project, options.hasStorage).flatMap((tool) => {
      if (tool.name !== "web_fetch") return [tool];
      if (!allowDocumentation) return allowBasicFetch ? [tool] : [];
      return [{
        ...tool,
        description: allowBasicFetch
          ? tool.description + " For public documentation, add a question to select one relevant same-origin link."
          : "Read public documentation and select one relevant same-origin link for the supplied question.",
        parameters: {
          ...(allowBasicFetch ? tool.parameters : { url: tool.parameters.url }),
          documentation_question: {
            type: "string",
            required: !allowBasicFetch,
            description: allowBasicFetch
              ? "The public documentation topic to look up. Omit for a normal fetch."
              : "The public documentation topic to look up.",
          },
        },
      }];
    }),
    ...mcpDocumentation?.tools ?? [],
  ];
  const names = new Set(tools.map(({ name }) => name));
  const githubPushTarget = names.has("github_repos") ? project.githubPush : undefined;
  // Brokered operations use the same exact-call admission as saved tool reads,
  // without registering the underlying tools or allowing approval fallback.
  const authorizeCall = async (
    call: RecoveryToolCall,
    context?: ToolExecutionContext,
  ) =>
    active(context) && await authorizeSavedToolCalls(
      [call],
      config,
      session,
      undefined,
      context?.signal,
    ) && active(context);
  const authorizePath = async (
    path: string,
    context?: ToolExecutionContext,
    writing = false,
  ) => {
    if (
      !active(context) || checkConfigManaged(path) ||
      !pathInScope(path, project.scope) ||
      (writing && WRITE_PROTECTED_BASENAMES.has(basename(path)))
    ) return false;
    const exact = {
      name: writing ? "write_file" : "read_file",
      args: { path: `repo/${path}` },
    };
    const classification = config.pathClassifier?.classify(exact.args.path)
      .classification;
    if (classification && !canFlowTo(classification, project.classification)) {
      return false;
    }
    return await authorizeCall(exact, context);
  };

  async function authorizeDelegateReport(receipt: CodingJobReceipt, signal?: AbortSignal) {
    const context = { signal };
    const name = codingDelegateJobTool.name;
    const args = { action: "wait", id: receipt.id };
    const profile = project.readProfile?.();
    const offered = tools.filter((tool) => tool.name === name);
    const permitted = config.filterTools?.(offered, config.isOwnerSession?.() ?? false) ?? offered;
    if (!receipt.report || !active(context) || profile === null ||
      (profile && !agentProfilePermitsTool(profile, name, args)) ||
      !filterToolsForActiveSkill(permitted, activeSkill()).length ||
      !await project.authorizeExecution?.() || !await authorizeCall({ name, args }, context)) return false;
    const reviewed = await enforcePostToolResponse(name, config, session, {
      resultText: receipt.report,
      blocked: false,
    });
    return !reviewed.blocked && reviewed.resultText === receipt.report &&
      active(context) && await project.authorizeExecution?.() === true;
  }
  if (!project.delegated && project.authorizeExecution) {
    project.jobScope?.installReportInbox?.((signal) => delegates.collectReports(
      (receipt) => authorizeDelegateReport(receipt, signal),
      () => active({ signal }),
    ).catch(() => []));
  }

  const authorizeScopedRead = (path: string, context?: ToolExecutionContext) => {
    const profile = project.readProfile?.();
    const allowed = profile !== null && (!profile ||
      agentProfilePermitsTool(profile, "read_file", { path: "repo/" + path }));
    const read = tools.filter(({ name }) => name === "read_file");
    return allowed && filterToolsForActiveSkill(read, activeSkill()).length
      ? authorizePath(path, context)
      : Promise.resolve(false);
  };
  directory?.bindAuthority(
    (path) => authorizeScopedRead(path),
    async (text) => {
      if (!active()) return false;
      const taint = config.getSessionTaint?.() ?? session.taint;
      const source_type = "NON_OWNER";
      const result = await config.hookRunner.evaluateHook("PRE_CONTEXT_INJECTION", {
        session: { ...session, taint },
        input: { content: text, source_type },
        auditInput: { source_type },
      });
      return result.allowed && active() && (config.getSessionTaint?.() ?? session.taint) === taint;
    },
  );

  // A plain mutation binds an opaque before-version. This is neither a
  // read_file dispatch nor a grant to publish file contents. Preserve a
  // read denial, but a read approval is unnecessary for this checksum.
  const permitsVersionCheck = async (path: string) => {
    const call = { name: "read_file", args: { path: "repo/" + path } };
    const configured = config.configureToolCall?.(call.name, call.args);
    if (configured && (!configured.isCurrent() || !isDeepStrictEqual(configured.args, call.args))) return false;
    const { input, ctx } = assembleSecurityContext(call, config);
    if (!active() || assessBumpersForToolCall(ctx, config, call) !== null ||
      config.planManager?.isToolBlocked(session.id, call.name, call.args)) return false;
    const result = await evaluatePreToolCallHook(
      config,
      session,
      input,
      { ...input, tool_call: { name: call.name, args: {} } },
    );
    return active() && (configured?.isCurrent() ?? true) &&
      (config.getSessionTaint?.() ?? session.taint) === result.currentTaint &&
      (result.result.action === "REQUIRE_APPROVAL" ||
        result.result.action === "ALLOW" && result.result.allowed);
  };

  // edit_file's pinned patch-text form. It uses the same per-path read and
  // write admission, reservations, project instructions and turn journal as
  // delegated patches, and writes only through restoreSnapshotChanges, which
  // verifies each exact before-version and rolls back on a mismatch.
  const applyPatchText = async (
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string> => {
    const unavailable = "The coding assignment is unavailable.";
    if (
      input.path !== undefined || input.old_text !== undefined ||
      input.new_text !== undefined || input.edits !== undefined
    ) {
      return "Supply either patch alone or path with replacements.";
    }
    const journal = project.beforeFileEdit;
    if (project.mode !== "build" || !journal) {
      return "Apply a patch from a journaled build turn.";
    }
    const parsed = parseCheckoutPatch(input.patch);
    if (!parsed.ok) return "patch verification failed: " + parsed.error;
    const hunks = mapProjectPatchPaths(parsed.value, (path) => {
      const relative = repositoryPath(path);
      return relative && pathInScope(relative, project.scope)
        ? relative
        : null;
    });
    if (!hunks) {
      return "Use repo/... file paths inside the assigned checkout directory that project policy allows to be edited.";
    }
    const paths = [...new Set(checkoutPatchPaths(hunks))];
    const directories = new Set<string | undefined>();
    for (const path of paths) {
      if (delegates.reserved(path)) {
        return "A patch path is held by an active build assignment.";
      }
      try {
        await projectPath(project.repository, path, true);
      } catch {
        return "A patch path is unavailable in this checkout.";
      }
      if (
        !await authorizePath(path, context) ||
        !await authorizePath(path, context, true)
      ) return "A patch path is unavailable under project policy.";
      const parent = dirname(path);
      directories.add(parent === "." ? undefined : parent);
    }
    const instructions = new Set<string>();
    for (const directory of directories) {
      for (const section of await project.pathInstructions?.(directory) ?? []) {
        instructions.add(section);
      }
    }
    if (instructions.size) {
      if (context?.scopedApprovalCurrent) context.onDispatchDenied?.();
      return instructionResult(
        project,
        context,
        [...instructions],
        "Project instructions for these files. Review them and retry the patch.\n\n",
        undefined,
        active,
      );
    }
    const check = () => {
      if (!active(context) || paths.some((path) => delegates.reserved(path))) {
        throw Error(unavailable);
      }
    };
    const success = (summary: readonly { status: string; path: string }[]) =>
      [
        "Success. Updated the following files:",
        ...summary.map(({ status, path }) => `${status} repo/${path}`),
      ].join("\n");
    try {
      await project.reauthorize?.();
      check();
      // Formatting changes only proposed results; each exact before-version
      // stays the write precondition, and it runs before any journal entry.
      const changesRustConfiguration = paths.some((path) =>
        ["Cargo.toml", "rustfmt.toml", ".rustfmt.toml"].includes(basename(path))
      );
      const plan = await prepareProjectPatch(
        project.repository,
        hunks,
        check,
        project.formatOnEdit
          ? (path, text) => changesRustConfiguration && path.endsWith(".rs")
            ? Promise.resolve(text)
            : projectFormattedText(path, text, context?.signal, {
              root: project.repository,
              authorizeRead: (candidate) => authorizeScopedRead(candidate, context),
            })
          : undefined,
      );
      check();
      if (plan.conflicted?.length) {
        return "patch verification failed: " +
          plan.conflicted.map(({ reason }) => reason).join("\n");
      }
      if (!plan.changes.length) return success(plan.summary);
      if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
        return denyExpiredApproval(context);
      }
      for (const { path } of plan.changes) {
        check();
        await journal(path);
      }
      await project.reauthorize?.();
      check();
      if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
        return denyExpiredApproval(context);
      }
      const capture = await beginFileEditCapture(project);
      const result = await restoreSnapshotChanges(
        project.repository,
        plan.changes,
        "redo",
        true,
        check,
        true,
      );
      // A rolled-back or rejected patch records nothing.
      if (result.applied) {
        await capture?.(appliedSnapshotChanges(plan.changes, result.files));
      }
      check();
      if (!result.applied) {
        return "patch rejected: a checkout file changed after the patch was verified; no file was written.\n" +
          ("conflicted" in result && result.conflicted
            ? result.conflicted.map(({ path, reason }) =>
              `repo/${path}: ${reason}`
            ).join("\n")
            : "");
      }
      return success(plan.summary);
    } catch (error) {
      if (error instanceof ProjectSnapshotLimitError) return error.message;
      return active(context)
        ? "The patch could not be safely applied; written files were rolled back where they were unchanged since the write."
        : unavailable;
    }
  };

  const executeScript = async (
    input: Record<string, unknown>,
    context?: ToolExecutionContext,
  ) => {
    const { code, paths, mode } = input;
    if (mode === "cell" || mode === "fresh" || mode === "reset") {
      if (!project.evaluateReplCell || project.delegated || !context?.afterApprovedResponse ||
        !context.signal || !active(context) ||
        paths !== undefined && (!Array.isArray(paths) || paths.length !== 0) ||
        (mode === "reset" ? code !== undefined :
          typeof code !== "string" || !code.trim() || new TextEncoder().encode(code).length > maximumProjectScriptBytes)) {
        return "Supply a pure JavaScript cell without checkout paths, or reset without code.";
      }
      const result = await project.evaluateReplCell(
        mode,
        (previous) => runProjectReplCell(String(code), [], previous, context?.signal),
        () => {
          const profile = project.readProfile?.();
          return active(context) && (!profile || agentProfilePermitsTool(profile, executeTool.name, input));
        },
        context.afterApprovedResponse,
        context.signal,
      );
      return result.ok ? result.value : result.error;
    }
    if (mode !== undefined && mode !== "script") return "Choose a JavaScript execution mode.";
    const unavailable = "The JavaScript inputs or checkout authority are unavailable.";
    if (
      typeof code !== "string" || !code.trim() || code.length > maximumProjectScriptBytes ||
      !Array.isArray(paths) || paths.length < 1 || paths.length > 4 ||
      new Set(paths).size !== paths.length || !paths.every((path) => typeof path === "string")
    ) return "Supply JavaScript and one to four distinct exact checkout file paths.";

    const encoder = new TextEncoder();
    if (encoder.encode(code).length > maximumProjectScriptBytes) {
      return "The JavaScript input exceeded its limit.";
    }
    const checkoutReadAllowed = async (resource: string) => {
      const path = repositoryPath(resource);
      const profile = project.readProfile?.();
      const readTools = runtime.tools?.filter(({ name }) => name === "read_file") ?? [];
      const available = runtime.filterTools?.(readTools, config.isOwnerSession?.() ?? false) ?? readTools;
      const skill = config.getActiveSkillContext?.() ?? project.activeSkill ?? null;
      return !!path && active(context) &&
        filterToolsForActiveSkill(available, skill).length > 0 &&
        (!profile || agentProfilePermitsTool(profile, "read_file", { path: resource })) &&
        !!await project.authorizeExecution?.() && await authorizePath(path, context) && active(context);
    };
    try {
      const inputs: [string, string][] = [];
      const readConfig: OrchestratorConfig = {
        ...runtime,
        hookRunner: { ...runtime.hookRunner, toolApprovalInbox: undefined },
      };
      for (const resource of paths) {
        if (!await checkoutReadAllowed(resource)) return unavailable;
        const path = repositoryPath(resource)!;
        const file = await Deno.lstat(await projectPath(project.repository, path));
        if (!file.isFile || file.size > maximumProjectScriptReadBytes) return unavailable;
        const result = await dispatchSecurityEnforcedToolCall(
          { name: "read_file", args: { path: resource } },
          readConfig,
          session,
          (name, args, execution) => executeFileTool(
            // Only declared file contents enter the script. Reading on its
            // behalf must not mark model-facing instructions as seen.
            { ...project, pathInstructions: undefined },
            toolExecutor,
            name,
            args,
            path,
            () => active(context),
            { ...context, ...execution, signal: context?.signal },
          ),
          {},
          context?.signal,
          session.id,
          undefined,
          () => active(context),
        );
        if (result.blocked || encoder.encode(result.resultText).length > maximumProjectScriptReadBytes) return unavailable;
        inputs.push([resource, result.resultText]);
      }
      for (const resource of paths) {
        if (!await checkoutReadAllowed(resource)) return unavailable;
      }
      const output = await runProjectScript(code, inputs, context?.signal);
      for (const resource of paths) {
        if (!await checkoutReadAllowed(resource)) return unavailable;
      }
      return active(context) ? output : unavailable;
    } catch {
      return unavailable;
    }
  };

  const approvalReview = (name: string, input: Readonly<Record<string, unknown>>) => {
    const allowedKeys = (keys: readonly string[]) => Object.keys(input).every((key) => keys.includes(key));
    const safe = (text: string) =>
      text.isWellFormed() && !/[\p{Cf}]/u.test(text) &&
      !/\{\{\s*secret:/i.test(text) && redactCredentialText(text) === text;
    const pathAllowed = (path: string, writing = false) => {
      const level = config.pathClassifier?.classify("repo/" + path).classification;
      return pathInScope(path, project.scope) && !checkConfigManaged(path) &&
        (!level || canFlowTo(level, project.classification)) &&
        (!writing || !WRITE_PROTECTED_BASENAMES.has(basename(path)) && !delegates.reserved(path));
    };
    if (name === "read_file") {
      const path = repositoryPath(input.path);
      if (!path || !allowedKeys(["path"]) || !pathAllowed(path) || !safe("repo/" + path)) return;
      return { resource: "repo/" + path, paths: [] as string[], command: false };
    }
    if (project.mode !== "build" || !names.has(name)) return;
    // Keep the complete reviewed operation visible. Quotes and newlines
    // use JSON escapes so the UI and CLI render the exact same payload.
    const data = JSON.stringify(input);
    if (data.length > 2_400 || !safe(data)) return;
    const paths: string[] = [];
    let cwd: string | undefined;
    let directory: string | undefined;
    let command = false;
    let patch: ReturnType<typeof mapProjectPatchPaths> | undefined = undefined;
    if (name === "run_command") {
      command = true;
      if (!allowedKeys(["command", "cwd", "scope", "outputs", "timeout_ms"]) ||
        typeof input.command !== "string" || !input.command.trim() || !safe(input.command)) return;
      const timeout = input.timeout_ms ?? 60_000;
      if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 100 || timeout > 120_000) return;
      let workdir: string | undefined | null;
      try {
        workdir = input.cwd === undefined || input.cwd === "."
          ? workingDirectory() : repositoryPath(input.cwd);
      } catch {
        return;
      }
      const scope = input.scope === undefined ? project.scope : repositoryPath(input.scope);
      const outputs = commandOutputPaths(input.outputs);
      if (workdir === null || scope === null || !outputs ||
        (outputs.length && (!project.snapshotDirectory || !project.beforeFileEdit)) ||
        !pathInScope(workdir, scope) || !pathInScope(scope, project.scope) ||
        (workdir && !pathAllowed(workdir)) || (scope && !pathAllowed(scope)) ||
        outputs.some((path) => !pathInScope(path, scope) || !pathAllowed(path, true))) return;
      paths.push(...outputs);
      cwd = workdir;
      directory = scope;
    } else {
      if (!project.beforeFileEdit || project.formatOnEdit) return;
      if (name === "edit_file" && input.patch !== undefined) {
        if (!allowedKeys(["patch"]) || typeof input.patch !== "string" || !safe(input.patch)) return;
        const parsed = parseCheckoutPatch(input.patch);
        if (!parsed.ok) return;
        patch = mapProjectPatchPaths(parsed.value, (path) => repositoryPath(path) || null);
        if (!patch) return;
        paths.push(...new Set(checkoutPatchPaths(patch)));
      } else {
        const path = repositoryPath(input.path);
        if (!path) return;
        if (name === "write_file") {
          if (!allowedKeys(["path", "content"]) || typeof input.content !== "string" || !safe(input.content)) return;
        } else if (name === "edit_file") {
          const edits = parseFileEdits(input);
          if (!allowedKeys(["path", "old_text", "new_text", "edits"]) || !edits.ok ||
            edits.value.some(({ old_text, new_text }) => !safe(old_text) || !safe(new_text))) return;
          if (Array.isArray(input.edits) && input.edits.some((entry) =>
            Object.keys(entry).some((key) => key !== "old_text" && key !== "new_text"))) return;
        } else return;
        paths.push(path);
      }
      if (paths.some((path) => !pathAllowed(path, true))) return;
    }
    const resource = command
      ? JSON.stringify({
        command: input.command,
        cwd: cwd ? "repo/" + cwd : "repo",
        scope: directory ? "repo/" + directory : "repo",
        outputs: paths.map((path) => "repo/" + path),
        timeout_ms: input.timeout_ms ?? 60_000,
      })
      : data;
    if (resource.length > 2_400 || !safe(resource)) return;
    return { resource, paths, command, cwd, directory, patch };
  };

  const approvedVersionLimit = 256 * 1024;
  const readApprovedVersion = async (path: string) => {
    const file = await projectPath(project.repository, path, true);
    const size = await Deno.lstat(file).then(
      (info) => info.size,
      (error) => {
        if (error instanceof Deno.errors.NotFound) return 0;
        throw error;
      },
    );
    if (size > approvedVersionLimit) throw Error("The reviewed file exceeds its limit.");
    const version = await readFileVersion(project.repository, path);
    if ((version?.content.length ?? 0) > Math.ceil(approvedVersionLimit * 4 / 3)) {
      throw Error("The reviewed file exceeds its limit.");
    }
    return {
      digest: createHash("sha256").update(JSON.stringify(version)).digest("hex"),
      exists: version !== null,
      size: version?.content.length ?? 0,
    };
  };

  const runtime: OrchestratorConfig = {
    ...config,
    compactorConfig: { ...config.compactorConfig, continuationHandoff: true },
    recordStepUsage: true,
    sourceBoundMcpResources: !!mcpResources,
    providerRegistry: project.registry,
    spinePath: undefined,
    tools,
    toolPresentation: codingSubagentPresentation,
    githubPushTarget,
    ...(githubPushTarget && {
      toolClassifications: new Map([
        ["github_repos", githubPushTarget.classification],
        ...config.toolClassifications ?? [],
      ]),
    }),
    getCheckoutCommandDirectory(input) {
      try {
        const relative = input.cwd === undefined || input.cwd === "." ? workingDirectory() : repositoryPath(input.cwd);
        const scope = input.scope === undefined ? project.scope : repositoryPath(input.scope);
        if (!active() || relative === null || scope === null ||
          relative !== undefined && !isCodingPath(relative) ||
          !pathInScope(relative, scope) || !pathInScope(scope, project.scope)) return null;
        const path = relative ? join(project.repository, relative) : project.repository;
        if (Deno.realPathSync(path) !== path || !Deno.lstatSync(path).isDirectory) return null;
        return { path, hasFile(operand) {
          if (!isCodingPath(operand) || checkConfigManaged(operand)) return false;
          const target = join(path, operand);
          try {
            if (Deno.realPathSync(target) !== target) return false;
            const entry = Deno.lstatSync(target);
            return entry.isFile && (entry.nlink ?? 1) === 1;
          } catch {
            return false;
          }
        } };
      } catch {
        return null;
      }
    },
    configureToolCall(name, args) {
      const configured = config.configureToolCall?.(name, args);
      const proposed = configured?.args ?? args;
      const command = name === "run_command" && (proposed.cwd === undefined || proposed.cwd === ".");
      if (!command && !usesDefaultCheckoutDirectory(name, proposed)) return configured;
      const directory = checkoutDirectory(command);
      // Freeze the logical checkout path before the shared classifier and
      // dispatcher inspect the request. Never let an unavailable alias
      // reach the generic workspace classifier or filesystem executor.
      return {
        args: directory ? { ...proposed, [command ? "cwd" : "path"]: directory.path } : { ...proposed },
        isCurrent() {
          if (!directory || !active() || configured?.isCurrent() === false) return false;
          const latest = checkoutDirectory(command);
          return latest?.path === directory.path && latest.device === directory.device &&
            latest.inode === directory.inode;
        },
      };
    },
    getExtraTools: undefined,
    getActiveSkillContext() {
      const skill = activeSkill();
      const required = skill?.requiresTools;
      return allowDocumentation && skill && required?.includes(documentationGrant) &&
        !required.includes("web_fetch")
        ? { ...skill, requiresTools: [...required, "web_fetch"] }
        : skill;
    },
    filterTools(available, isOwner) {
      return (config.filterTools?.(available, isOwner) ?? available).filter(
        ({ name }) => names.has(name) &&
          (!documentationNames.has(name) || mcpDocumentation?.available(name)),
      );
    },
    onEvent: project.onEvent,
    isToolSessionCurrent: (id) => id === session.id && active(),
    toolApprovalContext: {
      scopeForCall(name, input) {
        const scope = project.permissionScope;
        const profile = project.readProfile?.();
        const skill = activeSkill();
        if (!scope || project.delegated || !active() || !names.has(name) ||
          (profile && !agentProfilePermitsTool(profile, name, input)) ||
          !(skill?.requiresTools?.includes(name) ?? true)) return;
        const review = approvalReview(name, input);
        if (!review) return;
        const binding = JSON.stringify([
          scope.id, project.mode, project.directory, project.scope,
          profile && [profile.id, profile.version, profile.requestId],
          skill && [
            skill.name, project.activeSkill?.contentHash, skill.requiresTools, skill.networkDomains,
            skill.classificationCeiling,
          ],
        ]);
        return { binding, inbox: { scope: scope.id, resource: review.resource } };
      },
      async prepareScopedCall(name, input) {
        try {
          const review = approvalReview(name, input);
          if (!review) return;
          const checkPaths = async () => {
            if (!active() || !approvalReview(name, input)) return false;
            if (review.command) {
              for (const path of new Set([review.cwd, review.directory])) {
                if (path && !await authorizePath(path)) return false;
                if (!(await Deno.lstat(await projectPath(project.repository, path))).isDirectory) return false;
              }
              // A command review describes a fixed environment; owner-supplied
              // variables are supported by ordinary execution, not this review.
              if (Object.keys(await project.readCommandEnvironment?.() ?? {}).length) return false;
            }
            for (const path of review.paths) {
              if (review.command || review.patch) {
                if (!await authorizePath(path) || !await authorizePath(path, undefined, true)) return false;
              } else if (!await permitsVersionCheck(path)) return false;
            }
            return active();
          };
          if (!await checkPaths()) return;
          const instructionState = new Map<string | undefined, string>();
          if (review.paths.length && project.pathInstructions) {
            const inspect = project.inspectPathInstructions;
            const directories = new Set(review.paths.map((path) => {
              const directory = dirname(path);
              return directory === "." ? undefined : directory;
            }));
            const unavailable = {
              message: "Read the target directory’s project instructions through an authorized checkout read before requesting approval.",
            };
            if (!inspect) return unavailable;
            for (const directory of directories) {
              const state = await inspect(directory);
              if (state.pending) return unavailable;
              instructionState.set(directory, state.fingerprint);
            }
          }
          const versions = new Map<string, string>();
          let bytes = 0;
          for (const path of review.paths) {
            const version = await readApprovedVersion(path);
            bytes += version.size;
            if (bytes > Math.ceil(approvedVersionLimit * 4 / 3)) return;
            if (name === "edit_file" && !review.patch && !version.exists) return;
            versions.set(path, version.digest);
          }
          if (review.patch) {
            const plan = await prepareProjectPatch(project.repository, review.patch, () => {
              if (!active()) throw Error("The Code assignment is unavailable.");
            });
            if (plan.conflicted?.length || !plan.changes.length) return;
          }
          return async () => {
            if (!await checkPaths()) return false;
            for (const [directory, fingerprint] of instructionState) {
              const state = await project.inspectPathInstructions?.(directory);
              if (state?.pending || state?.fingerprint !== fingerprint) return false;
            }
            for (const [path, digest] of versions) {
              if ((await readApprovedVersion(path)).digest !== digest) return false;
            }
            return active();
          };
        } catch {
          return;
        }
      },
      async isCurrent(id) {
        return id === session.id && active() && !!project.permissionScope &&
          await project.permissionScope.current() && active();
      },
    },
    enableStreaming: options.streaming,
    compactBetweenToolBatches: true,
    // Overflow recovery for worker-bounded Code calls re-runs the turn's
    // project authorization (remote access, currency, classification flow).
    async reauthorizeContextOverflow(signal) {
      if (signal?.aborted || !active()) return false;
      try {
        await project.reauthorize?.();
      } catch {
        return false;
      }
      return !signal?.aborted && active();
    },
    systemPromptSections: [
      ...options.systemPromptSections ?? [],
      project.mode === "build"
        ? "Use repository tools to inspect, edit, and verify the solution. Use the project checklist for multi-step work and delegate separable tasks when useful."
        : "Investigate the checkout and report a plan. Delegate focused read-only exploration when useful.",
      "Consult language tooling for supported files.",
      ...(project.classification === "PUBLIC"
        ? [
          "For public documentation use read-only documentation browsing, web search, or fetch a known URL when search is unavailable.",
        ]
        : []),
    ],
    async toolExecutor(name, input, context) {
      const profile = project.readProfile?.();
      if (
        !active(context) || !names.has(name) ||
        (name !== "web_fetch" && profile && !agentProfilePermitsTool(profile, name, input))
      ) {
        return "Tool unavailable in a coding project.";
      }
      if (name === changeDirectoryTool.name) {
        if (!directory?.prepareChange || !context?.afterApprovedResponse ||
          Object.keys(input).some((key) => key !== "path")) {
          return "Choose a checkout directory or reset it.";
        }
        const path = input.path == null ? null : repositoryPath(input.path);
        if (path !== null && !pathInScope(path, project.scope) ||
          path === null && input.path != null) {
          return "Choose a directory inside the Code checkout.";
        }
        try {
          const apply = await directory.prepareChange(path === null ? null : path ?? "");
          const report = path === null
            ? "The default working directory resets from the next model step."
            : `The working directory changes to repo${path ? "/" + path : ""} from the next model step.`;
          context.afterApprovedResponse(async (text) => {
            if (text !== report || !active(context)) {
              throw Error("The Code working directory did not change.");
            }
            await apply();
          });
          return report;
        } catch {
          return "The Code working directory is unavailable.";
        }
      }
      if (name === executeTool.name) return await executeScript(input, context);
      if (name === "list_mcp_resources" || name === "read_mcp_resource") {
        return mcpResources?.(name, input, context) ?? "Error: MCP resources are unavailable.";
      }
      if (documentationNames.has(name) && mcpDocumentation) {
        return await mcpDocumentation.execute(name, input, context);
      }
      if (name === codeTerminalTool.name) {
        if (!project.executeTerminal || typeof input.action !== "string") {
          return "The Code terminal is unavailable.";
        }
        let directory: string | undefined | null;
        try {
          directory = input.path === undefined
            ? input.action === "open" ? workingDirectory() : undefined
            : repositoryPath(input.path);
        } catch {
          return "Choose an available working directory before opening a terminal.";
        }
        const request = {
          action: "terminal_" + input.action,
          terminal: input.terminal,
          rows: input.rows,
          cols: input.cols,
          directory,
          cursor: input.cursor,
          input: input.input,
        };
        if (
          !isCodeTerminalRequest(request) ||
          // Inventory and attachment are owner-client operations only.
          request.action === "terminal_list" || directory === null ||
          ((request.action === "terminal_open" || input.path !== undefined) &&
            !pathInScope(directory, project.scope))
        ) {
          return "Use an authorized Code terminal operation and repository path.";
        }
        if (
          request.action === "terminal_write" &&
          (typeof request.input !== "string" || !request.input ||
            request.input.length > 16_384 || !request.input.isWellFormed() ||
            new TextEncoder().encode(request.input).length > 16_384)
        ) {
          return "Terminal input must contain 1 to 16384 bytes.";
        }
        try {
          await project.reauthorize?.();
          if (!active(context)) return "The Code terminal is unavailable.";
          const call = nativeCodeTerminalCall(
            request,
            codeTerminalModelOutputBytes,
          );
          if (!await authorizeCall(call, context)) {
            return "The Code terminal operation was denied by policy.";
          }
          const output = await project.executeTerminal(request, {
            current: () => active(context),
            signal: context?.signal,
            authorizeRead: (path) => authorizePath(path, context),
          });
          return active(context) ? output : "The Code terminal is unavailable.";
        } catch {
          return "The Code terminal operation could not be completed.";
        }
      }
      if (name === ownerQuestionTool.name) {
        const signal = context?.signal ?? new AbortController().signal;
        return askOwnerQuestions(
          input,
          signal,
          () => active(context),
          async (direction, content) => {
            await project.reauthorize?.();
            if (
              !active(context) || redactCredentialText(content) !== content
            ) return false;
            const metadata = direction === "question"
              ? {
                destination: "owner_chat",
                target_classification: project.classification,
              }
              : { source_type: "OWNER" };
            const decision = await config.hookRunner.evaluateHook(
              direction === "question" ? "PRE_OUTPUT" : "PRE_CONTEXT_INJECTION",
              {
                session: {
                  ...session,
                  taint: config.getSessionTaint?.() ?? session.taint,
                },
                input: { ...metadata, content },
                auditInput: metadata,
              },
            );
            return decision.allowed && decision.action === "ALLOW" &&
              active(context);
          },
          () => {
            try {
              return canFlowTo(
                options.clipboardClassification(),
                project.classification,
              );
            } catch {
              return false;
            }
          },
        );
      }
      if (name === "todo_read" || name === "todo_write") {
        return toolExecutor(name, input, context);
      }
      if (name === "github_repos") return await githubExecutor(name, input, context) ?? "Tool unavailable.";
      if (name === "web_fetch" || name === "web_search") {
        const enhanced = name === "web_fetch" && Object.hasOwn(input, "documentation_question");
        if (name === "web_fetch" &&
          (enhanced ? !allowDocumentation || !permitsWebOperation(documentationGrant) :
            !allowBasicFetch || !permitsWebOperation("web_fetch"))) {
          return "Tool unavailable in a coding project.";
        }
        const current = () => active(context) && permitsWebOperation(documentationGrant);
        const authorizeDocumentation = async (url: string) => {
          if (!current()) return false;
          try {
            if (project.authorizeExecution) {
              if (!await project.authorizeExecution()) return false;
            } else {
              await project.reauthorize?.();
            }
          } catch {
            return false;
          }
          return current() &&
            config.domainClassifier?.classify(url).classification === "PUBLIC" &&
            enforceSkillDomainRestriction(url, () => activeSkill()?.networkDomains ?? null) === null &&
            await authorizeCall({
              name: documentationGrant,
              args: { url: input.url, goal: input.documentation_question },
            }, context) &&
            await authorizeCall({ name: "web_fetch", args: { url } }, context) &&
            current();
        };
        const response = await toolExecutor(name, input, {
          ...context,
          webReadCeiling: "PUBLIC",
          webDocumentation: enhanced ? { current, authorize: authorizeDocumentation } : undefined,
          allowSentinelCapture: false,
          stageSentinelCapture: undefined,
        });
        if (
          name === "web_search" &&
          /^(?:Error:|Search error:|No results found|Web search is not)/.test(
            response,
          )
        ) {
          return response +
            "\nUse web_fetch with a known public documentation URL.";
        }
        return response;
      }
      if (name === codingDelegateJobTool.name) {
        const unavailable = "The coding assignment is unavailable.";
        try {
          await project.reauthorize?.();
          if (!active(context)) return unavailable;
          if (input.action === "preview" || input.action === "apply") {
            const apply = input.action === "apply";
            if (apply && (project.mode !== "build" || !project.beforeFileEdit)) {
              return "Apply a delegated patch from a journaled build turn.";
            }
            const patch = await delegates.patch(input.id);
            if (!patch?.length) return "The delegated patch is unavailable.";
            for (const { path } of patch) {
              if (
                !await authorizePath(path, context) ||
                (apply && (
                  delegates.reserved(path) || !await authorizePath(path, context, true)
                ))
              ) return "A delegated patch path is unavailable under project policy.";
              if (apply) {
                const directory = dirname(path);
                const instructions = await project.pathInstructions?.(
                  directory === "." ? undefined : directory,
                );
                if (instructions?.length) {
                  return instructionResult(
                    project,
                    context,
                    instructions,
                    "Review these project instructions before applying the patch.\n\n",
                    undefined,
                    active,
                  );
                }
              }
            }
            const check = () => {
              if (
                !active(context) ||
                apply && patch.some(({ path }) => delegates.reserved(path))
              ) throw Error(unavailable);
            };
            await project.reauthorize?.();
            const preview = await restoreSnapshotChanges(
              project.repository,
              patch,
              "redo",
              false,
              check,
            );
            if (!apply || ("conflicted" in preview && preview.conflicted?.length)) {
              check();
              return JSON.stringify(preview);
            }
            for (const { path } of patch) {
              check();
              await project.beforeFileEdit?.(path);
            }
            const capture = await beginFileEditCapture(project);
            const result = await restoreSnapshotChanges(
              project.repository,
              patch,
              "redo",
              true,
              check,
              true,
            );
            if (result.applied) {
              await capture?.(appliedSnapshotChanges(patch, result.files));
            }
            check();
            return JSON.stringify(result);
          }
          const report = await delegates.control(
            input.action,
            input.id,
            context?.signal,
          );
          await project.reauthorize?.();
          if (!active(context)) return unavailable;
          if (input.action === "wait" && context?.onResultDelivered) {
            const delivery = context.isResultDeliveryCurrent
              ? { isDispatchCurrent: context.isResultDeliveryCurrent }
              : context;
            await delegates.observeWaitDelivery(
              input.id,
              report,
              () => active(delivery),
              context.onResultDelivered,
            ).catch(() => {});
          }
          return active(context) ? report : unavailable;
        } catch {
          return unavailable;
        }
      }
      if (name === "edit_file" && input.patch !== undefined) {
        return await applyPatchText(input, context);
      }
      let previous: Awaited<ReturnType<typeof delegates.followUp>>;
      if (
        name === codingDelegateTool.name && project.delegated &&
        (input.id !== undefined || input.background !== undefined)
      ) {
        return "A nested assignment starts a new worker and waits for its report.";
      }
      if (name === codingDelegateTool.name && input.id !== undefined) {
        try {
          await project.reauthorize?.();
          if (active(context)) previous = await delegates.followUp(input.id);
        } catch {
          return "The coding assignment cannot be continued.";
        }
        if (!previous || !active(context)) return "The coding assignment cannot be continued.";
      }
      let defaultCommandDirectory: string | undefined;
      if (name === "run_command" && (input.cwd === undefined || input.cwd === ".")) {
        try {
          defaultCommandDirectory = workingDirectory();
        } catch {
          return "Choose an available working directory before running a command.";
        }
      }
      const relative = previous && input.path === undefined
        ? previous.path
        : repositoryPath(
        name === "run_command"
          ? (input.cwd === undefined || input.cwd === "."
            ? (defaultCommandDirectory ? `repo/${defaultCommandDirectory}` : "repo")
            : input.cwd)
          : input.path,
      );
      if (relative === null || !pathInScope(relative, project.scope)) {
        return "Use a repository path beginning with repo/ inside the assigned checkout directory.";
      }
      if (name === "run_command" || name === codeLspTool.name) {
        try {
          if (name === codeLspTool.name && !relative) {
            return "Select one repository file.";
          }
          const entry = await Deno.lstat(
            await projectPath(project.repository, relative),
          );
          if (
            (relative && !await authorizePath(relative, context)) ||
            (name === "run_command" ? !entry.isDirectory : !entry.isFile)
          ) {
            return "Select a valid repository path for this tool.";
          }
          const timeout = input.timeout_ms ?? 60_000;
          if (
            name === "run_command" &&
            (typeof input.command !== "string" || !input.command.trim() ||
              input.command.length > 16_000 ||
              typeof timeout !== "number" || !Number.isSafeInteger(timeout) ||
              timeout < 100 || timeout > 120_000)
          ) {
            return "Use a nonempty command and a timeout from 100 to 120000 milliseconds.";
          }
          const command = name === "run_command";
          const outputs = command ? commandOutputPaths(input.outputs) : [];
          if (!outputs || (outputs.length && !project.snapshotDirectory)) {
            return "Select up to 16 distinct repo/... output file paths.";
          }
          const scope = command && input.scope !== undefined
            ? repositoryPath(input.scope)
            : project.scope;
          if (
            scope === null || !pathInScope(scope, project.scope) ||
            !pathInScope(relative, scope) ||
            outputs.some((path) => !pathInScope(path, scope))
          ) {
            return "Select a sandbox directory that contains the working directory and output paths.";
          }
          const checkout = command && !project.delegated && !project.scope
            ? project.commandCheckout
            : undefined;
          const isolated = !!checkout &&
            (!!scope || outputs.length > 0 || !!context?.scopedApprovalCurrent);
          const metadataOnly = isolated &&
            !await authorizeProjectCommandMount(
              project.repository,
              scope,
              (path) => authorizePath(path, context),
              context?.signal,
            );
          const snapshot = checkout && !metadataOnly ? undefined : await projectSnapshot({
            repository: project.repository,
            directory: scope,
            include: command ? [...outputs] : relative ? [relative] : [],
            authorize: (path) => authorizePath(path, context),
            signal: context?.signal,
          });
          if (!active(context)) return "The coding assignment is unavailable.";
          if (name === codeLspTool.name) {
            if (!snapshot?.files.some(({ path }) => path === relative)) {
              return "The file is unavailable to language tooling.";
            }
            const response = await runCodeLsp(
              project.repository,
              { ...input, path: relative },
              context?.signal,
              snapshot,
            );
            return active(context)
              ? response
              : "The coding assignment is unavailable.";
          }
          if (snapshot && relative && !snapshot.directories.includes(relative)) {
            return "That command directory is unavailable.";
          }
          const before = new Map<string, FileVersion>();
          for (const path of outputs) {
            if (delegates.reserved(path)) {
              return "An output path is held by an active build assignment.";
            }
            if (
              !await authorizePath(path, context) ||
              !await authorizePath(path, context, true)
            ) {
              return "A selected output path is unavailable under the project policy.";
            }
            const parent = dirname(path);
            const instructions = await project.pathInstructions?.(
              parent === "." ? undefined : parent,
            );
            if (instructions?.length) {
              if (context?.scopedApprovalCurrent) context.onDispatchDenied?.();
              return instructionResult(
                project,
                context,
                instructions,
                "Review these project instructions before publishing command outputs.\n\n",
                undefined,
                active,
              );
            }
            const original = await readFileVersion(project.repository, path);
            const entry = snapshot?.files.find((entry) => entry.path === path);
            const captured = entry
              ? {
                content: entry.data.toBase64(),
                mode: entry.mode,
                executable: (entry.mode & 0o100) !== 0,
              }
              : null;
            if (snapshot && !sameFileVersion(captured, original)) {
              return "A selected output changed or was unavailable in the command snapshot.";
            }
            if (original) before.set(path, original);
          }
          if (!active(context)) return "The coding assignment is unavailable.";
          // Session variables are read and authorized at each use.
          let environment: Readonly<Record<string, string>> | undefined;
          try {
            if (project.readCommandEnvironment) {
              await project.reauthorize?.();
              if (!active(context)) {
                return "The coding assignment is unavailable.";
              }
              environment = await project.readCommandEnvironment();
              await project.reauthorize?.();
            }
          } catch {
            return "The Code session environment is unavailable.";
          }
          if (!active(context)) return "The coding assignment is unavailable.";
          if (context?.scopedApprovalCurrent &&
            (Object.keys(environment ?? {}).length || !await context.scopedApprovalCurrent(input))) {
            return denyExpiredApproval(context);
          }
          if (checkout && (!await project.authorizeExecution?.() || !active(context))) {
            return "The Code checkout is unavailable.";
          }
          const finishCheckoutCapture = checkout && !snapshot
            ? await beginCheckoutCommandCapture(project)
            : undefined;
          const response = await runProjectCommand({
            command: input.command as string,
            cwd: relative,
            snapshot,
            checkout: checkout && { ...checkout, isolated, scope, metadataOnly },
            outputs,
            timeoutMs: timeout as number,
            signal: context?.signal,
            environment,
          });
          await finishCheckoutCapture?.();
          if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
            return denyExpiredApproval(context);
          }
          if (!active(context)) return "The coding assignment is unavailable.";
          if (!response.outputs || !project.snapshotDirectory) {
            return response.text;
          }
          try {
            for (const path of outputs) {
              if (!await authorizePath(path, context, true)) {
                return "A selected output path is unavailable under the current project policy.";
              }
            }
            await project.reauthorize?.();
            if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
              return denyExpiredApproval(context);
            }
            const capture = project.beforeFileEdit
              ? await beginFileEditCapture(project)
              : undefined;
            const publication = await applyProjectCommandOutputs(
              project.repository,
              project.snapshotDirectory,
              outputs,
              before,
              response.outputs,
              () => {
                if (
                  !active(context) ||
                  outputs.some((path) => delegates.reserved(path))
                ) {
                  throw Error("The coding assignment is unavailable.");
                }
              },
              project.beforeFileEdit,
            );
            if (capture && publication.applied) {
              // The checked transaction wrote exactly these declared outputs.
              const published = response.outputs;
              await capture(outputs.flatMap((path) => {
                const first = before.get(path) ?? null;
                const last = published.get(path) ?? null;
                return sameFileVersion(first, last) ? [] : [{ path, before: first, after: last }];
              }));
            }
            const notice = publication.conflict
              ? "Command outputs were discarded because a selected checkout file changed."
              : publication.applied
              ? "Published the selected command outputs."
              : "The selected command outputs are unchanged.";
            return notice + "\n" + response.text;
          } catch (error) {
            return (error instanceof ProjectSnapshotLimitError
              ? error.message
              : "The selected command outputs could not be safely published.") +
              "\n" + response.text;
          }
        } catch {
          return "The authorized repository snapshot is unavailable or exceeds its sandbox limits.";
        }
      }
      if (name === codingDelegateTool.name) {
        const { task } = input;
        const role = previous?.role ?? input.role;
        if (
          typeof task !== "string" || !task.trim() || task.length > 24_000 ||
          (role !== "explore" && (role !== "build" || project.mode !== "build")) ||
          (previous && (
            previous.path !== relative ||
            input.role !== undefined && input.role !== previous.role ||
            role === "build" && input.background === true && !previous.child?.isolated
          ))
        ) {
          return "Provide an assignment and a role permitted by the current project mode.";
        }
        try {
          if (
            !(await Deno.lstat(await projectPath(project.repository, relative)))
              .isDirectory
          ) {
            return "Assign the worker a repository directory.";
          }
        } catch {
          return "The assigned directory is unavailable.";
        }
        if (relative && !await authorizePath(relative, context)) {
          return "The assigned directory is unavailable under project policy.";
        }
        if (previous?.status === "running") {
          const authorizeExecution = project.authorizeExecution;
          const sender = project.jobScope?.backgroundAuthority;
          if (input.background !== undefined || !authorizeExecution || !sender) {
            return "The coding assignment cannot be continued.";
          }
          const text = task.trim();
          const current = () => sender.current();
          const authorize = async () => {
            if (!current() || !await authorizeExecution()) return false;
            const metadata = { source_type: "NON_OWNER", operation: "coding_delegate_follow_up" };
            const taint = config.getSessionTaint?.() ?? session.taint;
            if (!canFlowTo(taint, project.classification)) return false;
            const decision = await config.hookRunner.evaluateHook("PRE_CONTEXT_INJECTION", {
              session: { ...session, taint }, input: { ...metadata, content: text }, auditInput: metadata,
            });
            return decision.allowed && decision.action === "ALLOW" &&
              current() && await authorizeExecution();
          };
          try {
            return await delegates.steer(previous, { text, current, authorize }, () => active(context));
          } catch {
            return "The coding assignment cannot be continued.";
          }
        }
        let buildSnapshot;
        if (
          role === "build" && project.jobScope?.backgroundAuthority &&
          (previous?.child?.isolated || input.background === true)
        ) {
          try {
            buildSnapshot = await projectSnapshot({
              repository: project.repository,
              directory: relative,
              authorize: (path) => authorizePath(path, context),
              signal: context?.signal,
            });
          } catch {
            return "The authorized checkout is unavailable for an isolated build.";
          }
        }
        return await delegates.start({
          task,
          role,
          path: relative,
          background: input.background === true,
          buildSnapshot,
          previous,
          signal: context?.signal,
          current: () => active(context),
        });
      }

      if (editTools.includes(name) && delegates.reserved(relative)) {
        return "That path is held by an active build assignment.";
      }

      return await executeFileTool(
        project,
        toolExecutor,
        name,
        input,
        relative,
        (execution) =>
          active(execution) &&
          (!editTools.includes(name) || !delegates.reserved(relative)),
        context,
        (path) => authorizeScopedRead(path, context),
      );
    },
  };
  return {
    config: project.readProfile
      ? withAgentProfileRuntime(runtime, () => {
        const profile = project.readProfile?.();
        const definition = profile?.definition;
        const allowed = definition?.tools;
        // Let the shared catalog route the variant. Dispatch still checks
        // the exact original grant for either plain or enhanced fetch.
        return allowDocumentation && profile && definition &&
            allowed?.includes(documentationGrant) && !allowed.includes("web_fetch")
          ? { ...profile, definition: { ...definition, tools: [...allowed, "web_fetch"] } }
          : profile;
      })
      : runtime,
    close: delegates.close,
    async authorizeSavedMutation(
      name: "write_file" | "edit_file",
      args: Record<string, unknown>,
      result: string,
      signal?: AbortSignal,
    ) {
      const path = repositoryPath(args.path);
      const execution = { signal };
      const profile = project.readProfile?.();
      if (!path || args.patch !== undefined || project.formatOnEdit ||
        !names.has(name) || profile === null ||
        profile && !agentProfilePermitsTool(profile, name, args) ||
        !await authorizePath(path, execution) ||
        !await authorizeCall({ name, args }, execution)) return false;
      const review = await enforcePostToolResponse(name, config, session, {
        resultText: result,
        blocked: false,
      });
      return active(execution) && !review.blocked && review.resultText === result;
    },
    authorizeRestore: (path, signal) => isCodingPath(path)
      ? authorizePath(path, { signal }, true) : Promise.resolve(false),
    authorizeRead: (path, signal) =>
      isCodingPath(path)
        ? authorizePath(path, { signal })
        : Promise.resolve(false),
  };
}

/**
 * Start session-results capture for one live-checkout command. Capture
 * failures are logged and never change the command's own outcome.
 */
async function beginCheckoutCommandCapture(project: CodingTurnScope) {
  try {
    const finish = await project.beginCheckoutCommandCapture?.();
    return finish && (() =>
      finish().catch((err) => {
        log.warn("Code command file capture could not read the checkout after the command", {
          operation: "beginCheckoutCommandCapture", err,
        });
      }));
  } catch (err) {
    log.warn("Code command file capture could not read the checkout before the command", {
      operation: "beginCheckoutCommandCapture", err,
    });
  }
}

/**
 * Start File Rewind capture for one checkout write. Capture failures never
 * change the edit's own outcome; an entry that cannot be recorded is omitted.
 */
async function beginFileEditCapture(project: CodingTurnScope) {
  const record = await project.beginFileEditCapture?.().catch(() => undefined);
  return record &&
    ((changes: readonly SnapshotChange[]) =>
      changes.length ? record(changes).catch(() => {}) : Promise.resolve());
}

/** The entries a successful restoreSnapshotChanges call actually wrote. */
function appliedSnapshotChanges(
  changes: readonly SnapshotChange[],
  files: readonly { path: string; action: string }[],
) {
  return changes.filter(({ path }, index) =>
    files[index]?.path === path && files[index].action !== "unchanged"
  );
}

function denyExpiredApproval(context?: ToolExecutionContext) {
  context?.onDispatchDenied?.();
  return "Error: The scoped tool approval is no longer current.";
}

async function executeFileTool(
  project: CodingTurnScope,
  executor: ToolExecutor,
  name: string,
  input: Record<string, unknown>,
  relative: string | undefined,
  current: (context?: ToolExecutionContext) => boolean,
  context?: ToolExecutionContext,
  authorizeFormatterRead?: (path: string) => Promise<boolean>,
) {
  let instructions: readonly string[] | undefined;
  let directory: string | undefined;
  const writing = name === "write_file" || name === "edit_file";
  if (writing && !relative) return "Select a repository file.";
  try {
    const path = await projectPath(
      project.repository,
      relative,
      name === "write_file",
    );
    if (relative) {
      const info = await Deno.lstat(path).catch((error) => {
        if (error instanceof Deno.errors.NotFound && writing) return undefined;
        throw error;
      });
      if (info && !info.isFile && !info.isDirectory) {
        return "The path is unavailable in this checkout.";
      }
      directory = info?.isDirectory ? relative : dirname(relative);
    }
    if (writing) {
      instructions = await project.pathInstructions?.(
        directory === "." ? undefined : directory,
        () => current(context),
      );
    }
    if (instructions?.length) {
      if (context?.scopedApprovalCurrent) context.onDispatchDenied?.();
      return instructionResult(
        project,
        context,
        instructions,
        "Project instructions for this file. Review them and retry the edit.\n\n",
        undefined,
        current,
      );
    }
    if (!current(context)) return "The coding assignment is unavailable.";
  } catch {
    return "The path is unavailable in this checkout.";
  }
  let attestMutation: ((result: string) => Promise<void>) | undefined;
  if (relative && writing) {
    if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
      return denyExpiredApproval(context);
    }
    try {
      attestMutation = await project.prepareRecoveredFileMutation?.(relative, name, input);
      if (!attestMutation) await project.beforeFileEdit?.(relative);
    } catch (error) {
      return error instanceof ProjectSnapshotLimitError
        ? error.message
        : "The edit could not be safely journaled.";
    }
  }
  const prepared = relative && project.formatOnEdit &&
      (name === "write_file" || name === "edit_file")
    ? await projectFormattedInput(
      project.repository,
      relative,
      name,
      input,
      context?.signal,
      authorizeFormatterRead,
    )
    : input;
  if (context?.scopedApprovalCurrent && !await context.scopedApprovalCurrent(input)) {
    return denyExpiredApproval(context);
  }
  if (!current(context)) return "The coding assignment is unavailable.";
  const allowed = (path: string) => {
    const candidate = path.startsWith(project.repository + "/")
      ? path.slice(project.repository.length + 1)
      : repositoryPath(path);
    return isCodingPath(candidate) && pathInScope(candidate, project.scope);
  };
  const authorize = context?.authorizeRecursiveSearchFile;
  const classify = context?.classifyWorkspaceRead;
  // File Rewind: the exact on-disk before/after of this one write, including
  // formatter output. An unreadable version omits the entry.
  const capture = relative && writing ? await beginFileEditCapture(project) : undefined;
  const captured = capture &&
    await readFileVersion(project.repository, relative!).then(
      (before) => ({ before }),
      () => undefined,
    );
  const result = await executor(name, prepared, {
    ...context,
    ...(authorize && {
      authorizeRecursiveSearchFile: (path: string) =>
        allowed(path) && current(context)
          ? authorize(path)
          : Promise.resolve(null),
    }),
    ...(classify && {
      classifyWorkspaceRead: (path: string) =>
        allowed(path) && current(context) ? classify(path) : null,
    }),
  });
  // Journal the known effect before returning to POST publication or
  // honoring a disconnect. This callback publishes no tool output.
  await attestMutation?.(result).catch(() => {});
  if (capture && captured) {
    const after = await readFileVersion(project.repository, relative!).catch(() => undefined);
    if (after !== undefined && !sameFileVersion(captured.before, after)) {
      await capture([{ path: relative!, before: captured.before, after }]);
    }
  }
  if (!writing) {
    if (!current(context)) return "The coding assignment is unavailable.";
    try {
      instructions = await project.pathInstructions?.(
        directory === "." ? undefined : directory,
        () => current(context),
      );
    } catch {
      return "The path is unavailable in this checkout.";
    }
    if (!current(context)) return "The coding assignment is unavailable.";
  }
  const output = name === "list_directory"
    ? result.split("\n").filter((line) => !/(?:^|\/)\.git\/?$/i.test(line))
      .join("\n")
    : result;
  return instructions?.length
    ? instructionResult(project, context, instructions, "", output, current)
    : output;
}

/**
 * Guidance up to this length is delivered whole, as before. Longer guidance
 * is paged so every page fits below the smallest shared tool-result cap
 * (8K for triggers, 12K default, 16K/20K for commands and reads).
 */
const instructionPageLimit = 7_000;
const instructionPageMinimum = 512;
const instructionPageFooter =
  "\n\nMore project instructions remain. Retry the same request to receive the next part.";

/** End of a bounded chunk, preferring a line boundary and never splitting a surrogate pair. */
function instructionChunkEnd(section: string, start: number, room: number) {
  const limit = start + room;
  if (limit >= section.length) return section.length;
  const line = section.lastIndexOf("\n", limit - 1);
  let end = line >= start + Math.floor(room / 2) ? line + 1 : limit;
  const code = section.charCodeAt(end - 1);
  if (end - 1 > start && code >= 0xd800 && code <= 0xdbff) end--;
  return end;
}

/** A truncated or transformed response cannot acknowledge an incomplete section. */
function instructionResult(
  project: CodingTurnScope,
  context: ToolExecutionContext | undefined,
  instructions: readonly string[],
  intro: string,
  output?: string,
  current?: (context?: ToolExecutionContext) => boolean,
): string {
  const deliveryContext = context?.isResultDeliveryCurrent
    ? { isDispatchCurrent: context.isResultDeliveryCurrent }
    : context;
  const tail = output === undefined ? "" : "\n\n";
  const progress = project.pathInstructionProgress;
  const markPage = project.markPathInstructionPage;
  const whole = intro + instructions.join("\n\n") + tail;
  if (
    !progress || !markPage ||
    (whole.length <= instructionPageLimit &&
      instructions.every((section) => progress(section) === 0))
  ) {
    const accept = (text: string) => {
      if (text.startsWith(whole) && (!current || current(deliveryContext))) {
        project.markPathInstructionsDelivered?.(instructions);
      }
    };
    context?.onResultDelivered?.(accept);
    return whole + (output ?? "");
  }
  // One bounded page of the still-unreceived text, in section order. Each
  // part names its source and exact character range so a continued section
  // keeps its context.
  const pages: { section: string; start: number; end: number }[] = [];
  const parts: string[] = [];
  let room = instructionPageLimit - intro.length - instructionPageFooter.length - tail.length;
  let more = false;
  for (const section of instructions) {
    const total = section.length;
    const start = Math.min(Math.max(progress(section), 0), total);
    if (start >= total) continue;
    if (more) break;
    const newline = section.indexOf("\n");
    const source = (newline > 0 ? section.slice(0, newline) : "Project instructions")
      .replace(/:$/, "");
    const available = room - 2 * source.length - 96;
    if (pages.length && available < instructionPageMinimum) {
      more = true;
      break;
    }
    const end = instructionChunkEnd(
      section,
      start,
      Math.max(available, instructionPageMinimum),
    );
    const part = `[${source}, characters ${start + 1}-${end} of ${total}]\n` +
      section.slice(start, end) +
      `\n[End of ${source}${end < total ? " part; it continues in the next result" : ""}]`;
    parts.push(part);
    pages.push({ section, start, end });
    room -= part.length + 2;
    if (end < total) more = true;
  }
  const guidance = intro + parts.join("\n\n") +
    (more ? instructionPageFooter : "") + tail;
  context?.onResultDelivered?.((text) => {
    // Only the exact page, received whole and still current, advances.
    if (!text.startsWith(guidance) || (current && !current(deliveryContext))) return false;
    for (const { section, start, end } of pages) {
      if (!markPage(section, start, end)) return false;
    }
    return pages.length > 0;
  });
  return guidance + (output ?? "");
}
