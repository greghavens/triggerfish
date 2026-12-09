import type { ChatFileSource } from "../../../src/core/image/content.ts";
import { isConnected, offTopic, onTopic, send } from "./stores/websocket.svelte.js";

/** Ask about the clipboard source before inserting any of its bytes into the draft. */
export function approveDraftInput(chatId: string, files?: readonly ChatFileSource[]): Promise<string | undefined> {
  if (!isConnected()) return Promise.reject(new Error("Reconnect before adding chat input."));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Clipboard approval expired. Try again."));
    }, 125_000);
    function cleanup() {
      clearTimeout(timer);
      offTopic("chats", receive);
      offTopic("shell", disconnect);
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId !== requestId) return;
      cleanup();
      if (event.type !== (files ? "attachment_result" : "clipboard_result") || !event.level) reject(new Error(String(event.message ?? "Clipboard approval failed.")));
      else resolve(typeof event.ticket === "string" ? event.ticket : undefined);
    }
    function disconnect(event: Record<string, unknown>) {
      if (event.type !== "ws_disconnected") return;
      cleanup();
      reject(new Error("Connection lost before clipboard approval."));
    }
    onTopic("chats", receive);
    onTopic("shell", disconnect);
    send({ topic: "chats", action: files ? "attach_files" : "clipboard", files, chatId, requestId });
  });
}
