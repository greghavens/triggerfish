/**
 * Validates coding project names and paths.
 *
 * @module
 */

import { isAbsolute } from "@std/path";
import { validModelId } from "./model_connection_config.ts";

type CodingCheck = "format" | "lint" | "types";

export interface CodingProjectConfig {
  readonly repository: string;
  readonly classification: "PUBLIC" | "INTERNAL";
  readonly instructions?: readonly string[];
  readonly model?: string;
  readonly mode?: "build" | "plan";
  readonly format_on_edit?: boolean;
  readonly checks?: Readonly<Partial<Record<CodingCheck, readonly string[]>>>;
  readonly commands?: Readonly<Record<string, string>>;
}

export const codingNamePattern = /^[a-z0-9][a-z0-9_-]{0,47}$/;

export function isCodingProject(value: unknown): value is CodingProjectConfig {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const entry = value as Partial<CodingProjectConfig>;
  return typeof entry.repository === "string" && isAbsolute(entry.repository) &&
    !/[\p{Cc}\p{Cf}]/u.test(entry.repository) &&
    (entry.classification === "PUBLIC" ||
      entry.classification === "INTERNAL") &&
    (entry.model === undefined || validModelId(entry.model)) &&
    (entry.mode === undefined || entry.mode === "plan" ||
      entry.mode === "build") &&
    (entry.format_on_edit === undefined ||
      typeof entry.format_on_edit === "boolean") &&
    (entry.instructions === undefined ||
      (Array.isArray(entry.instructions) && entry.instructions.length <= 12 &&
        entry.instructions.every(isCodingPath))) &&
    (entry.commands === undefined ||
      (!!entry.commands && typeof entry.commands === "object" &&
        !Array.isArray(entry.commands) &&
        Object.keys(entry.commands).length <= 32 &&
        Object.entries(entry.commands).every(([id, path]) =>
          codingNamePattern.test(id) && isCodingPath(path) &&
          /\.(?:md|json)$/.test(path)
        ))) &&
    (entry.checks === undefined ||
      (!!entry.checks && typeof entry.checks === "object" &&
        !Array.isArray(entry.checks) &&
        Object.entries(entry.checks).every(([id, paths]) =>
          ["format", "lint", "types"].includes(id) && Array.isArray(paths) &&
          paths.length >= 1 && paths.length <= 64 && paths.every((path) =>
            isCodingPath(path) && /\.(?:[cm]?[jt]sx?|jsonc?|md)$/.test(path)
          )
        )));
}

export function isCodingPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 1024 &&
    !/[\\:\p{Cc}\p{Cf}]/u.test(value) &&
    value.split("/").every((part) =>
      !!part && part !== "." && part !== ".." && part.toLowerCase() !== ".git"
    );
}
