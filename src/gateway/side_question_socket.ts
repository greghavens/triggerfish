/**
 * Handles side-question requests from a connected chat client.
 *
 * @module
 */

import type { ChatEventSender } from "../core/types/chat_event.ts";
import type { MessageContent } from "../core/image/content.ts";

import type {
  SideQuestionRun,
  SideQuestionSelection,
  SideQuestionService,
  SideQuestionWorker,
} from "./side_question_types.ts";

type CurrentSubject =
  | { readonly caseId: string; readonly path?: string }
  | undefined;

/** Route side controls before the parent connection's task lock. */
export function createSideQuestionSocket(
  service: SideQuestionService | undefined,
  subject: () => CurrentSubject,
) {
  let running: AbortController | undefined;
  let worker: { path: string; selection: SideQuestionWorker } | undefined;
  let selectedSession: string | undefined;
  let selectedRun: SideQuestionRun | undefined;
  function reset() {
    running?.abort();
    running = undefined;
    worker = undefined;
    selectedSession = undefined;
    selectedRun = undefined;
  }
  function handle(
    content: MessageContent | undefined,
    cancel: boolean,
    send: ChatEventSender,
  ): boolean {
    const text = typeof content === "string" ? content.trim() : "";
    if (cancel || text === "/btw cancel") {
      if (running) {
        running.abort();
        running = undefined;
        send({ type: "side_cancelled" });
      }
      return true;
    }
    const command = /^\/btw(?:\s+([\s\S]*))?$/.exec(text);
    if (!command) return false;
    if (!service) {
      send({
        type: "side_error",
        message: "Side questions require authenticated owner chat.",
      });
      return true;
    }
    let question = command[1]?.trim();
    const current = subject();
    if (current && !current.path) {
      send({
        type: "side_error",
        message: "The selected Sentinel case is unavailable.",
      });
      return true;
    }
    if (running) {
      send({
        type: "side_error",
        message:
          "A side question is already running. Use /btw cancel to cancel it.",
      });
      return true;
    }
    const run =
      /^--run\s+(delegated|scheduled|owner_chat|team_delivery)\s+([A-Za-z0-9][A-Za-z0-9._:@/-]{0,255})(?:\s+([\s\S]*))?$/
        .exec(question ?? "");
    if (run) {
      question = run[3]?.trim();
      const receipt =
        /^(?:--receipt\s+([1-9]\d{0,15})|(--latest-receipt))(?:\s+([\s\S]*))?$/
          .exec(
            question ?? "",
          );
      if (
        (question?.startsWith("--receipt") ||
          question?.startsWith("--latest-receipt")) &&
        (!receipt || (receipt[1] && !Number.isSafeInteger(Number(receipt[1]))))
      ) {
        send({
          type: "side_error",
          message: "Use --receipt <positive ordinal> or --latest-receipt.",
        });
        return true;
      }
      selectedRun = {
        kind: "run",
        role: run[1] as SideQuestionRun["role"],
        id: run[2],
        ...(receipt?.[1] && { ordinal: Number(receipt[1]) }),
        ...(receipt?.[2] && { latestReceipt: true }),
      };
      selectedSession = undefined;
      if (receipt) question = receipt[3]?.trim();
    } else if (question?.startsWith("--run")) {
      send({
        type: "side_error",
        message:
          "Enter /btw --run <delegated, scheduled, owner_chat, or team_delivery> <run ID> [question]. Team deliveries use team:member:delivery IDs.",
      });
      return true;
    }
    const session =
      /^--session\s+([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|current)(?:\s+([\s\S]*))?$/
        .exec(run ? "" : question ?? "");
    if (session) {
      selectedRun = undefined;
      selectedSession = session[1];
      question = session[2]?.trim();
    } else if (!run && question?.startsWith("--session")) {
      send({
        type: "side_error",
        message: "Enter /btw --session <session ID or current> [question].",
      });
      return true;
    }
    const explicit =
      /^--worker\s+(\d+)\s+(adaptive:[a-f0-9]{64})(?:\s+([\s\S]*))?$/.exec(
        run || session ? "" : question ?? "",
      );
    if (
      explicit && current?.path && Number.isSafeInteger(Number(explicit[1])) &&
      Number(explicit[1]) >= 1
    ) {
      selectedRun = undefined;
      selectedSession = undefined;
      worker = {
        path: current.path,
        selection: { revision: Number(explicit[1]), taskId: explicit[2] },
      };
      question = explicit[3]?.trim();
    } else if (!run && !session && question?.startsWith("--worker")) {
      send({
        type: "side_error",
        message:
          "In Sentinel mode, enter /btw --worker <revision> <task ID> [question].",
      });
      return true;
    }
    if (
      !selectedRun && !selectedSession && current &&
      worker?.path !== current.path
    ) {
      send({
        type: "side_error",
        message:
          "Select the active Sentinel worker with /btw --worker <revision> <task ID> [question].",
      });
      return true;
    }
    const selection: SideQuestionSelection = selectedRun ??
      (selectedSession
        ? selectedSession === "current"
          ? { kind: "chat" }
          : { kind: "session", id: selectedSession }
        : current?.path
        ? {
          kind: "sentinel",
          caseId: current.caseId,
          path: current.path,
          worker: worker!.selection,
        }
        : { kind: "chat" });
    const controller = new AbortController();
    running = controller;
    const sameSubject = () => subject()?.path === current?.path;
    const sendCurrent: ChatEventSender = (event) => {
      if (!controller.signal.aborted && sameSubject()) send(event);
    };
    const pinReceipt = selection.kind === "run" && selection.latestReceipt
      ? (ordinal: number) => {
        if (!controller.signal.aborted && sameSubject()) {
          selectedRun = {
            kind: "run",
            role: selection.role,
            id: selection.id,
            ordinal,
          };
        }
      }
      : undefined;
    if (question) sendCurrent({ type: "side_started" });
    const result = question
      ? service.ask(selection, question, controller.signal, pinReceipt).then((
        entry,
      ) => sendCurrent({ type: "side_answer", entry }))
      : service.history(selection, pinReceipt).then((entries) =>
        sendCurrent({ type: "side_history", entries })
      );
    void result.catch(() => {
      sendCurrent({
        type: "side_error",
        message: "The selected side question or its history is unavailable.",
      });
    }).finally(() => {
      if (running === controller) running = undefined;
    });
    return true;
  }
  return { handle, reset };
}
