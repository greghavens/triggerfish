/**
 * Edit the owner’s periodic trigger instructions without rewriting other entries.
 * @module
 */

import { dirname } from "@std/path";

export function readTriggerFile(path: string): string | null {
  try {
    return Deno.readTextFileSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  }
}

function replaceTriggerFile(path: string, content: string): void {
  let mode = 0o600;
  try {
    const stat = Deno.lstatSync(path);
    if (!stat.isFile) throw new Error("TRIGGER.md must be a regular file.");
    mode = (stat.mode ?? mode) & 0o777;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const temp = Deno.makeTempFileSync({
    dir: dirname(path),
    prefix: ".trigger-",
  });
  try {
    Deno.writeTextFileSync(temp, content);
    if (Deno.build.os !== "windows") Deno.chmodSync(temp, mode);
    Deno.renameSync(temp, path);
  } catch (error) {
    Deno.removeSync(temp);
    throw error;
  }
}

/** A removal must select exactly one complete line or block of lines. */
function findTriggerEntry(content: string, entry: string): number[] {
  const matches: number[] = [];
  for (
    let index = content.indexOf(entry);
    index >= 0;
    index = content.indexOf(entry, index + entry.length)
  ) {
    const end = index + entry.length;
    if (
      (index === 0 || content[index - 1] === "\n") &&
      (end === content.length || content[end] === "\n" ||
        content.slice(end, end + 2) === "\r\n")
    ) matches.push(index);
  }
  return matches;
}

export function editTriggerFile(
  path: string,
  action: "create" | "remove" | "update",
  text: string,
  activeOverride?: string,
): string {
  const current = activeOverride ?? readTriggerFile(path) ?? "";
  const newline = current.includes("\r\n") ? "\r\n" : "\n";
  const entry = text.replaceAll(/\r?\n/g, newline);
  const matches = findTriggerEntry(current, entry);
  if (action === "remove") {
    if (matches.length !== 1) {
      return matches.length === 0
        ? "Error: The exact trigger entry was not found. Use view and copy the complete entry."
        : "Error: More than one entry matches. Include enough surrounding lines to identify one entry.";
    }
    const start = matches[0];
    const end = start + entry.length;
    const after = current.startsWith(newline, end) ? end + newline.length : end;
    const remaining = current.slice(0, start) + current.slice(after);
    replaceTriggerFile(path, remaining.trim() ? remaining : "");
    return "Removed the requested entry from TRIGGER.md.";
  }
  if (action === "update") {
    replaceTriggerFile(path, entry + newline);
    return "Updated the instructions in TRIGGER.md.";
  }
  if (matches.length > 0) {
    if (activeOverride !== undefined) replaceTriggerFile(path, current);
    return "That entry is already present in TRIGGER.md.";
  }
  const separator = !current || current.endsWith(newline + newline)
    ? ""
    : current.endsWith(newline)
    ? newline
    : newline + newline;
  replaceTriggerFile(path, current + separator + entry + newline);
  return "Added the trigger entry to TRIGGER.md.";
}
