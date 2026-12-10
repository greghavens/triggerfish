/**
 * Resolves project files and reads project instructions.
 *
 * @module
 */

import { join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";

const maximumBytes = 64 * 1024;

/** Check every existing path component against the checkout boundary. */
export async function projectPath(
  root: string,
  relative?: string,
  missing = false,
): Promise<string> {
  if (relative !== undefined && !isCodingPath(relative)) {
    throw new Error("Invalid repository path.");
  }
  if (await Deno.realPath(root) !== root) throw new Error("Invalid checkout.");
  let path = root;
  for (const part of relative?.split("/") ?? []) {
    path = join(path, part);
    try {
      const info = await Deno.lstat(path);
      if (info.isSymlink || (info.isFile && (info.nlink ?? 1) > 1)) {
        throw new Error("Repository links are unavailable.");
      }
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound) || !missing) throw error;
    }
  }
  return path;
}

/** Read bounded text without opening symlinks or special files. */
export async function readProjectText(
  root: string,
  relative: string,
  limit = maximumBytes,
) {
  const path = await projectPath(root, relative);
  const info = await Deno.lstat(path);
  if (!info.isFile || info.size > limit) {
    throw new Error("Invalid or oversized project file.");
  }
  using file = await Deno.open(path);
  const opened = await file.stat();
  if (
    opened.ino !== info.ino || opened.dev !== info.dev ||
    opened.size !== info.size
  ) {
    throw new Error("Project file changed during read.");
  }
  const bytes = new Uint8Array(info.size + 1);
  let length = 0;
  while (length < bytes.length) {
    const count = await file.read(bytes.subarray(length));
    if (count === null) break;
    length += count;
  }
  if (length !== info.size) {
    throw new Error("Project file changed during read.");
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(
    bytes.subarray(0, length),
  );
}

/** Read instructions for the selected path inside one admitted project checkout. */
export async function readProjectInstructions(
  root: string,
  selection?: string,
  explicit: readonly string[] = [],
): Promise<string[]> {
  if (selection !== undefined && !isCodingPath(selection)) {
    throw new Error("Invalid project directory.");
  }
  const prefix: string[] = [];
  const candidates = new Set(["AGENTS.md"]);
  for (const part of selection?.split("/") ?? []) {
    prefix.push(part);
    candidates.add(prefix.join("/") + "/AGENTS.md");
  }
  for (const path of explicit) {
    if (!isCodingPath(path)) throw new Error("Invalid instruction file.");
    candidates.add(path);
  }
  const result: string[] = [];
  let bytesLeft = maximumBytes;
  for (const relative of candidates) {
    try {
      const source = await readProjectText(root, relative, bytesLeft);
      bytesLeft -= new TextEncoder().encode(source).length;
      const text = source.trim();
      if (text) result.push(`Project instructions from ${relative}:\n${text}`);
    } catch (error) {
      if (
        !(error instanceof Deno.errors.NotFound) || explicit.includes(relative)
      ) throw error;
    }
  }
  return result;
}
