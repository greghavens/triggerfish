/**
 * Parse and derive the pinned `*** Begin Patch` multi-file patch grammar.
 *
 * Pure text semantics only: no filesystem access, no command execution and
 * no path authority. Callers resolve and authorize every path (including both
 * ends of a move) and apply the derived contents through their own journaled
 * writer. The grammar and matching rules follow the pinned upstream
 * `Patch.parse` / `Patch.derive` implementation.
 *
 * @module
 */

import type { Result } from "../types/classification.ts";

/** Maximum accepted patch text, in UTF-16 code units and UTF-8 bytes. */
export const MAX_CHECKOUT_PATCH_TEXT = 128_000;
/** Maximum file operations in one patch, matching structured patches. */
export const MAX_CHECKOUT_PATCH_HUNKS = 32;

export interface CheckoutPatchChunk {
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly changeContext?: string;
  readonly endOfFile?: boolean;
}

export type CheckoutPatchHunk =
  | { readonly type: "add"; readonly path: string; readonly contents: string }
  | { readonly type: "delete"; readonly path: string }
  | {
    readonly type: "update";
    readonly path: string;
    readonly movePath?: string;
    readonly chunks: readonly CheckoutPatchChunk[];
  };

const begin = "*** Begin Patch";
const end = "*** End Patch";
const addHeader = "*** Add File: ";
const deleteHeader = "*** Delete File: ";
const updateHeader = "*** Update File: ";
const moveHeader = "*** Move to: ";
const endOfFile = "*** End of File";
const environmentHeader = "*** Environment ID:";

function invalidHunk(lineNumber: number, line: string, reason?: string) {
  return reason
    ? `Invalid hunk at line ${lineNumber}: ${reason}`
    : `Invalid hunk at line ${lineNumber}: '${line}' is not a valid hunk header. Valid hunk headers: '*** Add File: {path}', '*** Delete File: {path}', '*** Update File: {path}'`;
}

function boundary(which: "first" | "last") {
  return `The ${which} line of the patch must be '${
    which === "first" ? begin : end
  }'`;
}

function isBoundary(line: string) {
  return line === end || line.startsWith(addHeader) ||
    line.startsWith(deleteHeader) || line.startsWith(updateHeader);
}

function stripHeredoc(input: string) {
  return input.match(
    /^(?:cat\s+)?<<(['"]?)(\w+)\1\s*\n([\s\S]*?)\n\2\s*$/,
  )?.[3] ?? input;
}

/**
 * Parse patch text into ordered file operations. Rejects text outside the
 * size bound, malformed UTF-16, an empty patch, or more than
 * {@link MAX_CHECKOUT_PATCH_HUNKS} operations.
 */
export function parseCheckoutPatch(
  patchText: unknown,
): Result<readonly CheckoutPatchHunk[], string> {
  if (typeof patchText !== "string" || !patchText) {
    return { ok: false, error: "patchText is required" };
  }
  if (
    patchText.length > MAX_CHECKOUT_PATCH_TEXT || !patchText.isWellFormed() ||
    new TextEncoder().encode(patchText).length > MAX_CHECKOUT_PATCH_TEXT
  ) {
    return {
      ok: false,
      error: "patch rejected: the patch text is too large or is not UTF-8",
    };
  }
  const lines = stripHeredoc(patchText.trim()).split("\n").map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line
  );
  if (lines[0]?.trim() !== begin) return { ok: false, error: boundary("first") };
  const last = lines.length - 1;
  if (last <= 0 || lines[last].trim() !== end) {
    return { ok: false, error: boundary("last") };
  }
  const hunks: CheckoutPatchHunk[] = [];
  let index = 1;
  while (index < last) {
    const header = lines[index].trim();
    if (
      index === 1 && header.startsWith(environmentHeader) &&
      header.slice(environmentHeader.length).trim()
    ) {
      index++;
      continue;
    }
    if (header.startsWith(addHeader)) {
      const path = header.slice(addHeader.length).trim();
      const content: string[] = [];
      let next = index + 1;
      while (next < last && !isBoundary(lines[next].trim())) {
        if (!lines[next].startsWith("+")) {
          const line = lines[next].trim();
          return {
            ok: false,
            error: invalidHunk(
              next + 1,
              line,
              `Invalid Add File line for '${path}': expected a line starting with '+', got '${line}'`,
            ),
          };
        }
        // Every + line is a whole file line; a final empty + line is a blank last line.
        content.push(lines[next].slice(1) + "\n");
        next++;
      }
      hunks.push({ type: "add", path, contents: content.join("") });
      index = next;
    } else if (header.startsWith(deleteHeader)) {
      const path = header.slice(deleteHeader.length).trim();
      const next = lines[index + 1]?.trim();
      if (index + 1 < last && next !== undefined && !isBoundary(next)) {
        return {
          ok: false,
          error: next.startsWith("*** ")
            ? invalidHunk(index + 2, next)
            : invalidHunk(
              index + 2,
              next,
              `Unexpected line after Delete File '${path}': '${next}'. Delete hunks do not contain body lines`,
            ),
        };
      }
      hunks.push({ type: "delete", path });
      index++;
    } else if (header.startsWith(updateHeader)) {
      const path = header.slice(updateHeader.length).trim();
      let next = index + 1;
      let movePath: string | undefined;
      while (lines[next]?.trimEnd() === endOfFile) next++;
      const move = lines[next]?.trimEnd();
      if (move === "*** Move to:" || move?.startsWith(moveHeader)) {
        movePath = move.slice(moveHeader.length).trim();
        if (!movePath) {
          return {
            ok: false,
            error: invalidHunk(
              next + 1,
              lines[next].trim(),
              `Move destination for '${path}' must not be empty`,
            ),
          };
        }
        next++;
      }
      const parsed = parseUpdate(lines, next, last, path, index);
      if (!parsed.ok) return parsed;
      hunks.push({
        type: "update",
        path,
        ...(movePath !== undefined ? { movePath } : {}),
        chunks: parsed.value.chunks,
      });
      index = parsed.value.next;
    } else {
      return { ok: false, error: invalidHunk(index + 1, header) };
    }
    if (hunks.length > MAX_CHECKOUT_PATCH_HUNKS) {
      return {
        ok: false,
        error:
          `patch rejected: a patch may contain at most ${MAX_CHECKOUT_PATCH_HUNKS} file operations`,
      };
    }
  }
  if (!hunks.length) return { ok: false, error: "patch rejected: empty patch" };
  return { ok: true, value: hunks };
}

function parseUpdate(
  lines: readonly string[],
  start: number,
  last: number,
  path: string,
  hunk: number,
): Result<{ chunks: CheckoutPatchChunk[]; next: number }, string> {
  const chunks: {
    oldLines: string[];
    newLines: string[];
    changeContext?: string;
    endOfFile?: boolean;
  }[] = [];
  const unexpected = (line: string) =>
    `Unexpected line found in update hunk: '${line}'. Every line should start with ' ' (context line), '+' (added line), or '-' (removed line)`;
  let index = start;
  let afterEndOfFile = false;
  while (index < last) {
    const line = lines[index];
    const updateLine = line.trimEnd();
    if (afterEndOfFile) {
      if (updateLine === "") {
        index++;
        continue;
      }
      if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
        afterEndOfFile = false;
      } else if (isBoundary(updateLine)) break;
      else {
        return {
          ok: false,
          error: invalidHunk(
            index + 1,
            line,
            `Expected update hunk to start with a @@ context marker, got: '${line}'`,
          ),
        };
      }
    }
    if (updateLine === endOfFile) {
      const chunk = chunks.at(-1);
      if (chunk && !chunk.oldLines.length && !chunk.newLines.length) {
        return {
          ok: false,
          error: invalidHunk(
            index + 1,
            updateLine,
            "Update hunk does not contain any lines",
          ),
        };
      }
      if (chunk) {
        chunk.endOfFile = true;
        afterEndOfFile = true;
      }
      index++;
      continue;
    }
    if (isBoundary(updateLine)) break;
    if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
      const previous = chunks.at(-1);
      if (previous && !previous.oldLines.length && !previous.newLines.length) {
        return {
          ok: false,
          error: invalidHunk(index + 1, line, unexpected(line)),
        };
      }
      chunks.push({
        oldLines: [],
        newLines: [],
        ...(updateLine === "@@"
          ? {}
          : { changeContext: updateLine.slice("@@ ".length) }),
      });
      index++;
      continue;
    }
    if (!chunks.length) chunks.push({ oldLines: [], newLines: [] });
    const chunk = chunks[chunks.length - 1];
    if (line === "") {
      chunk.oldLines.push("");
      chunk.newLines.push("");
    } else if (line.startsWith(" ")) {
      chunk.oldLines.push(line.slice(1));
      chunk.newLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      chunk.oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      chunk.newLines.push(line.slice(1));
    } else {
      const populated = chunk.oldLines.length > 0 || chunk.newLines.length > 0;
      return {
        ok: false,
        error: invalidHunk(
          index + 1,
          line,
          populated
            ? `Expected update hunk to start with a @@ context marker, got: '${line}'`
            : unexpected(line),
        ),
      };
    }
    index++;
  }
  if (!chunks.length) {
    return {
      ok: false,
      error: invalidHunk(
        hunk + 1,
        lines[hunk].trim(),
        `Update file hunk for path '${path}' is empty`,
      ),
    };
  }
  const final = chunks[chunks.length - 1];
  if (!final.oldLines.length && !final.newLines.length) {
    const line = lines[index].trim();
    return {
      ok: false,
      error: invalidHunk(
        index + 1,
        line,
        line === end
          ? "Update hunk does not contain any lines"
          : unexpected(line),
      ),
    };
  }
  return { ok: true, value: { chunks, next: index } };
}

const bom = "﻿";

/**
 * Apply update chunks to the decoded original text. A leading byte order mark
 * is excluded from matching and preserved. The result always ends with
 * exactly one restored terminating newline, as upstream.
 */
export function deriveCheckoutPatch(
  path: string,
  chunks: readonly CheckoutPatchChunk[],
  original: string,
): Result<string, string> {
  const hadBom = original.startsWith(bom);
  const lines = (hadBom ? original.slice(1) : original).split("\n");
  if (lines.at(-1) === "") lines.pop();
  const replacements = computeReplacements(lines, path, chunks);
  if (!replacements.ok) return replacements;
  for (const [start, remove, insert] of replacements.value.reverse()) {
    lines.splice(start, remove, ...insert);
  }
  lines.push("");
  let text = lines.join("\n");
  const nextBom = text.startsWith(bom);
  if (nextBom) text = text.slice(1);
  return { ok: true, value: (hadBom || nextBom ? bom : "") + text };
}

function computeReplacements(
  lines: readonly string[],
  path: string,
  chunks: readonly CheckoutPatchChunk[],
): Result<[number, number, readonly string[]][], string> {
  const replacements: [number, number, readonly string[]][] = [];
  let lineIndex = 0;
  for (const chunk of chunks) {
    if (chunk.changeContext) {
      const context = seek(lines, [chunk.changeContext], lineIndex);
      if (context === -1) {
        return {
          ok: false,
          error: `Failed to find context '${chunk.changeContext}' in ${path}`,
        };
      }
      lineIndex = context + 1;
    }
    if (!chunk.oldLines.length) {
      replacements.push([lines.length, 0, chunk.newLines]);
      continue;
    }
    let oldLines = chunk.oldLines;
    let newLines = chunk.newLines;
    let found = seek(lines, oldLines, lineIndex, chunk.endOfFile);
    if (found === -1 && oldLines.at(-1) === "") {
      oldLines = oldLines.slice(0, -1);
      if (newLines.at(-1) === "") newLines = newLines.slice(0, -1);
      found = seek(lines, oldLines, lineIndex, chunk.endOfFile);
    }
    if (found === -1 && chunk.oldLines.every((line) => line === "")) {
      const expected = chunk.oldLines.length === 1
        ? "an expected blank line"
        : `${chunk.oldLines.length} consecutive blank lines`;
      return { ok: false, error: `Failed to find ${expected} in ${path}` };
    }
    if (found === -1) {
      return {
        ok: false,
        error: `Failed to find expected lines in ${path}:\n${
          chunk.oldLines.join("\n")
        }`,
      };
    }
    replacements.push([found, oldLines.length, newLines]);
    lineIndex = found + oldLines.length;
  }
  return {
    ok: true,
    value: replacements.sort((left, right) => left[0] - right[0]),
  };
}

type Compare = (left: string, right: string) => boolean;

const normalize = (value: string) =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[  -   　]/g, " ");
const comparisons: readonly Compare[] = [
  (left, right) => left === right,
  (left, right) => left.trimEnd() === right.trimEnd(),
  (left, right) => left.trim() === right.trim(),
  (left, right) => normalize(left.trim()) === normalize(right.trim()),
];

function matches(
  lines: readonly string[],
  pattern: readonly string[],
  offset: number,
  compare: Compare,
) {
  return pattern.every((line, index) => compare(lines[offset + index], line));
}

function seek(
  lines: readonly string[],
  pattern: readonly string[],
  start: number,
  eof = false,
) {
  if (!pattern.length) return -1;
  if (eof) {
    const offset = lines.length - pattern.length;
    if (offset < start) return -1;
    for (const compare of comparisons) {
      if (matches(lines, pattern, offset, compare)) return offset;
    }
    return -1;
  }
  for (const compare of comparisons) {
    for (let offset = start; offset <= lines.length - pattern.length; offset++) {
      if (matches(lines, pattern, offset, compare)) return offset;
    }
  }
  return -1;
}

/** Every path a patch touches, in order, including move destinations. */
export function checkoutPatchPaths(
  hunks: readonly CheckoutPatchHunk[],
): readonly string[] {
  return hunks.flatMap((hunk) =>
    hunk.type === "update" && hunk.movePath !== undefined
      ? [hunk.path, hunk.movePath]
      : [hunk.path]
  );
}
