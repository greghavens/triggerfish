import {markClipboardText} from "../../../src/core/image/content.ts";
import { tick } from "svelte";
import { buildChatContent } from "./chat_content.js";
import { chatCommandName } from "../../../src/core/chat_command.ts";
import { chatAction, chatDestination } from "./chat_actions.js";
import { sendMessage, showChatAction } from "./stores/chat.svelte.js";
import { changeThreadContext, getDraftAttachments, getThread, openChat, OWNER_CHAT, selectThreadModel, sendThreadMessage, setDraftAttachments } from "./stores/chats.svelte.js";
import { managementView, navigateTo } from "./stores/nav.svelte.js";
import { selectSavedWorkflows } from "./stores/workflows.svelte.js";

export { chatCommandName };

const ownerCommands = new Set([
  "/sentinel", "/sentinel-agent", "/sentinel-traffic", "/sentinel-retest", "/sentinel-recheck", "/sentinel-attack",
  "/conversation", "/recover", "/recover-subagent", "/recover-team", "/agent-profile",
  "/goal", "/btw", "/connect", "/model", "/models",
]);

/** Dispatch keyboard, send-button, and command picker submissions in the selected tab. */
export function submitChatInput(input: string, chatId?: string, pasted=false,clipboardTicket?:string): boolean {
  const text = input.trim();
  const name = chatCommandName(text);
  if (!name || pasted) {
    if (!chatId) sendMessage(input,pasted,clipboardTicket);
    else if (getThread(chatId)?.loaded) {
      const content = buildChatContent(input, getDraftAttachments(chatId));
      if (!sendThreadMessage(chatId, pasted?markClipboardText(content,clipboardTicket):content)) return false;
      setDraftAttachments(chatId, []);
    }
    else return false;
    return true;
  }

  const action = chatAction(text);
  if (action) {
    if (chatId && ["agents", "recover", "conversation"].includes(action.view)) openChat(OWNER_CHAT);
    showChatAction(action);
    return true;
  }

  if (chatId && name === "/sentinel") {
    if (!getThread(chatId)?.loaded) return false;
    sendThreadMessage(chatId, text);
    return true;
  }
  const destination = chatDestination(text);
  if (destination) {
    showChatAction();
    if (text === "/cron") selectSavedWorkflows();
    if (text === "/skill") {
      managementView.selected = "tools";
      managementView.catalogSearch = "skill";
    }
    if (["/approve", "/deny", "/approvals"].includes(text)) managementView.openInbox = true;
    navigateTo(destination);
    const headings: Record<string, string> = {
      "/sentinel-traffic": "traffic-heading", "/sentinel-agent": "activity-heading",
      "/sentinel-retest": "queue-heading", "/sentinel-recheck": "queue-heading",
      "/sentinel-attack": "attack-heading",
    };
    const heading = headings[text];
    if (heading) void tick().then(() => document.getElementById(heading)?.scrollIntoView({ block: "start" }));
    return true;
  }

  if (text === "/clear" || text === "/reset" || text === "/compact") {
    if (chatId) changeThreadContext(chatId, text === "/compact" ? "compact" : "clear");
    else sendMessage(text);
    return true;
  }

  if (text === "/bumpers") {
    if (chatId) {
      if (!getThread(chatId)?.loaded) return false;
      changeThreadContext(chatId, "bumpers");
    } else sendMessage(text);
    return true;
  }

  if (text === "/jail" && chatId) {
    if (!getThread(chatId)?.loaded) return false;
    changeThreadContext(chatId, "jail");
    return true;
  }

  const model = /^\/models?\s+(\S+)$/.exec(text);
  if (chatId && model) {
    selectThreadModel(chatId, model[1]);
    return true;
  }

  if (name && ownerCommands.has(name)) {
    const command = text === "/goal" ? "/goal status" : text;
    if (chatId) showChatAction({ view: "owner", value: command });
    else sendMessage(command);
    return true;
  }

  showChatAction({ view: "help", unknown: name === "/" ? undefined : name });
  return true;
}
