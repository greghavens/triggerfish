/**
 * Tool executor dispatch handlers — subsystem chains, agent tools, and filesystem routing.
 *
 * Contains the subsystem executor chain builders, agent tool dispatchers,
 * and filesystem tool routing used by the main executor factory.
 *
 * @module
 */

import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import { createTodoToolExecutor } from "../../../tools/mod.ts";
import { createWebToolExecutor } from "../../../tools/web/mod.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import { isCodingCliAgent, parseCodingCliSelection } from "../../../core/coding_cli_selection.ts";

import type {
  SubsystemExecutor,
  ToolExecutorOptions,
} from "./executor_types.ts";

import {
  enumerateDirectoryContents,
  executeLogRead,
  invokeShellCommand,
  loadFileContent,
  loadFileContentJailed,
  modifyFileContent,
  modifyFileContentJailed,
  persistFileContent,
  persistFileContentJailed,
  queryFilesystem,
} from "./executor_filesystem.ts";
import { scanNetworkTarget } from "./executor_network.ts";
import { globWorkspaceFiles } from "./executor_workspace_glob.ts";

import {
  type CwdTracker,
  resolveAgainstCwd,
  syncCwdAfterCommand,
} from "./executor_cwd.ts";

// ─── Subsystem dispatch chain ────────────────────────────────────────────────

/** Build the first half of the subsystem executor chain. */
export function buildCoreSubsystems(
  opts: ToolExecutorOptions,
  todoExecutor: SubsystemExecutor | null,
): (SubsystemExecutor | null | undefined)[] {
  return [
    todoExecutor,
    opts.memoryExecutor,
    opts.planExecutor,
    opts.browserExecutor,
    opts.tidepoolExecutor,
    opts.sessionExecutor,
    opts.imageExecutor,
    opts.exploreExecutor,
    opts.googleExecutor,
    opts.githubExecutor,
    opts.caldavExecutor,
    opts.notionExecutor,
    opts.xExecutor,
    opts.obsidianExecutor,
  ];
}

/** Build the second half of the subsystem executor chain. */
export function buildExtendedSubsystems(
  opts: ToolExecutorOptions,
  webExecutor: SubsystemExecutor,
): (SubsystemExecutor | null | undefined)[] {
  return [
    opts.llmTaskExecutor,
    opts.summarizeExecutor,
    opts.healthcheckExecutor,
    opts.claudeExecutor,
    opts.mcpExecutor,
    opts.pluginExecutor,
    opts.pluginToolExecutor,
    opts.secretExecutor,
    opts.triggerExecutor,
    opts.triggerManageExecutor,
    opts.skillExecutor,
    opts.releaseNotesExecutor,
    opts.simulateExecutor,
    opts.teamExecutor,
    opts.workflowExecutor,
    opts.sshExecutor,
    opts.configManageExecutor,
    opts.mcpManageExecutor,
    opts.daemonManageExecutor,
    opts.spineManageExecutor,
    webExecutor,
  ];
}

/**
 * Try each optional subsystem executor in priority order.
 * Returns the first non-null result, or null if none matched.
 */
export async function dispatchToSubsystems(
  chain: (SubsystemExecutor | null | undefined)[],
  name: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
): Promise<string | null> {
  for (const executor of chain) {
    if (!executor) continue;
    const result = await executor(name, input, context);
    if (result !== null) return result;
  }
  return null;
}

// ─── Agent tool handlers ─────────────────────────────────────────────────────

/** Handle subagent tool call. */
export async function dispatchSubagentTask(
  input: Record<string, unknown>,
  factory: NonNullable<ToolExecutorOptions["subagentFactory"]>,
  context?: ToolExecutionContext,
): Promise<string> {
  const task = input.task;
  if (typeof task !== "string" || task.length === 0) {
    return "Error: subagent requires a non-empty 'task' argument (string).";
  }
  const { agent, backend, model, reasoning, task_name: taskName, context: taskContext, tools } = input;
  const cli = isCodingCliAgent(agent);
  const cliOptions = cli ? parseCodingCliSelection(agent, { backend, model, reasoning }) : undefined;
  if (
    (agent !== undefined && agent !== "claude" && agent !== "codex" && !cli) ||
    (cli && (!cliOptions || tools !== undefined)) ||
    (!cli && (backend !== undefined || model !== undefined || reasoning !== undefined)) ||
    (taskName !== undefined &&
      (typeof taskName !== "string" ||
        !/^[a-z][a-z0-9_]{0,63}$/.test(taskName))) ||
    (taskContext !== undefined &&
      (typeof taskContext !== "string" || taskContext.length > 16_000)) ||
    (tools !== undefined && (typeof tools !== "string" || tools.length > 4096))
  ) return "Error: Invalid subagent assignment.";
  const authority = context?.subagentAuthority;
  if (agent && !authority?.isCurrent()) {
    return "Error: Selecting a subagent model requires the authorized owner session.";
  }
  if (cli && authority?.classification !== "PUBLIC") {
    if (!context?.toolApprovalRequestId || !await context.reauthorizeOwnerApproval?.() ||
      !authority?.isCurrent()) {
      return "Error: The owner must approve sharing this assignment with the coding CLI.";
    }
  }
  const requestedTools = typeof tools === "string" ? tools : undefined;
  const message = taskName === undefined && taskContext === undefined
    ? task
    : JSON.stringify({ name: taskName, task, context: taskContext });
  try {
    return await factory(message, requestedTools, {
      signal: context?.signal,
      ...(authority && (agent === "claude" || agent === "codex") &&
        { model: { ...authority, agent } }),
      ...(authority && cliOptions && { codingCli: { ...cliOptions, isCurrent: authority.isCurrent } }),
    });
  } catch (err) {
    if (agent) {
      return "Error: The requested subagent model is unavailable for this assignment.";
    }
    return `Error spawning sub-agent: ${
      err instanceof Error ? err.message : String(err)
    }`;
  }
}

/** Handle agents_list tool call. */
export function listRegisteredAgents(registry: LlmProviderRegistry): string {
  const defaultProvider = registry.getDefault();
  return JSON.stringify({
    default: defaultProvider?.name ?? "none",
    note:
      "Use 'llm_task' with 'model' parameter to target a specific provider.",
  });
}

/** Dispatch agent-specific tools (subagent, agents_list). */
export function dispatchAgentTool(
  name: string,
  input: Record<string, unknown>,
  opts: ToolExecutorOptions,
  context?: ToolExecutionContext,
): Promise<string> | string | null {
  if (name === "subagent") {
    return opts.subagentFactory
      ? dispatchSubagentTask(input, opts.subagentFactory, context)
      : "Sub-agent spawning is not available in this context.";
  }
  if (name === "agents_list") {
    return opts.providerRegistry
      ? listRegisteredAgents(opts.providerRegistry)
      : "No provider registry available.";
  }
  return null;
}

// ─── Filesystem dispatch helpers ─────────────────────────────────────────────

/** Return a copy of `input` with `pathKey` resolved against the CWD tracker. */
function resolveFilesystemInput(
  input: Record<string, unknown>,
  cwdTracker: CwdTracker,
  pathKey = "path",
): Record<string, unknown> {
  const raw = input[pathKey];
  if (typeof raw !== "string" || raw.length === 0) return input;
  const resolved = resolveAgainstCwd(cwdTracker, raw);
  if (resolved === raw) return input;
  return { ...input, [pathKey]: resolved };
}

/** Parse exit code from the formatted command result string. */
function parseExitCode(result: string): number {
  const match = result.match(/^\[exit code: (\d+)/);
  return match ? Number(match[1]) : -1;
}

/** Run a command, then update the CWD tracker if a `cd` was detected. */
async function invokeCommandWithCwdTracking(
  input: Record<string, unknown>,
  execTools: ToolExecutorOptions["execTools"],
  cwdTracker: CwdTracker,
  signal?: AbortSignal,
): Promise<string> {
  const hasExplicitCwd = typeof input.cwd === "string" && input.cwd.length > 0;
  const resolved = (!hasExplicitCwd && cwdTracker.workingDir !== ".")
    ? { ...input, cwd: cwdTracker.workingDir }
    : input;
  const result = await invokeShellCommand(resolved, execTools, signal);
  const command = (input.command ?? input.cmd) as string | undefined;
  if (command && !hasExplicitCwd) {
    syncCwdAfterCommand(cwdTracker, command, parseExitCode(result));
  }
  return result;
}

/** Dispatch filesystem tools. Returns null if not matched. */
export function dispatchFilesystemTool(
  name: string,
  input: Record<string, unknown>,
  opts: ToolExecutorOptions,
  cwdTracker: CwdTracker,
  context?: ToolExecutionContext,
): Promise<string> | null {
  const sandbox = opts.filesystemSandbox;
  const jail = opts.jail;
  switch (name) {
    case "read_file":
      return jail
        ? loadFileContentJailed(
          resolveFilesystemInput(input, cwdTracker),
          jail,
          sandbox,
        )
        : loadFileContent(
          resolveFilesystemInput(input, cwdTracker),
          sandbox,
        );
    case "write_file":
      return jail
        ? persistFileContentJailed(
          resolveFilesystemInput(input, cwdTracker),
          jail,
        )
        : persistFileContent(
          resolveFilesystemInput(input, cwdTracker),
          opts.execTools,
          sandbox,
        );
    case "list_directory":
      return enumerateDirectoryContents(
        resolveFilesystemInput(input, cwdTracker),
        sandbox,
      );
    case "run_command":
      return invokeCommandWithCwdTracking(input, opts.execTools, cwdTracker, context?.signal);
    case "nmap_scan":
      return scanNetworkTarget(input);
    case "search_files":
      return queryFilesystem(
        resolveFilesystemInput(input, cwdTracker),
        sandbox,
        context?.authorizeRecursiveSearchFile,
        context?.classifyRecursiveSearchResponse,
      );
    case "glob_files":
      return globWorkspaceFiles(input, sandbox, context?.classifyWorkspaceRead);
    case "edit_file":
      return jail
        ? modifyFileContentJailed(
          resolveFilesystemInput(input, cwdTracker),
          jail,
        )
        : modifyFileContent(
          resolveFilesystemInput(input, cwdTracker),
          sandbox,
        );
    case "log_read":
      return executeLogRead(name, input).then((r) =>
        r ?? "No log files found or logs are empty."
      );
    default:
      return null;
  }
}

/** Create the todo tool executor from options. */
export function buildTodoExecutor(
  opts: ToolExecutorOptions,
): SubsystemExecutor | null {
  return opts.todoManager ? createTodoToolExecutor(opts.todoManager) : null;
}

// ─── Shared tool factories ───────────────────────────────────────────────────

/** Create the web tool executor from options. */
export function buildWebExecutor(opts: ToolExecutorOptions): SubsystemExecutor {
  return createWebToolExecutor({
    searchProvider: opts.searchProvider,
    webFetcher: opts.webFetcher,
    getActiveSkillDomains: opts.skillContextTracker
      ? () => {
        const active = opts.skillContextTracker!.getActive();
        if (!active) return null;
        return active.networkDomains;
      }
      : undefined,
  });
}
