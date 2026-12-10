/**
 * Shared dot-path parser for workflow data paths.
 *
 * Splits paths like `result.items[0].name` into object-key and array-index
 * segments. Internal to the workflow module: used by `./expressions.ts` for
 * resolution and `./context.ts` for immutable writes. Not re-exported from
 * the module barrel.
 * @module
 */

/** Object-key segment of a parsed dot-path. */
interface KeySegment {
  readonly type: "key";
  readonly value: string;
}

/** Array-index segment of a parsed dot-path. */
interface IndexSegment {
  readonly type: "index";
  readonly index: number;
}

/** A single parsed dot-path segment (object key or array index). */
export type PathSegment = KeySegment | IndexSegment;

/** Parse a dot-path string into segments, handling array indices. */
export function parseDotPath(path: string): readonly PathSegment[] {
  const segments: PathSegment[] = [];
  const parts = path.split(".");

  for (const part of parts) {
    if (part === "") continue;
    const bracketMatch = part.match(/^(\w+)\[(\d+)\]$/);
    if (bracketMatch) {
      segments.push({ type: "key", value: bracketMatch[1] });
      segments.push({ type: "index", index: parseInt(bracketMatch[2], 10) });
    } else {
      segments.push({ type: "key", value: part });
    }
  }

  return segments;
}
