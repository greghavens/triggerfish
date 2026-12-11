/** An owner draft comment anchored to one side of a scoped textual diff. */
import { isCodingPath } from "../coding_path.ts";
import { CheckoutReferenceError } from "./checkout_file_references.ts";
import type { CodeChangePreview } from "../types/code_changes.ts";

export type CodeReviewSide = "before" | "after";

export interface CodeReviewComment {
  readonly path: string;
  readonly digest: string;
  readonly side: CodeReviewSide;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly clipboard?: true;
}

export interface CodeReviewPreview extends CodeChangePreview {
  readonly digest: string;
}

export const maxReviewCommentLength = 2000;

export function parseCodeReviewComments(value: unknown): CodeReviewComment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 16) {
    throw new CheckoutReferenceError("Attach up to 16 review comments.");
  }
  let size = 0;
  const encoder = new TextEncoder();
  return value.map((item) => {
    const { path, digest, side, start, end, text, clipboard } = item ?? {};
    if (
      !isCodingPath(path) || typeof digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(digest) ||
      (side !== "before" && side !== "after") ||
      !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 ||
      end < start ||
      end - start > 199 || typeof text !== "string" || !text.trim() ||
      !text.isWellFormed() || text.length > maxReviewCommentLength ||
      /[\p{Cc}]/u.test(text.replaceAll(/[\t\r\n]/g, "")) ||
      (clipboard !== undefined && clipboard !== true)
    ) {
      throw new CheckoutReferenceError(
        "Choose valid diff lines and enter a review comment.",
      );
    }
    if ((size += encoder.encode(text).byteLength) > 8_000) {
      throw new CheckoutReferenceError(
        "Review comments exceed the prompt limit.",
      );
    }
    return {
      path,
      digest,
      side,
      start,
      end,
      text: text.trim(),
      ...(clipboard && { clipboard: true as const }),
    };
  });
}

export function reviewCommentLabel(
  { path, side, start, end }: Pick<
    CodeReviewComment,
    "path" | "side" | "start" | "end"
  >,
) {
  return `${path} · ${side} ${start}${start === end ? "" : `–${end}`}`;
}

interface DiffLine {
  readonly text: string;
  readonly hunk: number;
  readonly before?: number;
  readonly after?: number;
}

/** Map printed headings and line coordinates without interpreting file contents as headings. */
export function reviewDiffLines(diff: string): DiffLine[] {
  let hunk = 0;
  let before = 0;
  let after = 0;
  return diff.replace(/\n$/, "").split("\n").map((text, index) => {
    const heading = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(text);
    if (heading) {
      hunk++;
      before = Number(heading[1]);
      after = Number(heading[2]);
      return { text, hunk };
    }
    if (index < 2 || !hunk) return { text, hunk };
    return {
      text,
      hunk,
      ...(text[0] === "-" || text[0] === " " ? { before: before++ } : {}),
      ...(text[0] === "+" || text[0] === " " ? { after: after++ } : {}),
    };
  });
}

export function reviewSelection(
  lines: readonly DiffLine[],
  side: CodeReviewSide,
  start: number,
  end: number,
) {
  const selected = lines.filter((line) =>
    line[side] !== undefined && line[side] >= start && line[side] <= end
  );
  if (
    selected.length !== end - start + 1 ||
    selected.some((line) => line.hunk !== selected[0]?.hunk)
  ) return;
  return selected;
}
