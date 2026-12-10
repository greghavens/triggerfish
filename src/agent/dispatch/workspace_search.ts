/** @module agent/dispatch/workspace_search */

import { win32 } from "node:path";
import { resolve } from "@std/path";
import {
  extractCommandPaths,
  splitOnShellOperators,
} from "../../core/security/command_path_extraction.ts";
import { expandTilde } from "../../core/security/path_classification_rules.ts";
import {
  canonicalPlannedPath,
  isWithinJail,
} from "../../core/security/path_jail.ts";
import type { ParsedToolCall } from "../orchestrator/orchestrator_types.ts";

/** Only the user's message can supply an external search location. */
export function requestedSearchLocations(
  text: string,
  workspace: string,
): string[] {
  const locations = new Set<string>();
  for (const sentence of text.split(/[\n;!?]|\.\s+/)) {
    if (
      !/\b(search|find|look (?:in|under|through|for)|scan|list|explore)\b/i
        .test(sentence) ||
      /\b(not|don't|didn't|never|avoid|except|exclude|excluding|without)\b/i
        .test(
          sentence,
        )
    ) continue;
    for (
      const match of sentence.matchAll(
        /(?:^|\s|[=(])(?:`((?:[~/]|\.\.[/\\]|[A-Za-z]:[/\\])[^`]+)`|"((?:[~/]|\.\.[/\\]|[A-Za-z]:[/\\])[^"]+)"|'((?:[~/]|\.\.[/\\]|[A-Za-z]:[/\\])[^']+)'|((?:~\/|\/|\.\.[/\\]|[A-Za-z]:[/\\])[^\s,;)`"']*))/g,
      )
    ) {
      const raw = match[1] ?? match[2] ?? match[3] ??
        match[4].replace(/\.$/, "");
      if (raw) {
        locations.add(
          /^[A-Za-z]:[/\\]/.test(raw)
            ? win32.normalize(raw)
            : resolve(workspace, expandTilde(raw)),
        );
      }
    }
  }
  return [...locations];
}

const discoveryCommand =
  /(?:^|\s|\/)(?:find|fd|rg|grep|egrep|fgrep|ls|tree|locate|plocate)(?:\s|$)/;

/** Apply the search boundary before resource classification can raise a chat's taint. */
export function workspaceSearchError(
  call: ParsedToolCall,
  root: string,
  locations?: readonly string[],
  workingDirectory = ".",
): string | undefined {
  const native = ["glob_files", "search_files", "explore", "list_directory"]
    .includes(call.name);
  let base = root;
  let paths: readonly string[];
  if (native) {
    if (typeof call.args.path !== "string") return;
    if (/^\.\.?(?:\/|$)/.test(call.args.path) && call.args.path !== ".") {
      base = resolve(root, workingDirectory);
    }
    paths = [call.args.path];
  } else {
    if (call.name !== "run_command" || !locations) return;
    const command = call.args.command ?? call.args.cmd;
    if (
      typeof command !== "string" ||
      !splitOnShellOperators(command).some((segment) =>
        discoveryCommand.test(segment)
      )
    ) return;
    if (/\b(?:p?locate)\b/.test(command)) {
      return "Use workspace file search or search a directory the user named.";
    }
    if (
      splitOnShellOperators(command).some((segment) => {
        const list = /^\s*(?:[\w./-]*\/)?ls\s/.test(segment);
        return /(?:^|\s)(?:--follow|--dereference(?:-[a-z-]+)?|-[a-zA-Z]*L[a-zA-Z]*)(?:\s|$)/
          .test(segment) ||
          (list && /(?:^|\s)-[a-zA-Z]*H[a-zA-Z]*(?:\s|$)/.test(segment)) ||
          (!list && /(?:^|\s)-[a-zA-Z]*R[a-zA-Z]*(?:\s|$)/.test(segment));
      }) ||
      /\$[({A-Za-z_]/.test(command)
    ) {
      return "Use workspace search or give the literal directory to search without following links.";
    }
    base = resolve(
      root,
      typeof call.args.cwd === "string" && call.args.cwd
        ? expandTilde(call.args.cwd)
        : workingDirectory,
    );
    paths = [base, ...extractCommandPaths(command)];
  }
  const allowed = native ? [root] : [root, ...(locations ?? [])];
  for (const path of paths) {
    if (!native && path === "/dev/null") continue;
    const target = resolve(base, expandTilde(path));
    if (!allowed.some((dir) => isWithinJail(target, dir))) {
      return "Error: Search target is outside the active workspace or requested search location.";
    }
    const realTarget = canonicalPlannedPath(target);
    if (
      !realTarget || !allowed.some((dir) => {
        const canonical = canonicalPlannedPath(dir);
        return canonical && isWithinJail(target, dir) &&
          isWithinJail(realTarget, canonical);
      })
    ) {
      return "Error: Search requires a canonical path within the requested directory.";
    }
  }
}
