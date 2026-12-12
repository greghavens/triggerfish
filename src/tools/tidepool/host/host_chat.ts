/**
 * A2UI chat message dispatch.
 *
 * Parses incoming WebSocket chat messages from Tidepool browser clients
 * and routes them to the appropriate ChatSession method (cancel, clear,
 * secret prompt response, or agent turn execution).
 *
 * @module
 */

import {replyToIntake} from "../../../core/security/chat_intake.ts";
import type { ChatClientMessage, ChatSession } from "../../../gateway/chat.ts";
import type { ChatEvent } from "../../../core/types/chat_event.ts";
import type { createSentinelSocketMode } from "../../../gateway/sentinel_socket_mode.ts";
import { createSideQuestionSocket } from "../../../gateway/side_question.ts";
import type { createOwnerQuestionSocket } from "../../../gateway/owner_question.ts";
import type { MessageContent } from "../../../core/image/content.ts";
import { parseChatContent } from "../../../core/image/content.ts";
import { trySendSocketPayload } from "./host_broadcast.ts";
import { createLogger } from "../../../core/logger/logger.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
} from "../../../core/owner_socket.ts";

const log = createLogger("tidepool-chat");

/** Mutable holder so event-listener closures can read/write the current AbortController. */
export interface AbortControllerRef {
  questions?: ReturnType<typeof createOwnerQuestionSocket>;
  current: AbortController | null;
  codeRouteId?: string;
  chatRequestId?: string;
  side?: ReturnType<typeof createSideQuestionSocket>;
}

/** Context needed to dispatch a client chat message. */
export interface ChatDispatchContext {
  readonly questions?: ReturnType<typeof createOwnerQuestionSocket>;
  readonly codeRouteId?: string;
  readonly socket: WebSocket;
  readonly chatSession: ChatSession;
  readonly readChatResults?: import("./host_types.ts").A2UIHostState["readChatResults"];
  readonly ref: AbortControllerRef;
  readonly sentinelMode?: Pick<
    ReturnType<typeof createSentinelSocketMode>,
    "active" | "handle" | "reset"
  >;
}

/** Parse and dispatch a client chat message (cancel, clear, secret_prompt_response, message). */
export function dispatchClientChatMessage(
  rawData: string | ArrayBuffer,
  ctx: ChatDispatchContext,
): void {
  const text = typeof rawData === "string"
    ? rawData
    : new TextDecoder().decode(rawData as ArrayBuffer);
  const msg = JSON.parse(text) as ChatClientMessage;
  if(msg.type==="input_decision"){replyToIntake(msg.nonce,msg.choice,msg.remember);return;}
  if (msg.type === "coding") {
    const send = (
      event: import("../../../core/types/chat_event.ts").ChatEvent | {
        type: "turn_end";
      },
    ) =>
      trySendSocketPayload(
        ctx.socket,
        JSON.stringify({ ...event, topic: "coding", codeRouteId: ctx.codeRouteId }),
      );
    if (msg.request && typeof msg.request === "object" &&
      "action" in msg.request && msg.request.action === "code_send_now") {
      const controller = ctx.ref.current;
      const reject = () => send({ type: "coding_send_now_rejected", message: "The active Code turn changed." });
      if (!controller || controller.signal.aborted || !ctx.codeRouteId ||
        ctx.ref.codeRouteId !== ctx.codeRouteId || !authenticatedChatEndpoint() ||
        !ctx.chatSession.executeCodingAction) {
        reject();
        return;
      }
      void ctx.chatSession.executeCodingAction(msg.request, (event) => {
        send(event);
        if (event.type === "coding_send_now_committed" && ctx.ref.current === controller) {
          controller.abort();
        }
      }, controller.signal).catch(reject);
      return;
    }
    if (
      msg.request && typeof msg.request === "object" &&
      "action" in msg.request &&
      ["steer", "code_question_reply"].includes(String(msg.request.action)) &&
      authenticatedChatEndpoint() &&
      ctx.ref.current && ctx.ref.codeRouteId === ctx.codeRouteId
    ) {
      void ctx.chatSession.executeCodingAction?.(
        msg.request,
        send,
        ctx.ref.current.signal,
      ).catch(() => send({ type: "coding_steer_rejected", message: "The coding turn could not be steered." }));
      return;
    }
    // A retransmitted start belongs to its existing operation, including its eventual turn_end.
    if (ctx.codeRouteId && ctx.ref.current && ctx.ref.codeRouteId === ctx.codeRouteId) return;
    if (
      !authenticatedChatEndpoint() || ctx.ref.current ||
      ctx.sentinelMode?.active || !ctx.chatSession.executeCodingAction
    ) {
      send({ type: "error", message: "Project action unavailable." });
      send({ type: "turn_end" });
      return;
    }
    const controller = new AbortController();
    ctx.ref.current = controller;
    ctx.ref.codeRouteId = ctx.codeRouteId;
    const run = () => ctx.chatSession.executeCodingAction!(msg.request, send, controller.signal);
    const turn = msg.supportsOwnerQuestions === true && ctx.questions
      ? ctx.questions.run(send, controller.signal, run) : run();
    turn.catch(() => {
        if (!controller.signal.aborted) {
          send({ type: "error", message: "Project action failed." });
        }
      }).finally(() => {
        if (ctx.ref.current === controller) {
          ctx.ref.current = null;
          ctx.ref.codeRouteId = undefined;
        }
        send({ type: "turn_end" });
      });
    return;
  }
  if (msg.type === "sentinel_attack") {
    if (typeof msg.requestId !== "string" || !msg.requestId ||
      msg.requestId.length > 64) return;
    const { command, requestId } = msg;
    const sendReply = (event: ChatEvent) =>
      trySendSocketPayload(
        ctx.socket,
        JSON.stringify({ ...event, topic: "sentinel", requestId }),
      );
    const unavailable = () =>
      sendReply({ type: "error", message: "The Sentinel attack tool is unavailable." });
    if (!authenticatedChatEndpoint() || typeof command !== "string" ||
      !/^\/sentinel-attack(?:\s|$)/.test(command) ||
      ctx.ref.current || ctx.sentinelMode?.active) {
      unavailable();
      return;
    }
    const controller = new AbortController();
    ctx.ref.current = controller;
    const { signal } = controller;
    void ctx.chatSession.executeAgentTurn(command, (event) => {
      if (signal.aborted) return;
      if (event.type === "response" || event.type === "error") sendReply(event);
      if (event.type === "confirm_prompt") {
        trySendSocketPayload(ctx.socket, JSON.stringify(event));
      }
    }, signal).catch(() => {
      if (!signal.aborted) unavailable();
    }).finally(() => {
      if (ctx.ref.current === controller) ctx.ref.current = null;
      trySendSocketPayload(ctx.socket, JSON.stringify({ type: "turn_end" }));
    });
    return;
  }
  const side = ctx.ref.side ??= createSideQuestionSocket(
    undefined,
    () => undefined,
  );
  if (
    side.handle(
      msg.type === "message" ? msg.content : undefined,
      msg.type === "side_cancel",
      (event) => trySendSocketPayload(ctx.socket, JSON.stringify(event)),
    )
  ) return;

  if (msg.type === "cancel") {
    const turn = ctx.ref.current;
    if (msg.expectedTurn !== undefined && msg.expectedTurn !== ctx.ref.chatRequestId) return;
    if (msg.expectedTurn === undefined) {
      if (msg.expectedPrompt === undefined) dispatchCancelMessage(ctx.socket, ctx.ref);
      return;
    }
    const interrupt = () => {
      if (!turn || ctx.ref.current !== turn || turn.signal.aborted) return;
      trySendSocketPayload(ctx.socket, JSON.stringify({ type: "queued_interrupt", requestId: msg.expectedTurn }));
      dispatchCancelMessage(ctx.socket, ctx.ref);
    };
    if (msg.expectedPrompt !== undefined) {
      void ctx.chatSession.withPromotedPrompt?.(msg.expectedPrompt, interrupt).catch(() => {});
    } else interrupt();
    return;
  }
  if (msg.type === "clear") {
    ctx.ref.current?.abort();
    side.reset();
    ctx.sentinelMode?.reset();
    try {
      ctx.chatSession.clear();
      trySendSocketPayload(ctx.socket, JSON.stringify({type: "cleared"}));
    } catch {
      trySendSocketPayload(ctx.socket, JSON.stringify({type: "clear_error", message: "Could not clear the chat."}));
    }
    return;
  }
  if (ctx.sentinelMode?.active && msg.type !== "message") {
    if (msg.type === "bumpers" || msg.type === "compact") {
      trySendSocketPayload(
        ctx.socket,
        JSON.stringify({
          type: "error",
          message: "Exit Sentinel mode to use normal chat controls.",
        }),
      );
    }
    return;
  }
  if (msg.type === "secret_prompt_response") {
    log.debug("Dispatching secret prompt response", {
      operation: "dispatchClientChatMessage",
      nonce: msg.nonce,
    });
    ctx.chatSession.handleSecretPromptResponse(msg.nonce, msg.value);
    return;
  }
  if (msg.type === "owner_question_reply") {
    ctx.questions?.reply(msg.nonce, msg.answer, msg.clipboard === true);
    return;
  }
  if (msg.type === "credential_prompt_response") {
    log.debug("Dispatching credential prompt response", {
      operation: "dispatchClientChatMessage",
      nonce: msg.nonce,
    });
    ctx.chatSession.handleCredentialPromptResponse(
      msg.nonce,
      msg.username,
      msg.password,
    );
    return;
  }
  if (msg.type === "confirm_prompt_response") {
    log.debug("Dispatching confirm prompt response", {
      operation: "dispatchClientChatMessage",
      nonce: msg.nonce,
      approved: msg.approved,
    });
    ctx.chatSession.handleConfirmPromptResponse(msg.nonce, msg.approved);
    return;
  }
  if (msg.type === "trigger_prompt_response") {
    log.debug("Dispatching trigger prompt response", {
      operation: "dispatchClientChatMessage",
      source: msg.source,
      accepted: msg.accepted,
    });
    const send = (evt: unknown) => {
      trySendSocketPayload(ctx.socket, JSON.stringify(evt));
    };
    ctx.chatSession.handleTriggerPromptResponse(msg.source, msg.accepted, send, ctx.readChatResults);
    return;
  }
  if (msg.type === "bumpers") {
    const enabled = ctx.chatSession.toggleBumpers();
    trySendSocketPayload(
      ctx.socket,
      JSON.stringify({ type: "bumpers_status", enabled }),
    );
    return;
  }
  if (msg.type === "compact") {
    const send = (evt: unknown) => {
      trySendSocketPayload(ctx.socket, JSON.stringify(evt));
    };
    ctx.chatSession.compact(send).catch((err: unknown) => {
      log.warn("Compact failed in tidepool chat dispatch", {
        operation: "dispatchCompact",
        err,
      });
    });
    return;
  }
  if (msg.type === "message") {
    const content = parseChatContent(msg.content);
    if (!content) {
      trySendSocketPayload(ctx.socket, JSON.stringify({
        type: "error",
        message: "Enter a message or attach up to 16 files totaling 10 MB.",
      }));
      trySendSocketPayload(ctx.socket, JSON.stringify({ type: "turn_end" }));
      return;
    }
    void executeAgentTurnFromSocket(
      content,
      ctx,
      msg.supportsOwnerQuestions === true,
      msg.streamReplies === true,
      typeof msg.selectedOutput === "string" ? msg.selectedOutput : undefined,
      msg.queueId,
      typeof msg.requestId === "string" ? msg.requestId : undefined,
    );
  }
}

/** Handle a cancel message by aborting the current agent turn. */
function dispatchCancelMessage(
  socket: WebSocket,
  ref: AbortControllerRef,
): void {
  if (ref.current) {
    ref.current.abort();
    trySendSocketPayload(socket, JSON.stringify({ type: "cancelled" }));
  }
}

/** Start an agent turn, routing events back through the socket. */
async function executeAgentTurnFromSocket(
  content: MessageContent,
  ctx: ChatDispatchContext,
  supportsOwnerQuestions: boolean,
  streamReplies: boolean,
  selectedOutput?: string,
  queueId?: string,
  requestId?: string,
): Promise<void> {
  if (ctx.ref.current) return;
  const controller = new AbortController();
  ctx.ref.current = controller;
  ctx.ref.chatRequestId = requestId;
  const { signal } = controller;

  const send = (evt: unknown) => {
    trySendSocketPayload(ctx.socket, JSON.stringify(evt));
  };

  let releaseQueuedPrompt: (() => void) | undefined;
  try {
    if (queueId !== undefined) {
      if (typeof queueId !== "string" || ctx.sentinelMode?.active) return;
      const queued = await ctx.chatSession.readQueuedPrompt?.(queueId);
      releaseQueuedPrompt = queued?.release;
      if (!queued || signal.aborted) return;
      content = queued.content;
      selectedOutput = queued.selectedOutput;
    }
    const handled = await ctx.sentinelMode?.handle(content, send, signal);
    if (!handled && !signal.aborted) {
      const current = captureOwnerSocket(ctx.chatSession);
      const onReplyChunk = streamReplies && authenticatedChatEndpoint()
        ? (text: string) => {
          if (current() && !signal.aborted) {
            send({ type: "response_chunk", text, done: false });
          }
        }
        : undefined;
      const turn = () =>
        ctx.chatSession.executeAgentTurn(
          content,
          (event) => {
            // The final response replaces the live preview in these clients.
            if (!signal.aborted && (!onReplyChunk || event.type !== "response_chunk")) send(event);
          },
          signal,
          onReplyChunk,
          current() && authenticatedChatEndpoint() && ctx.readChatResults ? () => current() ? ctx.readChatResults!(selectedOutput) : Promise.resolve(undefined) : undefined,
          queueId,
        );
      if (ctx.questions && supportsOwnerQuestions) {
        await ctx.questions.run(send, signal, turn);
      } else await turn();
    }
  } catch (err) {
    log.warn("Tidepool chat turn failed", { err });
    if (!signal.aborted) send({ type: "error", message: "Chat turn failed" });
  } finally {
    releaseQueuedPrompt?.();
    if (ctx.ref.current === controller) {
      ctx.ref.current = null;
      ctx.ref.chatRequestId = undefined;
    }
    send({ type: "turn_end" });
  }
}
