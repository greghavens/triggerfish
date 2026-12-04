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
        /(?:^|\s|[=(])(?:`([~/][^`]+)`|"([~/][^"]+)"|'([~/][^']+)'|((?:~\/|\/|\.\.\/)[^\s,;)`"']*))/g,
      )
    ) {
      const raw = match[1] ?? match[2] ?? match[3] ??
        match[4].replace(/\.$/, "");
      if (raw) locations.add(resolve(workspace, expandTilde(raw)));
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
): string | undefined {
  const native = ["glob_files", "search_files", "explore", "list_directory"]
    .includes(call.name);
  let paths: readonly string[];
  if (native) {
    if (typeof call.args.path !== "string") return;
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
      /(?:^|\s)(?:-L|--follow|--dereference-recursive|-R)(?:\s|$)/.test(
        command,
      ) ||
      /\$[({A-Za-z_]/.test(command)
    ) {
      return "Use workspace search or give the literal directory to search without following links.";
    }
    paths = extractCommandPaths(command);
    if (typeof call.args.cwd === "string") paths = [call.args.cwd, ...paths];
  }
  const allowed = native ? [root] : [root, ...(locations ?? [])];
  for (const path of paths) {
    if (!native && path === "/dev/null") continue;
    const target = resolve(root, expandTilde(path));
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
