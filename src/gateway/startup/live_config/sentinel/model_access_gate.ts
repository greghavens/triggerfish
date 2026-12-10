/**
 * Gate a Sentinel model planner on live `sentinel.allow_model_access`.
 *
 * While access is on, advances pass through. When access is turned off, no
 * new planning round starts; work already running finishes on the worker
 * it started with, and the planner stops once it has nothing in flight.
 * When access is turned back on, the next advance resumes planning.
 *
 * @module
 */

import { createLogger } from "../../../../core/logger/mod.ts";

/** The planner surface the gate controls. */
export interface GatedPlanner<State> {
  advance(state: State): void;
  hasInFlightWork(): boolean;
  stop(): void;
}

const log = createLogger("live-config");

/** Wrap a planner so advances follow the live model-access setting. */
export function gatePlannerOnModelAccess<State>(
  planner: GatedPlanner<State>,
  modelAccess: () => boolean,
  snapshotPath: string,
): GatedPlanner<State> {
  let stoppedForAccess = false;
  return {
    advance(state) {
      if (modelAccess()) {
        stoppedForAccess = false;
        planner.advance(state);
        return;
      }
      if (stoppedForAccess || planner.hasInFlightWork()) return;
      stoppedForAccess = true;
      planner.stop();
      log.warn("Sentinel model planning stopped: model access is disabled", {
        operation: "gateSentinelPlanner",
        snapshotPath,
      });
    },
    hasInFlightWork: () => planner.hasInFlightWork(),
    stop: () => planner.stop(),
  };
}

/**
 * Wrap a worker factory so no new model worker starts while access is off.
 * Fails closed: the caller's error path handles the refusal.
 */
export function refuseWorkersWithoutModelAccess<Args extends unknown[], R>(
  create: (...args: Args) => R,
  modelAccess: () => boolean,
): (...args: Args) => R {
  return (...args) => {
    if (!modelAccess()) {
      throw new Error("Sentinel model access is disabled");
    }
    return create(...args);
  };
}
