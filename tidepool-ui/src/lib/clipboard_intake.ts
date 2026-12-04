import { isConnected, offTopic, onTopic, send } from "./stores/websocket.svelte.js";

/** Ask about the clipboard source before inserting any of its bytes into the draft. */
export function approveClipboardPaste(chatId: string): Promise<string | undefined> {
  if (!isConnected()) return Promise.reject(new Error("Reconnect before pasting."));
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    function cleanup() {
      offTopic("chats", receive);
      offTopic("shell", disconnect);
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId !== requestId) return;
      cleanup();
      if (event.type !== "clipboard_result" || !event.level) reject(new Error(String(event.message ?? "Clipboard approval failed.")));
      else resolve(typeof event.ticket === "string" ? event.ticket : undefined);
    }
    function disconnect(event: Record<string, unknown>) {
      if (event.type !== "ws_disconnected") return;
      cleanup();
      reject(new Error("Connection lost before clipboard approval."));
    }
    onTopic("chats", receive);
    onTopic("shell", disconnect);
    send({ topic: "chats", action: "clipboard", chatId, requestId });
  });
}
