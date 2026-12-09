import { formEvidenceRedactor, isFormInput } from "../agent/compactor/form_evidence.ts";
import { evaluatePreOutputHook } from "../agent/dispatch/response_handling.ts";
import { createThinkingFilter } from "../core/streaming/think_filter.ts";
import { reviewedDraftText } from "../core/types/chat_event.ts";
import { reviewerPython } from "./reviewer_runtime.ts";
import { isAbsolute, join } from "@std/path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { extractText } from "../core/image/content.ts";
import { createLogger } from "../core/logger/mod.ts";
import { authorizedSystemOne } from "../agent/dispatch/system_one.ts";
import { sessionSystemOne } from "../agent/providers/system_one.ts";
import type { AgentLoopContext } from "../agent/loop/loop_types.ts";
import type { AskSystemOne } from "../core/types/system_one.ts";
import type { ResponseFeedbackRef } from "../core/types/llm.ts";

export function configuredReplyReviewer(
  entry?: import("../core/config_types.ts").PluginConfigEntry,
): false | "bundled" | "installed" {
  if (entry?.enabled !== true) return false;
  return entry.trust === "trusted" ? "installed" : "bundled";
}

const log = createLogger("plugin.jev-no-bullshit");
let bundled: string | undefined;

function reviewerMode(ctx: AgentLoopContext) {
  const mode = ctx.state.config.replyReviewer;
  return typeof mode === "function" ? mode() : mode;
}

export function reviewEnabled(ctx: AgentLoopContext, mode = reviewerMode(ctx)) {
  const config = ctx.state.config;
  return !!mode && !ctx.workerBoundary &&
    !ctx.state.sourceBoundTurn?.active &&
    !!sessionSystemOne(
      config.providerRegistry,
      config.getSessionTaint?.() ?? ctx.session.taint,
    );
}

/** The upstream reviewer builds and scores its own questions. Only the host makes network calls. */
export async function runReplyReviewer(
  turn: object,
  ask: AskSystemOne,
  signal: AbortSignal,
  installed = false,
): Promise<string | undefined> {
  const bundledScript = new URL(
    "./bundled/jev-no-bullshit/jev-no-bullshit",
    import.meta.url,
  );
  const script = installed
    ? undefined
    : bundled ??= await Deno.readTextFile(bundledScript);
  let reviewerPath: string | undefined;
  if (installed) {
    const home = Deno.env.get(Deno.build.os === "windows" ? "USERPROFILE" : "HOME");
    if (!home || !isAbsolute(home)) throw Error("Trusted reviewer requires an absolute home directory.");
    reviewerPath = join(home, ".local/libexec/jev-no-bullshit/jev-no-bullshit");
    const root = await Deno.realPath(home);
    if (await Deno.realPath(reviewerPath) !== join(root, ".local/libexec/jev-no-bullshit/jev-no-bullshit")) {
      throw Error("Invalid trusted reviewer path.");
    }
    const stat = await Deno.lstat(reviewerPath);
    if (!stat.isFile || stat.isSymlink || ((stat.mode ?? 0) & 0o022)) throw Error("Invalid trusted reviewer file.");
  }
  const args = reviewerPath
    ? [reviewerPath]
    : [
      "-c",
      "import json,sys;exec(compile(json.loads(sys.stdin.readline()), 'jev-no-bullshit', 'exec'))",
    ];
  const controller = new AbortController();
  const child = new Deno.Command(
    await reviewerPython(),
    {
      args: ["-I", "-S", "-X", "utf8", ...args, "--triggerfish"],
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
      signal: AbortSignal.any([signal, controller.signal]),
    },
  ).spawn();
  const writer = child.stdin.getWriter();
  const line = (value: unknown) =>
    writer.write(new TextEncoder().encode(JSON.stringify(value) + "\n"));
  const lines = createInterface({
    input: Readable.fromWeb(child.stdout),
    crlfDelay: Infinity,
  });
  try {
    if (script !== undefined) await line(script);
    await line(turn);
    for await (const text of lines) {
      const message = JSON.parse(text);
      if (Object.hasOwn(message, "feedback")) {
        if (message.feedback !== null && typeof message.feedback !== "string") {
          throw new Error("Invalid reviewer response");
        }
        await writer.close();
        if (!(await child.status).success) throw new Error("Reviewer failed");
        return message.feedback?.slice(0, 8000);
      }
      await line(await ask(message.state, message.questions));
    }
    throw new Error("Reviewer ended without a decision");
  } finally {
    lines.close();
    controller.abort();
    await child.status;
    writer.releaseLock();
  }
}

export async function reviewReply(
  ctx: AgentLoopContext,
  summary: string,
  completion: { model?: string; responseFeedback?: ResponseFeedbackRef },
) {
  const mode = reviewerMode(ctx);
  if (!summary || ctx.nudge.reviewed || !reviewEnabled(ctx, mode)) return;
  const signal = AbortSignal.any([
    AbortSignal.timeout(18000),
    ...(ctx.signal ? [ctx.signal] : []),
  ]);
  const ask = authorizedSystemOne(
    ctx.state.config,
    ctx.session,
    signal,
    () =>
      !ctx.state.sourceBoundTurn?.active &&
      (ctx.state.config.isToolSessionCurrent?.(ctx.session.id) ?? true),
  );
  if (!ask) return;
  const history = ctx.history;
  const start = ctx.activeUser
    ? history.indexOf(ctx.activeUser)
    : history.findLastIndex((entry) => entry.role === "user");
  if (start < 0) return;
  const redact = formEvidenceRedactor(history);
  const conversation = history.filter((entry) => entry.role !== "tool").map(
    (entry) => ({
      role: entry.role,
      text: redact(extractText(entry.content)).slice(-12000),
    }),
  ).slice(-32);
  const outputs = new Map(
    history.filter((entry) => entry.tool_call_id).map(
      (entry) => [entry.tool_call_id, extractText(entry.content)],
    ),
  );
  const actions = (entries: typeof history) =>
    entries.flatMap((entry) =>
      (entry.tool_calls ?? []).flatMap((value) => {
        const call = value as {
          id?: string;
          function?: { name?: string; arguments?: string };
        };
        if (!call?.function?.name) return [];
        const result = call.id ? outputs.get(call.id) : undefined;
        const form = isFormInput(call.function.name);
        return [{
          tool: call.function.name,
          input: form ? "[form input redacted]" : redact(call.function.arguments ?? "").slice(0, 4096),
          result: form ? "[form result redacted]" : redact(result ?? "").slice(0, 12000),
          error: /^(error|failed|denied|blocked)\b/i.test(result ?? ""),
        }];
      })
    ).slice(-64);
  try {
    ctx.nudge.reviewed = true;
    const feedback = await runReplyReviewer(
      {
        host: "triggerfish",
        session_id: ctx.session.id,
        model: completion.model,
        last_assistant_message: redact(summary),
        task: redact(extractText(history[start].content)),
        conversation,
        actions: actions(history.slice(start)),
        earlier_actions: actions(history.slice(0, start)),
      },
      ask,
      signal,
      mode === "installed",
    );
    if (feedback) {
      await showReviewedDraft(ctx, summary, completion.responseFeedback).catch(() => {
        ctx.signal?.throwIfAborted();
        log.warn("Could not display the reviewed draft");
      });
    }
    return feedback;
  } catch {
    ctx.signal?.throwIfAborted();
    log.warn("The final reply could not be checked by jev-no-bullshit");
  }
}

async function showReviewedDraft(
  ctx: AgentLoopContext,
  summary: string,
  responseFeedback?: ResponseFeedbackRef,
) {
  if (
    !ctx.onReplyChunk || ctx.toolPersistence ||
    ctx.state.sourceBoundTurn?.active
  ) return;
  const { config } = ctx.state;
  const draft = createThinkingFilter(false).filter(summary).visible;
  const text = reviewedDraftText(draft);
  const taint = config.getSessionTaint?.() ?? ctx.session.taint;
  const current = () =>
    !ctx.signal?.aborted &&
    (config.isToolSessionCurrent?.(ctx.session.id) ?? true) &&
    taint === (config.getSessionTaint?.() ?? ctx.session.taint);
  if (
    draft && current() &&
    (await evaluatePreOutputHook(
      config,
      ctx.session,
      text,
      ctx.targetClassification,
      true,
    )).ok && current()
  ) {
    const record = await config.messageStore?.append({
      session_id: ctx.session.id,
      role: "assistant",
      content: draft,
      classification: taint,
      reviewRedirected: true,
      ...(responseFeedback && { responseFeedback }),
    });
    if (current()) {
      ctx.state.emit({
        type: "reviewed_draft",
        entry: {
          role: "assistant",
          text,
          taint,
          messageId: record?.message_id,
          reviewRedirected: true,
          sequence: record?.sequence,
          feedbackId: record?.responseFeedback?.id,
          timestamp: record ? Date.parse(record.timestamp) : Date.now(),
        },
      });
    }
  }
}
