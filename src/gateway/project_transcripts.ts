import type {
  ConversationAppendInput,
  MessageStore,
} from "../core/conversation/mod.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

const maxTranscriptEntries = 200;
const maxTranscriptLength = 96_000;

export async function handleProjectTranscript(
  request: Record<string, unknown>,
  channelPrefix: string,
  classification: ClassificationLevel,
  storage: StorageProvider,
  messages: MessageStore,
) {
  const key = "session-id:" + channelPrefix;
  const action = request.action;
  if (action === "sessions") {
    return {
      sessions: (await storage.list(key)).map((item) => item.slice(key.length))
        .sort(),
    };
  }
  async function restore(id: unknown) {
    if (
      typeof id !== "string" ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(id)
    ) {
      throw new Error("Supply a session ID.");
    }
    const entry = await storage.get(key + id);
    if (!entry) throw new Error("The session was not found.");
    return JSON.parse(entry).id as string;
  }
  const full = request.full === true;
  const source = action === "import"
    ? undefined
    : await restore(request.session);
  const records = source ? await messages.loadSession(source) : [];
  if (
    records.some((entry) => !canFlowTo(entry.classification, classification))
  ) {
    throw new Error("The conversation cannot flow to this classification.");
  }
  if (action === "export" || action === "history") {
    const entries = full && action === "export" ? records : records
      .filter(({ role }) => role === "assistant" || role === "user")
      .map(({ role, classification, content }) => ({
        role,
        classification,
        content: redactCredentialText(content),
      }));
    return { version: 1, entries };
  }
  const raw = action === "fork"
    ? records.filter(({ role }) => role === "assistant" || role === "user")
    : (request.transcript as { version?: number; entries?: unknown } | null)
        ?.version === 1
    ? (request.transcript as { entries?: unknown }).entries
    : undefined;
  if (
    !Array.isArray(raw) || raw.length > maxTranscriptEntries ||
    JSON.stringify(raw).length > maxTranscriptLength
  ) throw new Error("Invalid or oversized transcript.");
  const session = crypto.randomUUID();
  const id = crypto.randomUUID();
  const imported: ConversationAppendInput[] = [];
  for (const entry of raw) {
    if (
      !entry || (entry.role !== "assistant" && entry.role !== "user") ||
      typeof entry.content !== "string" ||
      !["PUBLIC", "INTERNAL", "CONFIDENTIAL", "RESTRICTED"].includes(
        entry.classification,
      ) ||
      !canFlowTo(entry.classification, classification)
    ) throw new Error("Invalid transcript entry.");
    imported.push({
      session_id: id,
      role: entry.role,
      classification: entry.classification,
      content: redactCredentialText(entry.content),
    });
  }
  for (const entry of imported) await messages.append(entry);
  await storage.set(
    key + session,
    JSON.stringify({ id, createdAt: new Date().toISOString() }),
  );
  return { session, imported: imported.length };
}
