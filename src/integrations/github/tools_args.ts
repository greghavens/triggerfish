/**
 * Tool argument readers and validators shared by GitHub tool executors.
 *
 * Internal helpers for validating required string and optional branch
 * arguments from raw tool input.
 *
 * @module
 */

import { assertValidBranchName } from "./tools_shared.ts";

/**
 * Validate that a required argument is a non-empty string.
 * Returns the value or an error string naming the tool and argument.
 */
export function assertRequiredStringArg(
  input: Record<string, unknown>,
  key: string,
  toolName: string,
): string | { readonly value: string } {
  const value = input[key];
  if (typeof value !== "string" || value.length === 0) {
    return `Error: ${toolName} requires a '${key}' argument.`;
  }
  return { value };
}

/**
 * Validate the optional `branch` argument when present (any value other
 * than `undefined`). Returns the branch (or undefined) or an error string.
 */
export function assertOptionalBranchArg(
  input: Record<string, unknown>,
  toolName: string,
): string | { readonly branch: string | undefined } {
  if (input.branch === undefined) return { branch: undefined };
  return assertValidBranchName(input.branch, toolName);
}
