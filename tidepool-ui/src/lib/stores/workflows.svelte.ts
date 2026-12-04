/**
 * Workflows store — saved workflows, active runs, selection.
 */

import { SvelteMap } from "svelte/reactivity";
import type {
  WorkflowActiveRun,
  WorkflowListEntry,
  WorkflowRunHistoryEntry,
  WorkflowRunLogEntry,
} from "../types.js";
import { isConnected, onTopic, send } from "./websocket.svelte.js";

/** Saved workflow definitions. */
let _workflows: WorkflowListEntry[] = $state([]);

/** Active runs. */
let _activeRuns: WorkflowActiveRun[] = $state([]);

let workflowView = $state<"history" | "saved">("history");

export function getWorkflowView() { return workflowView; }

export function selectSavedWorkflows(): void {
  workflowView = "saved";
  _selectedWorkflow = null;
  _workflowDetail = null;
  requestWorkflowList();
}

/** Selected workflow name. */
let _selectedWorkflow: string | null = $state(null);

/** Selected workflow detail data. */
let _workflowDetail: Record<string, unknown> | null = $state(null);

let history: WorkflowRunHistoryEntry[] | null = $state(null);
const liveLogs = new SvelteMap<string, WorkflowRunLogEntry[]>();
const savedLogs = new SvelteMap<string, WorkflowRunLogEntry[] | null>();
const starts = new SvelteMap<string, { pending: boolean; error?: string }>();

type WorkflowScheduleResult = { ok: true } | { ok: false; error: string };
const pendingSchedules = new Map<string, (result: WorkflowScheduleResult) => void>();

/** Get saved workflow definitions. */
export function getWorkflows(): WorkflowListEntry[] {
  return _workflows;
}

/** Get active runs. */
export function getActiveRuns(): WorkflowActiveRun[] {
  return _activeRuns;
}

/** Get selected workflow name. */
export function getSelectedWorkflow(): string | null {
  return _selectedWorkflow;
}

/** Get selected workflow detail data. */
export function getWorkflowDetail(): Record<string, unknown> | null {
  return _workflowDetail;
}

export function getRunHistory(): WorkflowRunHistoryEntry[] | null {
  return history;
}

export function getRunLog(runId: string, live = false): WorkflowRunLogEntry[] | null | undefined {
  return (live ? liveLogs : savedLogs).get(runId);
}

export function getWorkflowStart(name: string): { pending: boolean; error?: string } | undefined {
  return starts.get(name);
}

/** Request workflow list. */
export function requestWorkflowList(): void {
  send({ topic: "workflows", action: "list_workflows" });
}

/** Request workflow detail. */
export function requestWorkflowDetail(name: string): void {
  workflowView = "saved";
  _selectedWorkflow = name;
  _workflowDetail = null;
  history = null;
  send({ topic: "workflows", action: "get_workflow", payload: { name } });
  requestWorkflowHistory();
}

export function selectRunHistory(): void {
  if (workflowView === "history") return;
  workflowView = "history";
  _selectedWorkflow = null;
  _workflowDetail = null;
  history = null;
  requestWorkflowHistory();
}

/** Request active runs. */
export function requestActiveRuns(): void {
  send({ topic: "workflows", action: "list_active" });
}

/** Start a workflow. */
export function startWorkflow(name: string): void {
  if (starts.get(name)?.pending) return;
  if (!isConnected()) {
    starts.set(name, { pending: false, error: "Gateway disconnected." });
    return;
  }
  starts.set(name, { pending: true });
  send({ topic: "workflows", action: "start", payload: { name } });
}

/** Control a run (pause, unpause, stop). */
export function controlRun(
  runId: string,
  action: "pause" | "unpause" | "stop",
): void {
  send({ topic: "workflows", action: "control", payload: { runId, action } });
}

/** Delete a saved workflow. */
export function deleteWorkflow(name: string): void {
  send({ topic: "workflows", action: "delete_workflow", payload: { name } });
}

/** Schedule a workflow as a cron job. */
export function scheduleWorkflow(name: string, expression: string): Promise<WorkflowScheduleResult> {
  if (!isConnected()) return Promise.resolve({ ok: false, error: "Gateway disconnected." });
  const requestId = crypto.randomUUID();
  return new Promise((resolve) => {
    pendingSchedules.set(requestId, resolve);
    send({ topic: "workflows", action: "schedule", requestId, payload: { name, expression } });
  });
}

/** Request run history for a workflow. */
function requestWorkflowHistory(): void {
  send({
    topic: "workflows",
    action: "get_history",
    payload: { workflowName: _selectedWorkflow ?? undefined },
  });
}

export function requestRunLog(runId: string): void {
  savedLogs.delete(runId);
  send({ topic: "workflows", action: "get_run_log", payload: { runId } });
}

/** Subscribe to live updates. */
export function subscribeLive(): void {
  send({ topic: "workflows", action: "subscribe_live" });
  requestWorkflowList();
  if (_selectedWorkflow) requestWorkflowDetail(_selectedWorkflow);
  else requestWorkflowHistory();
}

/** Unsubscribe from live updates. */
export function unsubscribeLive(): void {
  send({ topic: "workflows", action: "unsubscribe_live" });
}

function handleRunEvent(event: Record<string, unknown>): void {
  const runId = event.runId as string;
  switch (event.type) {
    case "run_started":
      requestActiveRuns();
      break;
    case "run_stopped":
    case "run_completed":
      liveLogs.delete(runId);
      requestActiveRuns();
      break;
    case "run_paused":
    case "run_unpaused":
    case "task_progress": {
      const index = _activeRuns.findIndex((run) => run.runId === runId);
      if (index < 0) return;
      const run = _activeRuns[index];
      _activeRuns[index] = {
        ...run,
        currentTaskIndex: (event.currentTaskIndex as number | undefined) ?? run.currentTaskIndex,
        currentTaskName: (event.currentTaskName as string | undefined) ?? run.currentTaskName,
        status: event.status as WorkflowActiveRun["status"],
        paused: event.status === "paused",
        taint: (event.taint as WorkflowActiveRun["taint"]) ?? run.taint,
      };
      break;
    }
  }
}

const stepStatuses: Partial<Record<string, WorkflowRunLogEntry["status"]>> = {
  STEP_STARTED: "running",
  STEP_COMPLETED: "completed",
  STEP_FAILED: "failed",
  STEP_SKIPPED: "skipped",
};

function handleStepEvent(event: Record<string, unknown>): void {
  const status = stepStatuses[event.type as string];
  if (!status) return;
  const runId = event.runId as string;
  liveLogs.set(runId, [...liveLogs.get(runId) ?? [], {
    label: event.taskName as string,
    status,
    timestamp: event.timestamp as string,
    duration: event.duration as number | undefined,
  }]);
}

function handleMessage(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case "workflow_list":
      _workflows = msg.workflows as WorkflowListEntry[];
      break;
    case "workflow_list_changed":
      requestWorkflowList();
      if (_selectedWorkflow) {
        send({ topic: "workflows", action: "get_workflow", payload: { name: _selectedWorkflow } });
      }
      break;
    case "workflow_detail":
      if (msg.name === _selectedWorkflow) _workflowDetail = msg;
      break;
    case "active_runs":
      _activeRuns = msg.runs as WorkflowActiveRun[];
      break;
    case "run_event":
      handleRunEvent(msg.event as Record<string, unknown>);
      break;
    case "step_event":
      handleStepEvent(msg.event as Record<string, unknown>);
      break;
    case "run_history_changed":
      requestWorkflowHistory();
      break;
    case "run_history":
      if ((msg.workflowName ?? null) === _selectedWorkflow) {
        history = msg.runs as WorkflowRunHistoryEntry[];
      }
      break;
    case "run_log":
      savedLogs.set(msg.runId as string, msg.found ? msg.log as WorkflowRunLogEntry[] : null);
      break;
    case "start_result":
      starts.set(msg.name as string, {
        pending: false,
        error: msg.ok ? undefined : msg.error as string,
      });
      requestActiveRuns();
      requestWorkflowHistory();
      break;
    case "schedule_result": {
      const requestId = msg.requestId as string;
      pendingSchedules.get(requestId)?.(msg.ok === true
        ? { ok: true }
        : { ok: false, error: (msg.error as string) ?? "Workflow schedule failed." });
      pendingSchedules.delete(requestId);
      break;
    }
    case "workflow_deleted":
      _workflows = _workflows.filter((w) => w.name !== msg.name);
      if (_selectedWorkflow === msg.name) {
        _selectedWorkflow = null;
        _workflowDetail = null;
        history = null;
        requestWorkflowHistory();
      }
      break;
  }
}

onTopic("workflows", handleMessage);
onTopic("shell", (msg) => {
  if (msg.type === "ws_disconnected") {
    for (const resolve of pendingSchedules.values()) {
      resolve({ ok: false, error: "Gateway disconnected before confirming the schedule." });
    }
    pendingSchedules.clear();
    for (const [name, start] of starts) {
      if (start.pending) {
        starts.set(name, { pending: false, error: "Gateway disconnected during the run." });
      }
    }
    _activeRuns = [];
    liveLogs.clear();
  }
});
