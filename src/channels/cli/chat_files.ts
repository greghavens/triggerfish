/**
 * Resolve explicit file references and paths inserted by terminal file drops.
 * @module
 */

import { basename, isAbsolute } from "@std/path";
import { Buffer } from "node:buffer";
import { chatCommandName } from "../../core/chat_command.ts";
import {
  attachmentBytes,
  buildChatContent,
  type ChatAttachment,
  chatImageMediaType,
  type ImageContentBlock,
  MAX_CHAT_ATTACHMENTS,
  MAX_IMAGE_BYTES,
  type MessageContent,
  validAttachmentName,
} from "../../core/image/content.ts";

const pathToken =
  /(?:"(?:\\.|[^"\\])*"|'[^']*'|\\[\\\s'"]|[^\s"'\\]|\\(?![\\\s'"]))+/g;

function unquote(token: string): string {
  return token.replace(
    /'([^']*)'|"((?:\\.|[^"\\])*)"|\\([\\\s'"])/g,
    (_, single, double, escaped) =>
      single ?? double?.replace(/\\(["\\])/g, "$1") ?? escaped,
  );
}

function pathAtHome(path: string): string {
  const home = Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE");
  return home && /^[~][\\/]/.test(path) ? home + path.slice(1) : path;
}

async function droppedPath(token: string): Promise<string | undefined> {
  let path = unquote(token);
  if (path.startsWith("file://")) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return;
      path = decodeURIComponent(url.pathname);
      if (Deno.build.os === "windows" && /^\/[a-z]:/i.test(path)) {
        path = path.slice(1);
      }
    } catch {
      return;
    }
  }
  if (!isAbsolute(path)) return;
  const info = await Deno.stat(path).catch(() => undefined);
  if (info?.isFile) return path;
}

/** A terminal drop typically inserts shell-quoted absolute paths or file URIs. */
async function droppedChatPaths(text: string): Promise<string[]> {
  const whole = await droppedPath(text.trim());
  if (whole) return [whole];
  const tokens = [...text.matchAll(pathToken)].map(([token]) => token);
  if (tokens.length < 2 || tokens.length > MAX_CHAT_ATTACHMENTS) return [];
  const paths = await Promise.all(tokens.map(droppedPath));
  return paths.every((path): path is string => path !== undefined) ? paths : [];
}

export async function droppedChatReferences(
  text: string,
): Promise<string | undefined> {
  const paths = await droppedChatPaths(text);
  if (!paths.length) return;
  return paths.map((path) => '@"' + path.replace(/[\\"]/g, "\\$&") + '"').join(
    " ",
  );
}

async function readAttachment(
  path: string,
  limit: number,
): Promise<ChatAttachment> {
  const name = basename(path);
  if (!validAttachmentName(name)) {
    throw new Error("Use a file with a valid name.");
  }
  const info = await Deno.stat(path).catch(() => undefined);
  if (!info?.isFile) throw new Error(`Could not read file "${name}".`);
  const tooLarge = new Error("Attachments can total up to 10 MB per message.");
  if (info.size > limit) throw tooLarge;

  let bytes: Uint8Array;
  try {
    using file = await Deno.open(path, { read: true });
    const opened = await file.stat();
    if (!opened.isFile) throw new Error("Expected a regular file.");
    if (opened.size > limit) throw tooLarge;
    bytes = new Uint8Array(opened.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = await file.read(bytes.subarray(length));
      if (count === null) break;
      length += count;
    }
    if (length > limit) throw tooLarge;
    if (length !== opened.size) {
      throw new Error("File size changed while reading.");
    }
    bytes = bytes.subarray(0, length);
  } catch (error) {
    if (error === tooLarge) throw error;
    throw new Error(`Could not read file "${name}".`);
  }
  const data = Buffer.from(bytes).toString("base64");
  const mime = chatImageMediaType(name);
  const origin = await Deno.realPath(path);
  return mime && data
    ? {
      type: "image",
      name, origin,
      source: { type: "base64", media_type: mime, data },
    }
    : { type: "file", name, data, origin };
}

export async function resolveCliChatContent(
  text: string,
  pasted: readonly ImageContentBlock[] = [],
): Promise<MessageContent> {
  if (chatCommandName(text)) return text;
  const paths: string[] = [];
  const references = new RegExp(`(^|\\s)@(${pathToken.source})`, "g");
  let caption = "";
  let cursor = 0;
  for (const match of text.matchAll(references)) {
    const path = pathAtHome(unquote(match[2]));
    if (
      !path ||
      (!/^["']/.test(match[2]) && !isAbsolute(path) && !/^\.{1,2}[\\/]/.test(path) &&
        !(await Deno.stat(path).catch(() => undefined))?.isFile)
    ) continue;
    paths.push(path);
    caption += text.slice(cursor, match.index) + match[1];
    cursor = match.index + match[0].length;
  }
  caption += text.slice(cursor);

  if (!paths.length) {
    const dropped = await droppedChatPaths(text);
    if (dropped.length) {
      paths.push(...dropped);
      caption = "";
    }
  }

  const files: ChatAttachment[] = [...pasted];
  if (files.length + paths.length > MAX_CHAT_ATTACHMENTS) {
    throw new Error("Attach up to 16 files per message.");
  }
  let remaining = MAX_IMAGE_BYTES -
    files.reduce((total, file) => total + attachmentBytes(file), 0);
  for (const path of paths) {
    const file = await readAttachment(path, remaining);
    remaining -= attachmentBytes(file);
    files.push(file);
  }
  return buildChatContent(caption, files);
}
