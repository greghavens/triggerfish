/** Bounded, redacted unified diffs for coding snapshot previews. @module */

import { redactErrorText } from "../core/logger/redactor.ts";
import type { CodeChangePreview } from "../core/types/code_changes.ts";
import { type FileVersion, sameFileVersion } from "./project_file_versions.ts";

export interface ProjectPreviewChange {
  readonly path: string;
  readonly from: FileVersion | null;
  readonly to: FileVersion | null;
}

type Line = { readonly kind: " " | "-" | "+"; readonly text: string };

const maxBytesPerFile = 64 * 1024;
const maxMiddleLines = 400;
const maxPreviewFiles = 40;
const maxPreviewDiff = 36 * 1024;

function byteLength(content: string): number {
  const padding = content.endsWith("==") ? 2 : content.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor(content.length * 3 / 4) - padding);
}

function asText(file: FileVersion | null): string | null {
  if (!file) return "";
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(Uint8Array.fromBase64(file.content));
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

function lineEdits(before: string[], after: string[]): Line[] {
  const width = after.length + 1;
  const lengths = new Uint16Array((before.length + 1) * width);
  for (let old = before.length - 1; old >= 0; old--) {
    for (let next = after.length - 1; next >= 0; next--) {
      const cell = old * width + next;
      lengths[cell] = before[old] === after[next]
        ? 1 + lengths[cell + width + 1]
        : Math.max(lengths[cell + width], lengths[cell + 1]);
    }
  }
  const lines: Line[] = [];
  let old = 0;
  let next = 0;
  while (old < before.length || next < after.length) {
    const cell = old * width + next;
    if (old < before.length && before[old] === after[next]) {
      lines.push({ kind: " ", text: before[old++] });
      next++;
    } else if (
      old < before.length &&
      (next === after.length || lengths[cell + width] >= lengths[cell + 1])
    ) {
      lines.push({ kind: "-", text: before[old++] });
    } else {
      lines.push({ kind: "+", text: after[next++] });
    }
  }
  return lines;
}

function ranges(lines: readonly Line[]) {
  const hunks: { start: number; end: number }[] = [];
  for (const [index, line] of lines.entries()) {
    if (line.kind === " ") continue;
    const start = Math.max(0, index - 3);
    const end = Math.min(lines.length, index + 4);
    const previous = hunks.at(-1);
    if (previous && previous.end >= start) previous.end = end;
    else hunks.push({ start, end });
  }
  return hunks;
}

function rangeLabel(line: number, count: number) {
  return count === 1
    ? String(line)
    : `${count === 0 ? line - 1 : line},${count}`;
}

function printLine({ kind, text }: Line): string {
  const newline = text.endsWith("\n");
  const content = (newline ? text.slice(0, -1) : text).replace(
    /[\p{Cc}\p{Cf}]/gu,
    (character) => character === "\t" ? character : "�",
  );
  return kind + content + "\n" +
    (newline ? "" : "\\ No newline at end of file\n");
}

function nameForDiff(path: string, prefix: string) {
  const name = prefix + redactErrorText(path);
  return /[\s"]/u.test(name) ? JSON.stringify(name) : name;
}

function unifiedDiff(
  change: ProjectPreviewChange,
  before: string,
  after: string,
  limit: number,
): Pick<CodeChangePreview, "diff" | "truncated"> {
  const old = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const next = after.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  let prefix = 0;
  let tail = 0;
  while (prefix < old.length && old[prefix] === next[prefix]) prefix++;
  while (
    tail < old.length - prefix && tail < next.length - prefix &&
    old[old.length - tail - 1] === next[next.length - tail - 1]
  ) tail++;
  if (prefix === old.length && prefix === next.length) return {};
  const oldEnd = old.length - tail;
  const nextEnd = next.length - tail;
  if (
    oldEnd - prefix > maxMiddleLines || nextEnd - prefix > maxMiddleLines
  ) return { truncated: true };

  const contextStart = Math.max(0, prefix - 3);
  const context = (text: string): Line => ({ kind: " ", text });
  const ops = [
    ...old.slice(contextStart, prefix).map(context),
    ...lineEdits(old.slice(prefix, oldEnd), next.slice(prefix, nextEnd)),
    ...old.slice(oldEnd, oldEnd + 3).map(context),
  ];
  const header = "--- " +
    (change.from ? nameForDiff(change.path, "a/") : "/dev/null") + "\n+++ " +
    (change.to ? nameForDiff(change.path, "b/") : "/dev/null") + "\n";
  const encoder = new TextEncoder();
  let diff = header;
  let bytes = encoder.encode(header).length;
  let offset = 0;
  let oldLine = contextStart + 1;
  let nextLine = oldLine;
  for (const hunk of ranges(ops)) {
    for (; offset < hunk.start; offset++) {
      if (ops[offset].kind !== "+") oldLine++;
      if (ops[offset].kind !== "-") nextLine++;
    }
    const lines = ops.slice(hunk.start, hunk.end);
    const oldCount = lines.filter(({ kind }) => kind !== "+").length;
    const nextCount = lines.filter(({ kind }) => kind !== "-").length;
    const text =
      `@@ -${rangeLabel(oldLine, oldCount)} +${
        rangeLabel(nextLine, nextCount)
      } @@\n` +
      lines.map(printLine).join("");
    bytes += encoder.encode(text).length;
    if (bytes > limit) {
      return { diff: diff === header ? undefined : diff, truncated: true };
    }
    diff += text;
    oldLine += oldCount;
    nextLine += nextCount;
    offset = hunk.end;
  }
  return { diff };
}

function filePreview(
  change: ProjectPreviewChange,
  budget: number,
): CodeChangePreview {
  const { path, from, to } = change;
  const oldMode = from
    ? from.mode ?? (from.executable ? 0o755 : 0o644)
    : undefined;
  const newMode = to ? to.mode ?? (to.executable ? 0o755 : 0o644) : undefined;
  const modes = oldMode === newMode ? {} : { oldMode, newMode };
  if (sameFileVersion(from, to)) return { path, kind: "unchanged" };
  if (from && to && from.content === to.content) {
    return { path, kind: "mode", ...modes };
  }
  const beforeBytes = byteLength(from?.content ?? "");
  const afterBytes = byteLength(to?.content ?? "");
  const details = { path, beforeBytes, afterBytes, ...modes };
  if (!budget || Math.max(beforeBytes, afterBytes) > maxBytesPerFile) {
    return { ...details, kind: "unavailable", truncated: true };
  }
  const before = asText(from);
  const after = asText(to);
  if (before === null || after === null) return { ...details, kind: "binary" };
  const oldText = redactErrorText(before);
  const newText = redactErrorText(after);
  const lineBreaks = (text: string) => text.match(/\n/g)?.length ?? 0;
  if (
    lineBreaks(before) !== lineBreaks(oldText) ||
    lineBreaks(after) !== lineBreaks(newText)
  ) return { ...details, kind: "unavailable", truncated: true };
  return {
    ...details,
    kind: "text",
    ...unifiedDiff(change, oldText, newText, budget),
  };
}

export function projectDiffPreview(changes: readonly ProjectPreviewChange[]) {
  const encoder = new TextEncoder();
  let remaining = maxPreviewDiff;
  return changes.slice(0, maxPreviewFiles).map((change) => {
    const preview = filePreview(change, remaining);
    if (preview.diff) remaining -= encoder.encode(preview.diff).length;
    return preview;
  });
}
