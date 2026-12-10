/**
 * Shared argument validation and parsing for Google Workspace tool executors.
 *
 * @module
 */

/**
 * Validate that a tool argument is a non-empty string.
 *
 * @returns null when valid, or an agent-facing error message naming the tool and field
 */
export function requireNonEmptyString(
  value: unknown,
  field: string,
  tool: string,
): string | null {
  if (typeof value !== "string" || value.trim().length === 0) {
    return `Error: ${tool} requires a non-empty '${field}' argument.`;
  }
  return null;
}

/** Parse a comma-separated string into a trimmed, non-empty array. */
export function parseCommaSeparated(value: unknown): string[] | undefined {
  if (typeof value !== "string") return undefined;
  return value.split(",").map((s) => s.trim()).filter(Boolean);
}

/** Return the value when it is a string, otherwise undefined. */
export function readOptionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Return the value when it is a number, otherwise the fallback. */
export function readOptionalNumber(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}
