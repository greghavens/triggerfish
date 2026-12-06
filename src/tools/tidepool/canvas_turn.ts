import { type CanvasTurn, currentCanvasTurn } from "../../core/canvas_turn.ts";
import type { SavedOutput } from "./canvas_workspace.ts";

/** Hold the visible outputs while one or more model turns edit the workspace. */
export class CanvasPresentation {
  private readonly turns = new Set<CanvasTurn>();
  private previous?: readonly SavedOutput[];

  get pending(): boolean {
    return this.turns.size !== 0;
  }

  visible(active: readonly SavedOutput[]): readonly SavedOutput[] {
    return this.previous ?? active;
  }

  remove(id: string): void {
    this.previous = this.previous?.filter(({ message }) => message.id !== id);
  }

  defer(
    active: readonly SavedOutput[],
    reveal: () => void | Promise<void>,
  ): boolean {
    const turn = currentCanvasTurn();
    if (!turn) return false;
    if (this.turns.has(turn)) return true;
    this.previous ??= active.slice();
    this.turns.add(turn);
    turn.completed.add(async () => {
      this.turns.delete(turn);
      if (this.pending) return;
      this.previous = undefined;
      await reveal();
    });
    return true;
  }
}
