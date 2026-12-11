/**
 * Live `operator_workflows`: re-admit the plan list in place.
 *
 * Runs already started keep the plan they were admitted with. A journaled
 * run reopens only while its plan fingerprint still matches, so a changed
 * plan never adopts runs admitted under the old one. After a swap the goal
 * enrollment monitor restarts against the new plans and waiting runs whose
 * plans still match are recovered.
 *
 * @module
 */

import type { TriggerFishConfig } from "../../../../core/config_types.ts";
import type { Logger } from "../../../../core/logger/mod.ts";
import type {
  OperatorWorkflowPlan,
  OperatorWorkflowRuns,
} from "../../../operator_workflow_runs.ts";
import { createLiveSection, type LiveSection } from "../live_section.ts";

/** The running monitor's stop handle, replaced on each restart. */
export interface GoalWorkflowMonitorRef {
  stop?: () => void;
}

/** Restart goal enrollment and recover waiting runs under the new plans. */
function restartWorkflowServices(
  workflows: OperatorWorkflowRuns,
  monitor: GoalWorkflowMonitorRef | undefined,
): void {
  if (monitor) {
    monitor.stop?.();
    monitor.stop = workflows.startGoalEnrollmentMonitor().stop;
  }
  workflows.recoverWaiting();
}

/** The configured plan list. */
function configuredPlans(
  config: TriggerFishConfig,
): readonly OperatorWorkflowPlan[] {
  return config.operator_workflows ?? [];
}

/** What the operator workflow section updates. */
export interface LiveOperatorWorkflowTargets {
  readonly workflows: OperatorWorkflowRuns;
  /** Present when the gateway runs the goal enrollment monitor. */
  readonly monitor?: GoalWorkflowMonitorRef;
}

/** Track `operator_workflows` and swap the admitted plans on change. */
export function createLiveOperatorWorkflows(
  config: TriggerFishConfig,
  log: Logger,
  { workflows, monitor }: LiveOperatorWorkflowTargets,
): LiveSection<{ commit(): void }> {
  return createLiveSection({
    name: "operator_workflows",
    keys: ["operator_workflows"],
    initial: config,
    build: (next) => workflows.stagePlans(configuredPlans(next)),
    onSwap(staged) {
      staged.commit();
      restartWorkflowServices(workflows, monitor);
    },
    log,
  });
}
