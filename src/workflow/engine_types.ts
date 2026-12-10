/**
 * Workflow execution options and task results.
 *
 * @module
 */

import type { ClassificationLevel } from "../core/types/classification.ts";
import type { WorkflowContext } from "./context.ts";
import type { StepEventCallback } from "./engine_events.ts";
import type { ScopedPauseController } from "./healing/scoped_pause.ts";
import type { RuntimeDeviation } from "./healing/types.ts";
import type { WorkflowDefinition } from "./types.ts";

/** Tool executor function signature (matches existing ToolExecutor). */
export type WorkflowToolExecutor = (
  name: string,
  input: Record<string, unknown>,
  signal?: AbortSignal,
  mcpTarget?: import("../core/types/tool.ts").McpToolTarget,
) => Promise<string>;

/** Options for executing a workflow. */
export interface ExecuteWorkflowOptions {
  /** Trusted ID shared with the live run registry and terminal receipt. */
  readonly runId?: string;
  /** Parsed workflow definition. */
  readonly definition: WorkflowDefinition;
  /** Initial input data for the workflow context. */
  readonly input?: Readonly<Record<string, unknown>>;
  /** Tool executor for dispatching call/run tasks. */
  readonly toolExecutor: WorkflowToolExecutor;
  /** Current session taint level getter. */
  readonly getSessionTaint?: () => ClassificationLevel;
  /** Resolver for sub-workflows by name. */
  readonly resolveSubWorkflow?: (
    name: string,
  ) => Promise<WorkflowDefinition | null>;
  /** Current recursion depth (internal — do not set). */
  readonly depth?: number;
  /** Whether shell/script run tasks are allowed (default: true). */
  readonly allowShellExecution?: boolean;
  /** Abort signal for cancellation from registry. */
  readonly signal?: AbortSignal;
  /** Async pause checkpoint called between tasks. */
  readonly checkPause?: () => Promise<void>;
  /** Callback to report task progress to the registry. */
  readonly satisfyTask?: (
    taskIndex: number,
    taskName: string,
  ) => Promise<boolean>;
  readonly onTaskProgress?: (taskIndex: number, taskName: string) => void;
  /** Optional callback for rich step-level event emission (self-healing). */
  readonly onStepEvent?: StepEventCallback;
  /** Optional scoped pause controller (self-healing). */
  readonly scopedPause?: ScopedPauseController;
  /** Optional callback to record runtime deviations (self-healing). */
  readonly recordDeviation?: (deviation: RuntimeDeviation) => void;
}

/** Result type for engine operations. */
export type EngineResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/** Internal result from a single task execution. */
export interface TaskResult {
  readonly context: WorkflowContext;
}
