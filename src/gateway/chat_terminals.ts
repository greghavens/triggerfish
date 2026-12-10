/**
 * Bind local terminal sessions and asynchronous notices to their originating owner.
 * @module
 */

import { createSavedSourceAuthorization } from "../agent/dispatch/saved_source_authorization.ts";
import { evaluatePreOutputHook } from "../agent/dispatch/response_handling.ts";
import type { OrchestratorConfig } from "../agent/orchestrator/orchestrator_config.ts";
import type { ChatEventSender } from "../core/types/chat_event.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { SessionState } from "../core/types/session.ts";
import type { ToolExecutionContext } from "../core/types/tool.ts";
import { createTerminalSessions } from "../exec/terminal_sessions.ts";
import { getToolEgressProxyUrl } from "../core/security/tool_egress_proxy.ts";

export function createChatTerminals(options: {
  runtime(): OrchestratorConfig;
  owner(): SessionState | undefined;
  ownerId(): string;
  ownerTaint(): ClassificationLevel;
  profileRevision(): string | null;
  taint(): ClassificationLevel;
  sender(): ChatEventSender | null;
  captureRecipient(): () => boolean;
  registered(name: string): boolean;
  ceiling: ClassificationLevel;
}) {
  let sessions = createTerminalSessions();
  let retiring = Promise.resolve();
  const denied = "Error: This terminal is unavailable in the current session.";
  return {
    close() {
      const previous = sessions;
      sessions = createTerminalSessions();
      const closing = Promise.all([retiring, previous.close()]).then(() => {});
      retiring = closing.catch(() => {});
      return closing;
    },
    async execute(
      name: string,
      args: Record<string, unknown>,
      context?: ToolExecutionContext,
    ) {
      const owner = options.owner();
      const taint = options.taint();
      const send = options.sender();
      const recipient = options.captureRecipient();
      const manager = sessions;
      const profile = options.profileRevision();
      const deny = () => {
        context?.onDispatchDenied?.();
        return denied;
      };
      if (
        !owner || !send || profile === null ||
        !context?.isCurrentInteractiveOwner?.() ||
        !context.isDispatchCurrent || !context.signal ||
        !context.afterApprovedResponse
      ) return deny();
      let watermark = taint;
      const retained = () => {
        const label = options.ownerTaint();
        if (
          sessions !== manager || options.ownerId() !== owner.id ||
          profile !== options.profileRevision() ||
          !canFlowTo(watermark, label) ||
          !canFlowTo(label, options.ceiling) || !options.registered(name)
        ) return false;
        watermark = label;
        return true;
      };
      const sourceCurrent = () =>
        retained() && options.owner()?.id === owner.id &&
        options.taint() === taint;
      const runtime = options.runtime();
      const configured = runtime.configureToolCall?.(name, args);
      const visible = (tool: string) => {
        if (!options.registered(tool)) return false;
        const skill = runtime.getActiveSkillContext?.()?.requiresTools;
        const tools = runtime.filterTools?.(runtime.tools ?? [], true) ??
          runtime.tools ?? [];
        return [tool, "run_command"].every((required) =>
          (!skill || skill.includes(required)) &&
          tools.some((t) => t.name === required)
        );
      };
      const current = () =>
        sourceCurrent() && context.isCurrentInteractiveOwner?.() === true &&
        context.isDispatchCurrent?.() === true;
      if (!current()) return deny();
      context.bindResponseSource?.(sourceCurrent);
      const scope = owner.id;
      let committed = false;
      let resultBound = false;
      let noticeSource: (() => boolean) | undefined;
      const pending: (() => void)[] = [];
      // While Tor egress is on, network terminals are forced through the
      // gateway egress proxy regardless of the proxy the model supplied.
      const egressUrl = getToolEgressProxyUrl();
      const callArgs = egressUrl !== undefined && args.network === true
        ? { ...args, proxy: egressUrl }
        : args;
      const result = await manager.execute(
        name,
        callArgs,
        scope,
        () =>
          resultBound && name === "shell_open"
            ? retained() && (committed || !context.signal?.aborted) &&
              (!options.owner() ||
                (visible(name) && (configured?.isCurrent() ?? true)))
            : current(),
        context.signal,
        (notice) => {
          const publish = async () => {
            if (!retained() || options.owner()?.id !== owner.id) return;
            const label = options.ownerTaint();
            const call = {
              name: "shell_read",
              args: { session_id: notice.session_id },
            };
            const canRead = () =>
              recipient() && retained() && options.owner()?.id === owner.id &&
              options.taint() === label &&
              noticeSource?.() === true &&
              visible(call.name) &&
              (runtime.configureToolCall?.(call.name, call.args)?.isCurrent() ??
                true);
            const message = JSON.stringify(notice);
            const delivery: OrchestratorConfig = {
              ...runtime,
              getSessionTaint: () => label,
              isOwnerSession: () => true,
              isTriggerSession: () => false,
              getNonOwnerCeiling: () => null,
              hookRunner: {
                ...runtime.hookRunner,
                evaluateHook(hook, ctx) {
                  return runtime.hookRunner.evaluateHook(hook, {
                    ...ctx,
                    input: { ...ctx.input, terminal_notice: true },
                    auditInput: {
                      ...(ctx.auditInput ?? ctx.input),
                      terminal_notice: true,
                    },
                  });
                },
              },
            };
            const auth = createSavedSourceAuthorization(delivery, owner);
            if (
              canRead() && await auth.authorizeSavedCall(call, label) &&
              canRead() &&
              await auth.authorizeSavedResponse(call.name, message, label) &&
              canRead() &&
              (await evaluatePreOutputHook(
                delivery,
                owner,
                message,
                options.ceiling,
                true,
              )).ok &&
              canRead()
            ) send({ type: "notification", message });
          };
          const deliver = () => {
            void publish().catch(() => {});
          };
          if (committed) deliver();
          else if (pending.length < 64) pending.push(deliver);
        },
        (check) => {
          // Once bound, dispatch itself consults this check. The persistent
          // opener must use its independent owner and configuration checks.
          resultBound = true;
          if (name === "shell_open") noticeSource = check;
          context.bindResponseSource?.(check);
        },
        context.afterApprovedResponse,
      );
      if (name === "shell_open" && result.startsWith("{")) {
        const id = JSON.parse(result).session_id;
        if (typeof id === "string") {
          // A denied POST must not leave an undisclosed process running.
          const discard = () => {
            if (!committed) {
              void manager.discardUnpublished(id, scope).catch(() => {});
            }
          };
          if (context.signal.aborted) {
            discard();
          } else {
            context.signal.addEventListener("abort", discard, { once: true });
          }
        }
        context.afterApprovedResponse(async () => {
          if (!current()) throw new Error("The terminal session changed.");
          committed = true;
          for (const deliver of pending.splice(0)) deliver();
          await Promise.resolve();
        });
      }
      return current() ? result : deny();
    },
  };
}
