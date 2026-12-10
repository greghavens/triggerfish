/**
 * Runtime guards for untrusted integer inputs.
 *
 * Shared by gateway request parsers and core validators that must accept only
 * exact, safely representable integers within inclusive bounds.
 *
 * @module
 */

/**
 * Check that a value is a primitive safe integer within `[min, max]`.
 *
 * Rejects non-numbers (including numeric strings, bigint and `Number`
 * objects), `NaN`, infinities and fractional numbers. Both bounds are
 * inclusive.
 */
export function isSafeIntegerInRange(
  value: unknown,
  min: number,
  max: number,
): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= min && value <= max;
}

/**
 * Check that a value is a stored record version: a non-negative safe integer
 * strictly below `Number.MAX_SAFE_INTEGER`, so it can still be incremented.
 */
export function isRecordVersion(value: unknown): value is number {
  return isSafeIntegerInRange(value, 0, Number.MAX_SAFE_INTEGER - 1);
}
