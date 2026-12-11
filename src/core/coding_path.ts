/** Validates paths relative to a coding checkout. */
export function isCodingPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(value) &&
    value.split("/").every((part) =>
      !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"
    );
}
