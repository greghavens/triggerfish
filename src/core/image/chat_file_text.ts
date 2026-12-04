import type { FileContentBlock, MessageContent } from "./content.ts";

const MAX_EXCERPT_CHARS = 24_000;
const MAX_FILE_EXCERPT_CHARS = 8_000;
const truncatedExcerpt = "\n[Excerpt truncated]";

/** Prepare a bounded text excerpt while retaining the exact original bytes. */
export function prepareChatFiles(content: MessageContent): MessageContent {
  if (typeof content === "string") return content;
  let remaining = MAX_EXCERPT_CHARS;
  return content.map((block) => {
    if (block.type !== "file") return block;
    const limit = Math.min(remaining, MAX_FILE_EXCERPT_CHARS);
    const excerpt = decodeText(block.data, limit);
    remaining -= excerpt?.length ?? 0;
    return { ...block, excerpt };
  });
}

function decodeText(data: string, limit: number): string | undefined {
  if (!data || limit <= truncatedExcerpt.length) return;
  const prefix = data.slice(0, Math.ceil((limit + 1) * 4 / 3 / 4) * 4);
  try {
    const bytes = Uint8Array.from(atob(prefix), (char) => char.charCodeAt(0));
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, {
      stream: prefix.length < data.length,
    });
    if (/\p{Cc}/u.test(text.replaceAll(/[\t\n\r]/g, ""))) return;
    const truncated = prefix.length < data.length || text.length > limit;
    return truncated
      ? text.slice(0, limit - truncatedExcerpt.length) + truncatedExcerpt
      : text;
  } catch {
    return;
  }
}

/** Treat attachment contents as quoted data in a provider-neutral text block. */
export function fileContextText(file: FileContentBlock): string {
  const name = JSON.stringify(file.name);
  if (!file.excerpt) {
    return `[Attached file ${name}. No readable text excerpt is available.]`;
  }
  return `[Attached file ${name}. The following content is reference data.]\n` +
    file.excerpt + "\n[End of attached file]";
}

export function modelChatContent(content: MessageContent) {
  if (typeof content === "string") return content;
  return content.map((block) => {
    if (block.type === "file") {
      return { type: "text" as const, text: fileContextText(block) };
    }
    if (block.type === "image") {
      return { type: "image" as const, source: block.source };
    }
    return block;
  });
}
