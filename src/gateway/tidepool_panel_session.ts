/** @module gateway/tidepool_panel_session */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  captureOwnerSocket,
  preserveChatSocketBinding,
} from "../core/owner_socket.ts";
import {
  createSession,
  type SessionState,
  updateTaint,
} from "../core/types/session.ts";
import type { ChatSessionConfig } from "./chat_session_config.ts";
import type { ChatSession } from "./chat_session_interface.ts";

interface PanelState {
  session: SessionState;
}
const panel = new AsyncLocalStorage<PanelState>();

/** Tool backends sharing gateway infrastructure see the invoking UI operation's state. */
export function scopedSessionState(initial: SessionState): PanelState {
  let main = initial;
  return {
    get session() {
      return panel.getStore()?.session ?? main;
    },
    set session(value) {
      const local = panel.getStore();
      if (local) local.session = value;
      else main = value;
    },
  };
}

/** Non-chat operators share the authenticated endpoint, never a conversation transcript or mutable taint. */
export function isolateTidepoolPanelOperations(
  chat: ChatSession,
  config: ChatSessionConfig,
  build: (config: ChatSessionConfig) => ChatSession,
) {
  async function run<T>(operation: (isolated: ChatSession) => Promise<T>) {
    const current = captureOwnerSocket(chat);
    if (!current()) throw new Error("Owner connection unavailable.");
    const owner = config.getSession?.() ?? config.session;
    const local = {
      session: createSession({
        userId: owner.userId,
        channelId: "tidepool-management" as SessionState["channelId"],
        bumpersEnabled: config.getBumpersEnabled?.() ?? owner.bumpersEnabled,
      }),
    };
    return await panel.run(local, async () => {
      const isolated = preserveChatSocketBinding(
        chat,
        build({
          ...config,
          session: local.session,
          getSession: () => local.session,
          getSessionTaint: () => local.session.taint,
          escalateTaint: (level, reason) => {
            local.session = updateTaint(local.session, level, reason);
          },
          resetSession: undefined,
          toggleSessionBumpers: undefined,
          messageStore: undefined,
          lineageStore: undefined,
        }),
      );
      return await operation(isolated);
    });
  }
  return Object.assign(chat, {
    runTidepoolManagement: (
      ...args: Parameters<NonNullable<ChatSession["runTidepoolManagement"]>>
    ) => run((s) => s.runTidepoolManagement!(...args)),
    runSavedWorkflow: (
      ...args: Parameters<NonNullable<ChatSession["runSavedWorkflow"]>>
    ) => run((s) => s.runSavedWorkflow!(...args)),
    readSentinelCaseEvidence: (
      ...args: Parameters<NonNullable<ChatSession["readSentinelCaseEvidence"]>>
    ) => run((s) => s.readSentinelCaseEvidence!(...args)),
    readSentinelTrafficDownloadPage: (
      ...args: Parameters<
        NonNullable<ChatSession["readSentinelTrafficDownloadPage"]>
      >
    ) => run((s) => s.readSentinelTrafficDownloadPage!(...args)),
    readSentinelWorkerNarrative: (
      ...args: Parameters<
        NonNullable<ChatSession["readSentinelWorkerNarrative"]>
      >
    ) => run((s) => s.readSentinelWorkerNarrative!(...args)),
    readSentinelDiscoverySource: (
      ...args: Parameters<
        NonNullable<ChatSession["readSentinelDiscoverySource"]>
      >
    ) => run((s) => s.readSentinelDiscoverySource!(...args)),
  });
}
