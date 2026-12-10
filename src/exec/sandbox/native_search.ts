/**
 * Search the workspace through the worker's own scoped filesystem permissions.
 * @module
 */

import { basename, join } from "node:path";
import { RE2JS } from "re2js";
import { toRelativePath } from "./worker_paths.ts";
import { filenameMatcher } from "./workspace_glob.ts";

function inaccessible(error: unknown) {
  return error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.Busy ||
    error instanceof Deno.errors.NotADirectory;
}

async function* files(root: string): AsyncGenerator<string> {
  try {
    const info = await Deno.lstat(root);
    if (info.isSymlink || await Deno.realPath(root) !== root) return;
    if (info.isFile) yield root;
    if (info.isDirectory) {
      for await (const entry of Deno.readDir(root)) {
        if (entry.isFile || entry.isDirectory) {
          yield* files(join(root, entry.name));
        }
      }
    }
  } catch (error) {
    if (!inaccessible(error)) throw error;
  }
}

export async function searchNativeNames(
  workspace: string,
  root: string,
  pattern: string,
) {
  const matches = filenameMatcher(pattern);
  const names: string[] = [];
  let size = 0;
  for await (const path of files(root)) {
    if (!matches(basename(path))) continue;
    names.push(toRelativePath(path, workspace));
    size += path.length + 1;
    if (size > 512 * 1024 || names.length > 2000) {
      throw new Error("Filename search matched too many paths.");
    }
  }
  return names;
}

// In grep's basic syntax an unescaped +, ?, |, brace or parenthesis is literal.
function basicExpression(pattern: string) {
  let expression = "";
  let bracket = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "\\" && i + 1 < pattern.length) {
      const next = pattern[++i];
      expression += !bracket && "+?|(){}".includes(next) ? next : "\\" + next;
    } else {
      if (char === "[") bracket = true;
      if (char === "]") bracket = false;
      expression += !bracket && "+?|(){}".includes(char) ? "\\" + char : char;
    }
  }
  return expression;
}

/** Shared matcher for a single file in a native or RAM-backed workspace. */
export function nativeContentMatcher(
  input: Readonly<Record<string, unknown>>,
  pattern: string,
) {
  const regex = RE2JS.compile(
    basicExpression(pattern),
    input.ignore_case === true ? RE2JS.CASE_INSENSITIVE : 0,
  );
  return (label: string, text: string): string[] => {
    const output: string[] = [];
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const hits = lines.map((line) => regex.test(line));
    if (!hits.includes(true)) return [];
    if (input.output_mode === "count") {
      output.push(label + ":" + hits.filter(Boolean).length);
    } else if (input.output_mode !== "content") {
      output.push(label);
    } else if (text.includes("\0")) {
      output.push(`Binary file ${label} matches`);
    } else {
      const before = Number(input.context ?? input.before ?? 0);
      const after = Number(input.context ?? input.after ?? 0);
      let previous = -1;
      for (let i = 0; i < lines.length; i++) {
        if (!hits.slice(Math.max(i - after, 0), i + before + 1).some(Boolean)) {
          continue;
        }
        if ((before || after) && previous >= 0 && previous + 1 !== i) {
          output.push("--");
        }
        const separator = hits[i] ? ":" : "-";
        const number = input.line_numbers === false ? "" : (i + 1) + separator;
        output.push(label + separator + number + lines[i]);
        previous = i;
      }
    }
    return output;
  };
}

export async function searchNativeContent(
  workspace: string,
  root: string,
  input: Readonly<Record<string, unknown>>,
  pattern: string,
) {
  const regex = RE2JS.compile(
    basicExpression(pattern),
    input.ignore_case === true ? RE2JS.CASE_INSENSITIVE : 0,
  );
  const matchesName = typeof input.file_glob === "string"
    ? filenameMatcher(input.file_glob)
    : undefined;
  const limit = 512 * 1024;
  const before = Number(input.context ?? input.before ?? 0);
  const after = Number(input.context ?? input.after ?? 0);
  if (
    ![before, after].every((n) => Number.isInteger(n) && n >= 0 && n <= 1000)
  ) throw Error("Invalid search context.");
  const output: string[] = [];
  let size = 0;
  function append(line: string) {
    size += line.length + 1;
    if (size > limit || output.length >= 2000) {
      throw Error("Content search matched too much output.");
    }
    output.push(line);
  }
  for await (const path of files(root)) {
    if (matchesName && !matchesName(basename(path))) continue;
    const label = toRelativePath(path, workspace);
    const start = output.length, startSize = size;
    let hits = 0, number = 0, lastHit = -Infinity, emitted = 0, contextSize = 0;
    let binary = false;
    const previous: { number: number; line: string }[] = [];
    const emit = (n: number, line: string, hit: boolean) => {
      if (n <= emitted) return;
      if ((before || after) && emitted > 0 && emitted + 1 !== n) append("--");
      const separator = hit ? ":" : "-";
      append(
        label + separator +
          (input.line_numbers === false ? "" : n + separator) + line,
      );
      emitted = n;
    };
    const inspect = (line: string) => {
      number++;
      const hit = regex.test(line);
      if (hit) {
        hits++;
        lastHit = number;
      }
      if (input.output_mode !== "content" || binary) return;
      if (hit) {
        for (const item of previous) emit(item.number, item.line, false);
      }
      if (number <= lastHit + after) emit(number, line, hit);
      if (before) {
        previous.push({ number, line });
        contextSize += line.length;
        if (previous.length > before) {
          contextSize -= previous.shift()!.line.length;
        }
        if (contextSize > limit) {
          throw Error("Search context exceeds the size limit.");
        }
      }
    };
    try {
      using file = await Deno.open(path);
      const chunk = new Uint8Array(32 * 1024);
      const decoder = new TextDecoder();
      let pending = "";
      let n;
      while ((n = await file.read(chunk)) !== null) {
        const part = decoder.decode(chunk.subarray(0, n), { stream: true });
        if (!binary && part.includes("\0")) {
          binary = true;
          output.length = start;
          size = startSize;
        }
        const lines = (pending + part).split("\n");
        pending = lines.pop()!;
        if (pending.length > limit) {
          throw Error("Search line exceeds the size limit.");
        }
        for (const line of lines) {
          inspect(line.endsWith("\r") ? line.slice(0, -1) : line);
        }
        if (
          hits && input.output_mode !== "count" &&
          (input.output_mode !== "content" || binary)
        ) break;
      }
      pending += decoder.decode();
      if (pending) inspect(pending);
    } catch (error) {
      if (!inaccessible(error)) throw error;
      output.length = start;
      size = startSize;
      continue;
    }
    if (!hits) continue;
    if (input.output_mode === "count") append(label + ":" + hits);
    else if (input.output_mode !== "content") append(label);
    else if (binary) append("Binary file " + label + " matches");
  }
  return output.join("\n") || "No matches found.";
}
