/** A file or an inclusive, one-based range in the current Code checkout. */
import { isCodingPath } from "../coding_path.ts";

export interface CheckoutFileReference {
  readonly path: string;
  readonly start?: number;
  /** When a start is set and the end is omitted, the range reaches EOF. */
  readonly end?: number;
}

export const checkoutReferenceLimit = 16;

/** One-based checkout references address physical lines, including blank lines. */
export function checkoutFileLines(source: string): string[] {
  const lines = source.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

export class CheckoutReferenceError extends Error {}

export function checkoutFileLabel({ path, start, end }: CheckoutFileReference) {
  return start === undefined
    ? path
    : `${path}#L${start}${
      end === undefined ? "-" : start === end ? "" : `-L${end}`
    }`;
}

export function parseCheckoutFileReferences(
  value: unknown,
): CheckoutFileReference[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > checkoutReferenceLimit) {
    throw new CheckoutReferenceError("Choose up to 16 checkout files.");
  }
  const references = new Map<string, CheckoutFileReference>();
  for (const item of value) {
    if (
      !item || typeof item !== "object" || !isCodingPath(item.path) ||
      Object.keys(item).some((key) =>
        key !== "path" && key !== "start" && key !== "end"
      )
    ) {
      throw new CheckoutReferenceError("Choose a file inside the checkout.");
    }
    const { path, start, end } = item;
    if (
      (start !== undefined || end !== undefined) &&
      (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1 ||
        (end !== undefined && (typeof end !== "number" ||
          !Number.isSafeInteger(end) || end < start || end - start > 199)))
    ) {
      throw new CheckoutReferenceError(
        "Choose an inclusive range of up to 200 lines.",
      );
    }
    const reference = {
      path,
      ...(start !== undefined && { start }),
      ...(end !== undefined && { end }),
    };
    const key = JSON.stringify(reference);
    if (!references.has(key)) references.set(key, reference);
  }
  return [...references.values()];
}
