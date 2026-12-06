/** Search the workspace through the worker's own scoped filesystem permissions. */
import { basename, join } from "node:path";
import { RE2JS } from "re2js";
import { toRelativePath } from "./worker_paths.ts";
import { filenameMatcher } from "./workspace_glob.ts";

async function* files(root: string): AsyncGenerator<string> {
  const pending = [root];
  while (pending.length) {
    const path = pending.pop()!;
    const info = await Deno.lstat(path);
    if (info.isSymlink || await Deno.realPath(path) !== path) continue;
    if (info.isFile) yield path;
    if (info.isDirectory) {
      for await (const entry of Deno.readDir(path)) {
        if (entry.isFile || entry.isDirectory) {
          pending.push(join(path, entry.name));
        }
      }
    }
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
  const output: string[] = [];
  for await (const path of files(root)) {
    if (matchesName && !matchesName(basename(path))) continue;
    const label = toRelativePath(path, workspace);
    const text = await Deno.readTextFile(path);
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const hits = lines.map((line) => regex.test(line));
    if (!hits.includes(true)) continue;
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
  }
  return output.join("\n") || "No matches found.";
}
