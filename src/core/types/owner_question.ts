/** Structured fields exchanged by Code and the owner-question tool. */
export interface OwnerQuestionField {
  readonly question: string;
  readonly header?: string;
  readonly multiSelect?: boolean;
  readonly options: readonly {
    readonly label: string;
    readonly description?: string;
  }[];
}

export interface OwnerQuestionForm {
  readonly project: string;
  readonly worktree: string;
  readonly session: string;
  readonly requestId: string;
  readonly fields: readonly OwnerQuestionField[];
}

export type OwnerQuestionStatus = "pending" | "answered" | "cancelled";

export function questionMessage(q: OwnerQuestionField): string {
  return [
    q.header ? q.header + " · " + q.question : q.question,
    ...q.options.map((o, index) =>
      (index + 1) + ". " + o.label +
      (o.description ? " — " + o.description : "")
    ),
    q.multiSelect
      ? "Enter choice numbers separated by commas, or type your own answer."
      : "Enter a choice number, or type your own answer.",
    'For a numeric free-form answer, type "Other:" followed by the number.',
  ].join("\n");
}
