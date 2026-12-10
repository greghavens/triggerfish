/** @module gateway/project_format */

import { extname } from "@std/path";
import { applyFileEdits, parseFileEdits } from "../exec/sandbox/file_edits.ts";
import { readProjectText } from "./project_instructions.ts";

const supported = new Set([
  "css",
  "html",
  "js",
  "jsx",
  "ts",
  "tsx",
  "json",
  "jsonc",
  "md",
]);
const maxBytes = 128 * 1024;

/** Format a proposed edit through stdin before the sandbox commits it. */
export async function projectFormattedInput(
  root: string,
  relative: string,
  tool: "write_file" | "edit_file",
  input: Record<string, unknown>,
  signal?: AbortSignal,
) {
  const extension = extname(relative).slice(1);
  if (!supported.has(extension)) return input;
  let previous: string | undefined;
  let proposed = input.content;
  if (tool === "edit_file") {
    const edits = parseFileEdits(input);
    if (!edits.ok) return input;
    previous = await readProjectText(root, relative, maxBytes).catch(() =>
      undefined
    );
    if (previous === undefined) return input;
    const changed = applyFileEdits(previous, edits.value);
    if (!changed.ok) return input;
    proposed = changed.value;
  }
  if (typeof proposed !== "string" || proposed.length > maxBytes) return input;
  const payload = new TextEncoder().encode(proposed);
  if (payload.length > maxBytes) return input;
  const timeout = AbortSignal.timeout(4000);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const child = new Deno.Command("deno", {
      cwd: root,
      env: { NO_COLOR: "1" },
      args: ["fmt", "--no-config", "--ext", extension, "-"],
      stdin: "piped",
      stdout: "piped",
      stderr: "piped",
      signal: stop,
    }).spawn();
    const writer = child.stdin.getWriter();
    const [result] = await Promise.all([
      child.output(),
      writer.write(payload).finally(() => writer.close()),
    ]);
    if (!result.success || result.stdout.length > maxBytes) return input;
    const formatted = new TextDecoder("utf-8", { fatal: true }).decode(
      result.stdout,
    );
    if (previous === undefined) return { ...input, content: formatted };
    return { path: input.path, old_text: previous, new_text: formatted };
  } catch {
    signal?.throwIfAborted();
    return input;
  }
}
