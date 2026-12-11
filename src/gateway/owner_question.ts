/**
 * Structured questions for the authenticated socket driving the current owner turn.
 * @module
 */

import {
  type BrowserAnnotationImage,
  parseBrowserAnnotation,
} from "../core/types/browser_annotation.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  type OwnerQuestionField,
  questionMessage,
} from "../core/types/owner_question.ts";
import type { ChatEventSender } from "../core/types/chat_event.ts";
import type { ToolDefinition } from "../core/types/tool.ts";

export const ownerQuestionTool: ToolDefinition = {
  name: "ask_user_question",
  description:
    "Pause this turn to ask the owner for a decision and continue with their answer.",
  parameters: {
    questions: {
      type: "array",
      required: true,
      description:
        "One to four questions. Supply two to four choices for each.",
      items: {
        type: "object",
        required: ["question", "options"],
        properties: {
          header: { type: "string", maxLength: 12 },
          question: { type: "string", maxLength: 500 },
          multiSelect: { type: "boolean" },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 4,
            items: {
              type: "object",
              required: ["label"],
              properties: {
                label: { type: "string", maxLength: 100 },
                description: { type: "string", maxLength: 240 },
              },
            },
          },
        },
      },
    },
  },
};

type Question = OwnerQuestionField;

function safeText(s: unknown, max: number): s is string {
  return typeof s === "string" && s.length <= max && !!s.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s);
}

function validQuestion(q: unknown): q is Question {
  if (
    !q || typeof q !== "object" || !("question" in q) ||
    !safeText(q.question, 500) ||
    ("header" in q && !safeText(q.header, 12)) ||
    ("multiSelect" in q && typeof q.multiSelect !== "boolean") ||
    !("options" in q) || !Array.isArray(q.options) ||
    q.options.length < 2 || q.options.length > 4
  ) return false;
  return q.options.every((o) =>
    o && typeof o === "object" && safeText(o.label, 100) &&
    (o.description === undefined || safeText(o.description, 240))
  ) &&
    new Set(q.options.map((o) => o.label)).size === q.options.length;
}

export function parseOwnerQuestionAnswer(
  raw: unknown,
  q: Question,
): string[] | null {
  if (!safeText(raw, 1000)) return null;
  const value = raw.trim();
  if (/^other:/i.test(value)) {
    const text = value.slice(6).trim();
    return text ? [text] : null;
  }
  if (!/^[0-9,\s]+$/.test(value)) return [value];
  const parts = value.split(",").map((s) => s.trim());
  if (
    (!q.multiSelect && parts.length !== 1) || parts.length > q.options.length ||
    !parts.every((s) => /^[1-4]$/.test(s) && Number(s) <= q.options.length) ||
    new Set(parts).size !== parts.length
  ) return null;
  return parts.map((part) => q.options[Number(part) - 1].label);
}

export function parseOwnerQuestionSelection(
  raw: unknown,
  q: Question,
): string[] | null {
  if (typeof raw === "string") return parseOwnerQuestionAnswer(raw, q);
  if (
    !Array.isArray(raw) || !raw.length ||
    raw.length > (q.multiSelect ? q.options.length + 1 : 1) ||
    !raw.every((value): value is string => safeText(value, 1000))
  ) return null;
  const values = raw.map((value) =>
    q.options.some((option) => option.label === value) ? value : value.trim()
  );
  if (
    new Set(values).size !== values.length ||
    values.filter((value) =>
        !q.options.some((option) => option.label === value)
      ).length > 1
  ) return null;
  return values;
}

type AskForm = (
  questions: readonly Question[],
  signal: AbortSignal,
  current: () => boolean,
  authorize: (
    direction: "question" | "answer",
    content: string,
  ) => Promise<boolean>,
  acceptClipboard?: () => boolean,
) => Promise<string>;

const formTurn = new AsyncLocalStorage<AskForm>();

export function withOwnerQuestionForm<T>(ask: AskForm, turn: () => T): T {
  return formTurn.run(ask, turn);
}

type Ask = (
  q: Question,
  message: string,
  signal: AbortSignal,
  annotation?: BrowserAnnotationImage,
  acceptClipboard?: () => boolean,
) => Promise<string[] | null>;
const questionTurn = new AsyncLocalStorage<
  { ask: Ask; lifetime: AbortSignal }
>();

/** Each authenticated socket owns its private reply handler. */
export function createOwnerQuestionSocket() {
  const connection = new AbortController();
  let pending: {
    nonce: string;
    answer(raw: unknown, clipboard?: boolean): void;
  } | undefined;
  return {
    close() {
      connection.abort();
    },
    run<T>(
      send: ChatEventSender,
      turnSignal: AbortSignal,
      turn: () => Promise<T>,
    ) {
      const lifetime = new AbortController();
      const turnLifetime = AbortSignal.any([
        connection.signal,
        turnSignal,
        lifetime.signal,
      ]);
      const ask: Ask = async (
        q,
        message,
        signal,
        annotation,
        acceptClipboard,
      ) => {
        const wait = AbortSignal.any([
          signal,
          turnLifetime,
          AbortSignal.timeout(300_000),
        ]);
        if (wait.aborted || pending) return null;
        const settled = Promise.withResolvers<string[] | null>();
        const nonce = crypto.randomUUID();
        const cancel = () => settled.resolve(null);
        pending = {
          nonce,
          answer(raw, clipboard) {
            if (clipboard && acceptClipboard && !acceptClipboard()) {
              send({
                type: "owner_question_invalid",
                nonce,
                message:
                  "The workspace classification policy blocks this clipboard input.",
              });
              return;
            }
            if (wait.aborted || raw === null) return cancel();
            const marks = annotation
              ? parseBrowserAnnotation(raw, annotation)
              : undefined;
            const answer = annotation
              ? (marks ? [JSON.stringify(marks)] : null)
              : parseOwnerQuestionAnswer(raw, q);
            if (answer) settled.resolve(answer);
            else {
              send({
                type: "owner_question_invalid",
                nonce,
                message: annotation
                  ? "Select an area inside the image and include a note."
                  : "Enter a valid choice number or type your own answer.",
              });
            }
          },
        };
        wait.addEventListener("abort", cancel, { once: true });
        try {
          send({
            type: "owner_question",
            nonce,
            message,
            ...(annotation && { annotation }),
          });
          return await settled.promise;
        } finally {
          pending = undefined;
          wait.removeEventListener("abort", cancel);
          send({ type: "owner_question_closed", nonce });
        }
      };
      return questionTurn.run({ ask, lifetime: turnLifetime }, turn).finally(
        () => lifetime.abort(),
      );
    },
    reply(nonce: unknown, answer: unknown, clipboard?: boolean) {
      if (pending && pending.nonce === nonce) pending.answer(answer, clipboard);
    },
  };
}

export function ownerQuestionAvailable(): boolean {
  if (formTurn.getStore()) return true;
  const scope = questionTurn.getStore();
  return !!scope && !scope.lifetime.aborted;
}

/** Authorize each outward prompt and the inward owner answers before returning to the model. */
export async function askOwnerQuestions(
  args: Record<string, unknown>,
  signal: AbortSignal,
  current: () => boolean,
  authorize: (
    direction: "question" | "answer",
    content: string,
  ) => Promise<boolean>,
  acceptClipboard?: () => boolean,
): Promise<string> {
  const ask = questionTurn.getStore()?.ask;
  const form = formTurn.getStore();
  const questions = args.questions;
  if ((!ask && !form) || !current()) {
    return "Error: An authenticated owner question session is unavailable.";
  }
  if (
    !Array.isArray(questions) || questions.length < 1 || questions.length > 4 ||
    !questions.every(validQuestion)
  ) {
    return "Error: Provide one to four questions with two to four valid choices each.";
  }
  if (form) {
    const fields = questions.map((
      { question, header, multiSelect, options },
    ) => ({
      question,
      ...(header !== undefined && { header }),
      ...(multiSelect !== undefined && { multiSelect }),
      options: options.map((
        { label, description }: Question["options"][number],
      ) => ({
        label,
        ...(description !== undefined && { description }),
      })),
    }));
    return form(fields, signal, current, authorize, acceptClipboard);
  }
  if (!ask) {
    return "Error: An authenticated owner question session is unavailable.";
  }
  const answers = [];
  for (const q of questions) {
    const message = questionMessage(q);
    if (!await authorize("question", message) || !current() || signal.aborted) {
      return "Error: Question delivery was denied.";
    }
    const selected = await ask(q, message, signal, undefined, acceptClipboard);
    if (!selected || signal.aborted || !current()) return "Question cancelled.";
    answers.push({ question: q.question, selected });
  }
  const result = JSON.stringify({ answers });
  return await authorize("answer", result) && current() && !signal.aborted
    ? result
    : "Error: Owner answer was withheld by policy.";
}

/** Use the initiating question socket and its nonce for owner review of the exact image. */
export async function askOwnerForAnnotation(
  image: BrowserAnnotationImage,
  signal: AbortSignal,
  current: () => boolean,
  authorize: (
    direction: "question" | "answer",
    content: string,
  ) => Promise<boolean>,
) {
  const ask = questionTurn.getStore()?.ask;
  if (!ask || !current() || signal.aborted) return;
  const message =
    `Mark a region of this ${image.width} × ${image.height} screenshot and add a note. For a text reply, use x,y,width,height | note, in image pixels from the top-left.`;
  if (
    !await authorize(
      "question",
      JSON.stringify({ message, annotation: image }),
    ) || !current() || signal.aborted
  ) return;
  const lifetime = new AbortController();
  const watch = setInterval(() => {
    if (!current()) lifetime.abort();
  }, 250);
  try {
    const answer = await ask(
      { question: message, options: [] },
      message,
      AbortSignal.any([signal, lifetime.signal]),
      image,
    );
    if (
      !answer || !current() || signal.aborted ||
      !await authorize("answer", answer[0]) || !current() || signal.aborted
    ) return;
    return parseBrowserAnnotation(answer[0], image);
  } finally {
    clearInterval(watch);
  }
}
