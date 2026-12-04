/**
 * Workflow persistence via StorageProvider.
 *
 * Stores workflow definitions and run history using key prefixes:
 * - `workflows:{name}` for definitions (YAML string)
 * - `workflow-runs:{runId}` for execution results
 * @module
 */

import type { StorageProvider } from "../core/storage/provider.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import { canFlowTo } from "../core/types/classification.ts";
import { createLogger } from "../core/logger/logger.ts";
import type {
  WorkflowEvent,
  WorkflowRunResult,
  WorkflowRunStep,
} from "./types.ts";

const log = createLogger("workflow-store");

const WORKFLOW_PREFIX = "workflows:";
const RUN_PREFIX = "workflow-runs:";

export type WorkflowStoreChange = "definitions" | "runs";
type WorkflowStoreListener = (change: WorkflowStoreChange) => void;

interface WorkflowRunLog {
  readonly savedWorkflowName?: string;
  readonly steps: readonly WorkflowRunStep[];
}

interface WorkflowRunRecord {
  readonly receipt: WorkflowRunResult;
  readonly log?: WorkflowRunLog;
}

interface WorkflowRunListOptions {
  readonly workflowName?: string;
  readonly limit?: number;
  readonly useSavedNames?: boolean;
}

const listenersByStorage = new WeakMap<
  StorageProvider,
  Set<WorkflowStoreListener>
>();

/** Stored workflow metadata alongside the raw YAML. */
export interface StoredWorkflow {
  readonly name: string;
  readonly yaml: string;
  readonly classification: ClassificationLevel;
  readonly savedAt: string;
  readonly description?: string;
}

/** Workflow store for CRUD operations on definitions and run history. */
export interface WorkflowStore {
  saveWorkflowDefinition(
    name: string,
    yaml: string,
    classification: ClassificationLevel,
    description?: string,
  ): Promise<void>;
  loadWorkflowDefinition(
    name: string,
    sessionTaint: ClassificationLevel,
  ): Promise<StoredWorkflow | null>;
  listWorkflowDefinitions(
    sessionTaint: ClassificationLevel,
  ): Promise<readonly StoredWorkflow[]>;
  deleteWorkflowDefinition(name: string): Promise<void>;
  saveWorkflowRun(
    result: WorkflowRunResult,
    log?: WorkflowRunLog,
  ): Promise<void>;
  loadWorkflowRun(
    runId: string,
    sessionTaint: ClassificationLevel,
  ): Promise<WorkflowRunResult | null>;
  loadWorkflowRunLog(
    runId: string,
    sessionTaint: ClassificationLevel,
  ): Promise<
    {
      readonly steps: readonly WorkflowRunStep[];
      readonly events: readonly WorkflowEvent[];
    } | null
  >;
  listWorkflowRuns(
    sessionTaint: ClassificationLevel,
    options?: WorkflowRunListOptions,
  ): Promise<readonly WorkflowRunResult[]>;
  subscribe(listener: WorkflowStoreListener): () => void;
}

/** Create a WorkflowStore backed by a StorageProvider. */
export function createWorkflowStore(
  storage: StorageProvider,
): WorkflowStore {
  const listeners = listenersByStorage.get(storage) ?? new Set();
  listenersByStorage.set(storage, listeners);

  async function notifyOnCommit(
    operation: Promise<void>,
    change: WorkflowStoreChange,
  ): Promise<void> {
    await operation;
    for (const listener of listeners) {
      try {
        listener(change);
      } catch (err) {
        log.warn("Workflow store listener failed", { change, err });
      }
    }
  }

  return {
    saveWorkflowDefinition: (name, yaml, classification, description) =>
      notifyOnCommit(
        saveDefinition(storage, name, yaml, classification, description),
        "definitions",
      ),
    loadWorkflowDefinition: (name, sessionTaint) =>
      loadDefinition(storage, name, sessionTaint),
    listWorkflowDefinitions: (sessionTaint) =>
      listDefinitions(storage, sessionTaint),
    deleteWorkflowDefinition: (name) =>
      notifyOnCommit(
        storage.delete(`${WORKFLOW_PREFIX}${name}`),
        "definitions",
      ),
    saveWorkflowRun: (receipt, log) =>
      notifyOnCommit(saveRun(storage, { receipt, log }), "runs"),
    async loadWorkflowRun(runId, sessionTaint) {
      return (await loadRun(storage, runId, sessionTaint))?.receipt ?? null;
    },
    async loadWorkflowRunLog(runId, sessionTaint) {
      const run = await loadRun(storage, runId, sessionTaint);
      return run
        ? {
          steps: run.log?.steps ?? [],
          events: run.receipt.events,
        }
        : null;
    },
    listWorkflowRuns: (sessionTaint, options) =>
      listRuns(storage, sessionTaint, options),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

async function saveDefinition(
  storage: StorageProvider,
  name: string,
  yaml: string,
  classification: ClassificationLevel,
  description?: string,
): Promise<void> {
  const stored: StoredWorkflow = {
    name,
    yaml,
    classification,
    savedAt: new Date().toISOString(),
    description,
  };
  await storage.set(
    `${WORKFLOW_PREFIX}${name}`,
    JSON.stringify(stored),
  );
}

async function loadDefinition(
  storage: StorageProvider,
  name: string,
  sessionTaint: ClassificationLevel,
): Promise<StoredWorkflow | null> {
  const raw = await storage.get(`${WORKFLOW_PREFIX}${name}`);
  if (!raw) return null;

  const stored = JSON.parse(raw) as StoredWorkflow;
  if (!canFlowTo(stored.classification, sessionTaint)) {
    log.warn("Workflow load denied: classification exceeds session taint", {
      operation: "loadWorkflowDefinition",
      workflow: name,
      workflowClassification: stored.classification,
      sessionTaint,
    });
    return null;
  }
  return stored;
}

async function listDefinitions(
  storage: StorageProvider,
  sessionTaint: ClassificationLevel,
): Promise<readonly StoredWorkflow[]> {
  const keys = await storage.list(WORKFLOW_PREFIX);
  const results: StoredWorkflow[] = [];

  for (const key of keys) {
    const raw = await storage.get(key);
    if (!raw) continue;
    const stored = JSON.parse(raw) as StoredWorkflow;
    if (canFlowTo(stored.classification, sessionTaint)) {
      results.push(stored);
    } else {
      log.warn(
        "Workflow filtered from listing: classification exceeds session taint",
        {
          operation: "listWorkflowDefinitions",
          workflow: stored.name,
          workflowClassification: stored.classification,
          sessionTaint,
        },
      );
    }
  }

  return results;
}

async function saveRun(
  storage: StorageProvider,
  run: WorkflowRunRecord,
): Promise<void> {
  await storage.set(
    `${RUN_PREFIX}${run.receipt.runId}`,
    JSON.stringify(run.log ? run : run.receipt),
  );
}

function parseRunRecord(raw: string): WorkflowRunRecord {
  const run = JSON.parse(raw) as WorkflowRunRecord | WorkflowRunResult;
  return "receipt" in run ? run : { receipt: run };
}

async function loadRun(
  storage: StorageProvider,
  runId: string,
  sessionTaint: ClassificationLevel,
): Promise<WorkflowRunRecord | null> {
  const raw = await storage.get(`${RUN_PREFIX}${runId}`);
  if (!raw) return null;
  const run = parseRunRecord(raw);
  // Fail closed: an unclassified run is treated as RESTRICTED so it can
  // never be read down by a lower-taint session.
  const runClassification = run.receipt.classification ?? "RESTRICTED";
  if (!canFlowTo(runClassification, sessionTaint)) {
    log.warn("Workflow run load denied: classification exceeds session taint", {
      operation: "loadWorkflowRun",
      runId,
      runClassification,
      sessionTaint,
    });
    return null;
  }
  return run;
}

async function listRuns(
  storage: StorageProvider,
  sessionTaint: ClassificationLevel,
  options?: WorkflowRunListOptions,
): Promise<readonly WorkflowRunResult[]> {
  const keys = await storage.list(RUN_PREFIX);
  const results: WorkflowRunResult[] = [];

  for (const key of keys) {
    const raw = await storage.get(key);
    if (!raw) continue;
    const { receipt: run, log: runLog } = parseRunRecord(raw);
    // Fail closed: unclassified runs are RESTRICTED for filtering purposes.
    const runClassification = run.classification ?? "RESTRICTED";
    if (!canFlowTo(runClassification, sessionTaint)) {
      log.warn(
        "Workflow run filtered from listing: classification exceeds session taint",
        {
          operation: "listWorkflowRuns",
          runId: run.runId,
          runClassification,
          sessionTaint,
        },
      );
      continue;
    }
    const savedName = runLog?.savedWorkflowName ?? run.workflowName;
    if (options?.workflowName && savedName !== options.workflowName) {
      continue;
    }
    results.push(
      options?.useSavedNames ? { ...run, workflowName: savedName } : run,
    );
  }

  results.sort((a, b) =>
    new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime()
  );

  if (options?.limit && results.length > options.limit) {
    return results.slice(0, options.limit);
  }

  return results;
}
