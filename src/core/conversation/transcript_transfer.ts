/** Portable, classified conversation records shared by Code transcript operations. */
import {
  type ContentBlock,
  parseChatContent,
  validAttachmentName,
} from "../image/content.ts";
import { projectStoredSkillActivation } from "./skill_activation.ts";
import { isGeneratedImage } from "../image/generated_image.ts";
import { createThinkingFilter } from "../streaming/think_filter.ts";
import {
  redactCredentialText,
  redactLogText,
  redactSecretValue,
} from "../logger/redactor.ts";
import {
  canFlowTo,
  CLASSIFICATION_ORDER,
  type ClassificationLevel,
} from "../types/classification.ts";
import type {
  ConversationRecord,
  ConversationRole,
} from "./conversation_types.ts";

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const roles = new Set<ConversationRole>([
  "user",
  "assistant",
  "tool_call",
  "compaction_summary",
]);
const maxSequence = 999_999_999_998;

export type TransferRecord = Omit<
  ConversationRecord,
  | "session_id"
  | "expiresAt"
  | "lineage_id"
  | "managedTranscriptIdentity"
  | "responseFeedback"
  | "queuedPromptId"
  | "workerResultId"
  | "reasoning"
>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function transcriptText(value: unknown) {
  return typeof value === "string" ? redactCredentialText(value) : undefined;
}

export function publicTranscriptText(
  role: ConversationRole,
  content: string,
): string {
  const visible = (role === "assistant" || role === "compaction_summary") &&
      /<\/?think(?:ing)?>/i.test(content)
    ? createThinkingFilter(false).filter(content).visible
    : content;
  return redactCredentialText(role === "user" ? projectStoredSkillActivation(visible) : visible);
}

function safeStructured(value: unknown) {
  return object(redactSecretValue(object(value)));
}

function redactArguments(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const parsed: unknown = JSON.parse(value);
    return JSON.stringify(redactSecretValue(parsed));
  } catch {
    return;
  }
}

function transferToolCalls(value: unknown) {
  if (!Array.isArray(value)) return;
  return value.flatMap<unknown>((part: unknown) => {
    const call = object(part);
    const id = transcriptText(call?.id);
    if (
      !id || !call ||
      (call.type !== undefined && call.type !== "function" &&
        call.type !== "tool_use")
    ) return [];
    const fn = object(call.function);
    const name = transcriptText(fn?.name ?? call.name);
    if (!name) return [];
    if (fn) {
      return [{
        type: "function",
        id,
        function: { name, arguments: redactArguments(fn.arguments) ?? "{}" },
      }];
    }
    return [{
      type: "tool_use",
      id,
      name,
      input: safeStructured(call.input) ?? {},
    }];
  });
}

function transferContent(value: unknown): readonly ContentBlock[] | undefined {
  const parsed = parseChatContent(value);
  if (!parsed || typeof parsed === "string") return;
  return parsed.map((part): ContentBlock => {
    if (part.type === "text") {
      return {
        type: "text",
        text: redactCredentialText(part.text),
        ...(part.origin && { origin: part.origin }),
      };
    }
    const name = transcriptText(part.name);
    const fields = {
      ...(name && validAttachmentName(name) && { name }),
      ...(part.origin === "clipboard" && { origin: "clipboard" }),
      ...(part.thumbnail && { thumbnail: part.thumbnail }),
    };
    if (part.type === "image") {
      return {
        ...fields,
        type: "image",
        source: part.source,
        ...(part.thumbnailVersion === 2 && { thumbnailVersion: 2 }),
      };
    }
    return {
      ...fields,
      type: "file",
      name: fields.name || "attachment",
      data: redactTextFile(part.data),
    };
  });
}

function redactTextFile(data: string) {
  try {
    const bytes = Uint8Array.fromBase64(data);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes);
    const redacted = redactLogText(text);
    if (text !== redacted) return new TextEncoder().encode(redacted).toBase64();
  } catch {
    // Opaque attachments are delivered only through the full classified transfer.
  }
  return data;
}

function transferFields(row: Record<string, unknown>, role: ConversationRole) {
  const calls = role === "assistant"
    ? transferToolCalls(row.tool_calls)
    : undefined;
  const toolArgs = role === "tool_call"
    ? safeStructured(row.tool_args)
    : undefined;
  const toolName = role === "tool_call"
    ? transcriptText(row.tool_name)
    : undefined;
  const callId = role === "tool_call"
    ? transcriptText(row.tool_call_id)
    : undefined;
  const multimodal = role === "user"
    ? transferContent(row.multimodal_content)
    : undefined;
  const generated = role === "assistant" && isGeneratedImage(row.generatedImage)
    ? row.generatedImage
    : undefined;
  const compaction = role === "compaction_summary"
    ? object(row.compaction)
    : undefined;
  const through = compaction?.throughSequence;
  const ids = compaction?.sourceMessageIds;
  return {
    ...(calls?.length && { tool_calls: calls }),
    ...(toolName && { tool_name: toolName }),
    ...(toolArgs && { tool_args: toolArgs }),
    ...(callId && { tool_call_id: callId }),
    ...(multimodal?.length && {
      multimodal_content: multimodal,
      vision_text: transcriptText(row.vision_text),
      image_model_route: transcriptText(row.image_model_route),
    }),
    ...(generated &&
      {
        generatedImage: {
          media_type: generated.media_type,
          data: generated.data,
        },
      }),
    ...(role === "assistant" && row.toolProgress === true &&
      { toolProgress: true as const }),
    ...(role === "assistant" && row.reviewRedirected === true &&
      { reviewRedirected: true as const }),
    ...(role === "user" && typeof row.triggerSource === "string" &&
      { triggerSource: redactCredentialText(row.triggerSource) }),
    ...(role === "assistant" && {
      provider: transcriptText(row.provider),
      model: transcriptText(row.model),
    }),
    ...(typeof row.token_count === "number" &&
      Number.isSafeInteger(row.token_count) &&
      row.token_count >= 0 && { token_count: row.token_count }),
    ...(typeof through === "number" && Number.isSafeInteger(through) &&
      through >= 0 &&
      Array.isArray(ids) &&
      ids.every((id): id is string =>
        typeof id === "string" && uuid.test(id)
      ) &&
      { compaction: { throughSequence: through, sourceMessageIds: ids } }),
  };
}

export function portableRecord(source: ConversationRecord): TransferRecord {
  return {
    message_id: source.message_id,
    timestamp: source.timestamp,
    sequence: source.sequence,
    compacted: source.compacted,
    role: source.role,
    classification: source.classification,
    content: publicTranscriptText(source.role, source.content),
    ...transferFields({ ...source }, source.role),
  };
}

export function parsePortableRecords(
  input: readonly unknown[],
  ceiling: ClassificationLevel,
): TransferRecord[] {
  const ids = new Set<string>();
  let previous = -1;
  return input.map((value) => {
    const row = object(value);
    if (!row) throw Error("Invalid transcript entry.");
    const {
      message_id,
      sequence,
      timestamp,
      compacted,
      role,
      classification,
      content,
    } = row;
    if (
      typeof message_id !== "string" || !uuid.test(message_id) ||
      ids.has(message_id) ||
      typeof sequence !== "number" || !Number.isSafeInteger(sequence) ||
      sequence <= previous || sequence > maxSequence ||
      typeof timestamp !== "string" ||
      !Number.isFinite(Date.parse(timestamp)) ||
      typeof compacted !== "boolean" || !roles.has(role as ConversationRole) ||
      typeof classification !== "string" ||
      !Object.hasOwn(CLASSIFICATION_ORDER, classification) ||
      !canFlowTo(classification as ClassificationLevel, ceiling) ||
      typeof content !== "string"
    ) {
      throw Error("Invalid transcript entry.");
    }
    const fields = transferFields(row, role as ConversationRole);
    if (fields.compaction && fields.compaction.throughSequence >= sequence) {
      throw Error("Invalid transcript compaction boundary.");
    }
    previous = sequence;
    ids.add(message_id);
    return {
      ...fields,
      message_id,
      sequence,
      timestamp: new Date(timestamp).toISOString(),
      compacted,
      role: role as ConversationRole,
      classification: classification as ClassificationLevel,
      content: publicTranscriptText(role as ConversationRole, content),
    };
  });
}
