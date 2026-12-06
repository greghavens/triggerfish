import { AsyncLocalStorage } from "node:async_hooks";
import { createLogger } from "./logger/logger.ts";

type Reveal = () => void | Promise<void>;

export interface CanvasTurn {
  active: boolean;
  readonly completed: Set<Reveal>;
}

const turnContext = new AsyncLocalStorage<CanvasTurn | undefined>();
const log = createLogger("canvas-turn");

/** Capture the active Canvas turn before asynchronous workspace operations. */
export function currentCanvasTurn(): CanvasTurn | undefined {
  const turn = turnContext.getStore();
  return turn?.active ? turn : undefined;
}

/** Propagate a captured turn into an asynchronous callback. */
export function runInCanvasTurn<T>(
  turn: CanvasTurn | undefined,
  run: () => T,
): T {
  return turnContext.run(turn, run);
}

/** Run a model turn and publish its Canvas changes after its final iteration. */
export async function withCanvasTurn<T>(run: () => Promise<T>): Promise<T> {
  const turn: CanvasTurn = { active: true, completed: new Set() };
  try {
    return await runInCanvasTurn(turn, run);
  } finally {
    turn.active = false;
    for (const reveal of turn.completed) {
      try {
        await reveal();
      } catch (err) {
        log.warn("Canvas update could not be shown after the turn", {
          operation: "withCanvasTurn",
          err,
        });
      }
    }
  }
}
