/**
 * Reads and writes the files associated with a conversation branch.
 *
 * @module
 */

import { open } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, isAbsolute, join, relative } from "@std/path";
import { parseNativeToolCalls } from "../../../agent/dispatch/tool_format.ts";
import { recordedFileChange } from "../../../core/conversation/file_change.ts";
import type { ConversationRecord } from "../../../core/conversation/mod.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  applyFileEdits,
  parseFileEdits,
} from "../../../exec/sandbox/file_edits.ts";
import {
  type ClassificationLevel,
  maxClassification,
} from "../../../core/types/classification.ts";

import type { MemoryJail } from "../../../exec/memory_jail.ts";

const log = createLogger("branch-files");

function workspaceRelative(path: string, root: string) {
  const name = relative(root, isAbsolute(path) ? path : join(root, path));
  if (!name || isAbsolute(name) || name.split(/[\\/]/).includes("..")) return;
  return name;
}

/** An edit of a pre-existing file may have no original write in history.
 * The live file is evidence only if its inode still predates the cutoff. */
async function unchangedFile(path: string, root: string, cutoff: number) {
  try {
    const realRoot = await Deno.realPath(root);
    const expected = join(realRoot, relative(root, path));
    if (await Deno.realPath(path) !== expected) return;
    await using file = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    const before = await file.stat({ bigint: true });
    const entry = await Deno.lstat(path);
    if (
      !before.isFile() || before.nlink !== 1n ||
      entry.ino !== Number(before.ino) || entry.dev !== Number(before.dev) ||
      await Deno.realPath(path) !== expected ||
      before.ctimeMs > BigInt(cutoff) || before.mtimeMs > BigInt(cutoff)
    ) return;
    const data = await file.readFile("utf8");
    const after = await file.stat({ bigint: true });
    if (after.ctimeNs === before.ctimeNs && after.size === before.size) {
      return data;
    }
  } catch (error) {
    if (
      !(error instanceof Deno.errors.NotFound) &&
      (error as NodeJS.ErrnoException).code !== "ENOENT"
    ) throw error;
  }
}

export async function branchFiles(
  rows: readonly ConversationRecord[],
  boundary: ConversationRecord,
  sourceRoot: string,
  sourceJail?: MemoryJail,
  workerRows: readonly ConversationRecord[] = [],
) {
  const files = new Map<
    string,
    { content?: string; level: ClassificationLevel; jailVersion?: string }
  >();
  const calls = new Map<string, ReturnType<typeof parseNativeToolCalls>>();
  const timeline = [...rows.filter(row => row.sequence <= boundary.sequence), ...workerRows]
    .sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
  for (const row of timeline) {
    if (row.role === "assistant") {
      calls.set(row.session_id, row.tool_calls
        ? parseNativeToolCalls(row.tool_calls, log, true)
        : []);
    }
    if (row.role !== "tool_call") continue;
    const change = recordedFileChange(row.tool_name, row.content);
    if (!change) continue;
    const level = row.classification;
    const name = workspaceRelative(
      change.path,
      join(sourceRoot, level.toLowerCase()),
    );
    if (!name) continue; // External files are never imported into the chat's workspace.
    const path = join(level.toLowerCase(), name);
    const args = row.tool_args?._truncated
      ? calls.get(row.session_id)?.find((call) =>
        call.id && call.id === row.tool_call_id && call.name === row.tool_name
      )?.args
      : row.tool_args;
    let content: string | undefined;
    if (change.operation === "Wrote" && typeof args?.content === "string") {
      content = args.content;
    }
    if (change.operation === "Edited" && args) {
      const previous = files.get(path)?.content;
      const edits = parseFileEdits(args);
      if (previous !== undefined && edits.ok) {
        const updated = applyFileEdits(previous, edits.value);
        if (updated.ok) content = updated.value;
      }
    }
    files.set(path, { content, level, jailVersion: change.jailVersion });
  }
  let floor: ClassificationLevel = "PUBLIC";
  const contents = new Map<string, string>();
  for (const [path, { content, level, jailVersion }] of files) {
    const cutoff = Date.parse(boundary.timestamp);
    let text = content;
    if (sourceJail) {
      const entry = sourceJail.exportEntry(path);
      if (entry.ok && (entry.value.version === jailVersion || entry.value.modified < cutoff)) {
        // The edit receipt disambiguates writes in the same clock tick. Older
        // receipts can use a live entry only if it strictly predates the cutoff.
        text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(entry.value.bytes);
      }
    } else if (text === undefined) {
      text = await unchangedFile(
        join(sourceRoot, path),
        join(sourceRoot, level.toLowerCase()),
        cutoff,
      );
    }
    if (text === undefined) {
      throw Error(
        "The saved version of " + basename(path) +
          " is unavailable at this message.",
      );
    }
    contents.set(path, text);
    floor = maxClassification(floor, level);
  }
  return { contents, floor };
}

/** Destination is an exclusively created, unpublished branch directory. */
export async function writeBranchFiles(
  root: string,
  files: Map<string, string>,
) {
  for (const [name, content] of files) {
    const path = join(root, name);
    await Deno.mkdir(dirname(path), { recursive: true });
    await Deno.writeTextFile(path, content, { createNew: true });
  }
}
