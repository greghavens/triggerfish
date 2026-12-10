/**
 * Subagent factory builder.
 *
 * Wraps an OrchestratorFactory to spawn isolated agents that process
 * a task prompt and return the agent's text response.
 * @module
 */

import { withExactToolApprovalRun } from "../../../core/tool_approval_service.ts";
import type { SubagentModelSelection } from "../../../agent/providers/subagent_model.ts";
import { runCodingCliWorker } from "../../../exec/coding_cli_worker.ts";
import type { CodingCliSelection } from "../../../core/coding_cli_selection.ts";
import type { Workspace } from "../../../exec/workspace_types.ts";
import {
  bindLiveExecution,
  type ExecutionTraceScope,
  type ExecutionTraceTerminalStatus,
  openExecutionTraces,
} from "../../../core/execution_traces.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import type { ToolDispatchOutcome } from "../../../core/types/orchestrator.ts";
import type { OrchestratorFactory } from "../../../scheduler/service_types.ts";
import {
  delegatedSubagentIdentity,
  type DelegatedSubagentRecovery,
} from "./delegated_agent_recovery.ts";

const log = createLogger("delegated-execution");
const subagentContract = [
  "## Delegated assignment",
  "Complete the assigned task in the shared workspace. An assignment may include a task name and context supplied by the parent.",
  "Follow the task's constraints and respect changes made by other agents. Report what you completed, what you verified, and any blockers to the parent.",
].join("\n");

/** Options for building a subagent factory. */
export interface SubagentFactoryOptions {
  /** Maximum agent loop iterations per subagent. Defaults to global MAX_TOOL_ITERATIONS. */
  readonly maxIterations?: number;
  /**
   * Parent workspace to reuse for subagent sessions.
   * When provided, the subagent shares the parent's workspace and sandbox
   * boundary instead of creating a fresh isolated workspace.
   */
  readonly workspace?: Workspace;
  /** Private operator metadata store for delegated tool dispatch receipts. */
  readonly executionTracePath?: string;
}

/** Per-call spawn options that override factory defaults. */
export interface SubagentSpawnOptions {
  /** Override the factory-level maxIterations for this specific spawn. */
  readonly maxIterations?: number;
  /** Internal execution anchor and authorized runner, never parsed from model arguments. */
  readonly recovery?: DelegatedSubagentRecovery;
  readonly signal?: AbortSignal;
  readonly model?: SubagentModelSelection;
  readonly codingCli?: CodingCliSelection;
}

/**
 * Build a subagent factory that uses OrchestratorFactory to spawn isolated agents.
 *
 * Each call creates a fresh orchestrator + session and processes the task prompt,
 * returning the agent's text response.
 *
 * The returned function accepts an optional third argument to override factory
 * defaults on a per-call basis (e.g. adaptive iteration budget for explore).
 */
export function buildSubagentFactory(
  orchFactory: OrchestratorFactory,
  opts?: SubagentFactoryOptions,
): (
  task: string,
  tools?: string,
  spawnOpts?: SubagentSpawnOptions,
) => Promise<string> {
  return async (
    task: string,
    tools?: string,
    spawnOpts?: SubagentSpawnOptions,
  ): Promise<string> => {
    const maxIterations = spawnOpts?.maxIterations ?? opts?.maxIterations;
    const recovery = spawnOpts?.recovery;
    const model = spawnOpts?.model;
    const cli = spawnOpts?.codingCli;
    if (cli && (recovery || model || tools !== undefined)) {
      return "Error: Invalid coding CLI assignment.";
    }
    const toolNames = tools === undefined ? undefined : [
      ...new Set(tools.split(",").map((name) => name.trim()).filter(Boolean)),
    ];
    if (
      spawnOpts?.signal?.aborted || (cli && !cli.isCurrent()) || (model && (recovery || !model.isCurrent()))
    ) {
      return "Error: The subagent assignment is no longer authorized.";
    }
    const identity = recovery && await delegatedSubagentIdentity(
      recovery.parentSessionId,
      recovery.executionId,
    );
    const runId = identity?.executionId ?? crypto.randomUUID();
    const native = cli ? undefined : await orchFactory.create(
      identity?.channelId ?? "subagent",
      {
        delegatedKind: "subagent",
        systemPromptSections: [subagentContract],
        ...(toolNames !== undefined && { subagentToolNames: toolNames }),
        ...(model && { subagentModel: model, ceiling: model.classification }),
        ...(opts?.executionTracePath && { executionChecklistRunId: runId }),
        maxIterations,
        workspace: opts?.workspace,
        ...(identity && recovery && {
          recoverySessionId: identity.sessionId,
          delegatedObservationSource: {
            parentSessionId: recovery.parentSessionId,
            executionId: recovery.executionId,
          },
        }),
        ...(recovery?.targetClassification !== undefined && {
          ceiling: recovery.targetClassification,
        }),
      },
    );
    if (identity && identity.sessionId !== native?.session.id) {
      return "Sub-agent error: Trusted recovery session could not be restored.";
    }
    const trace = opts?.executionTracePath
      ? openExecutionTraces(opts.executionTracePath)
      : undefined;
    const traceScope: ExecutionTraceScope = {
      role: "delegated",
      runId,
      sessionId: native?.session.id ?? runId,
      ...(cli && { classification: cli.classification }),
      ...(recovery && { sourceId: recovery.parentSessionId }),
    };
    const ceiling = cli?.classification ?? model?.classification ?? recovery?.targetClassification ??
      native!.session.taint;
    let admitted = false;
    let terminal: ExecutionTraceTerminalStatus | undefined;
    let live: ReturnType<typeof bindLiveExecution> | undefined;
    try {
      const receipt = trace?.admit(traceScope);
      if (trace && !receipt) {
        return "Sub-agent error: The execution trace identity could not be admitted.";
      }
      if (receipt?.operatorCancelled) {
        return "Sub-agent error: Run cancelled by operator.";
      }
      if (receipt?.status === "completed") {
        return "Sub-agent error: This execution already finished.";
      }
      if (opts?.executionTracePath && trace) {
        live = bindLiveExecution(
          opts.executionTracePath,
          traceScope,
          spawnOpts?.signal,
          ceiling,
        );
      }
      admitted = trace !== undefined;
      if (cli) {
        const result = await runCodingCliWorker(cli, task, live?.signal ?? spawnOpts?.signal);
        if (live?.cancelled) return "Sub-agent error: Run cancelled by operator.";
        terminal = spawnOpts?.signal?.aborted ? "interrupted" : result.startsWith("Error:") ? "failed" : "completed";
        return result;
      }
      const { orchestrator, session } = native!;
      const options = {
        session,
        message: task,
        targetClassification: ceiling,
        signal: live?.signal ?? spawnOpts?.signal,
        ...(trace && {
          workerBoundary: trace.workerBoundary(traceScope, ceiling),
          onToolDispatchOutcome: (entry: ToolDispatchOutcome) => {
            trace.appendNext(traceScope, entry, entry.approvedPayload);
          },
        }),
      };
      const result = recovery && identity
        ? await withExactToolApprovalRun(
          { runId: identity.executionId, sessionId: session.id },
          () => recovery.run(identity.executionId, orchestrator, options),
        )
        : await orchestrator.executeAgentTurn(options);
      if (model && !model.isCurrent()) {
        return "Error: The subagent assignment is no longer authorized.";
      }
      if (live?.cancelled) return "Sub-agent error: Run cancelled by operator.";
      if (result.ok) terminal = "completed";
      if (!result.ok) return `Sub-agent error: ${result.error}`;
      return result.value.response;
    } finally {
      live?.release();
      if (trace) {
        try {
          if (!recovery) {
            terminal ??= spawnOpts?.signal?.aborted ? "interrupted" : "failed";
          }
          if (admitted && terminal) {
            trace.finish(traceScope, terminal, native?.getSessionTaint() ?? ceiling);
          }
        } catch {
          log.warn("Could not finalize delegated execution trace");
        } finally {
          trace.close();
        }
      }
    }
  };
}
