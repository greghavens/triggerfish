/**
 * Overlay the active chat's RAM files onto its existing read-only workspace.
 * @module
 */

import { posix } from "node:path";
import type { MemoryJail } from "../memory_jail.ts";
import type { FilesystemSandbox } from "./client.ts";
import { applyFileEdits, parseFileEdits } from "./file_edits.ts";
import { searchMultilineBytes } from "./multiline_search.ts";
import { nativeContentMatcher } from "./native_search.ts";
import type { SandboxRequest, SandboxResponse } from "./protocol.ts";
import {
  contentSearchArgs,
  SEARCH_DIRECTORY_REQUIRES_AUTHORIZATION,
} from "./search_options.ts";
import {
  isSearchFileType,
  searchFileTypeExtensions,
} from "./search_file_types.ts";
import { resolveSafePath, toRelativePath } from "./worker_paths.ts";
import {
  filenameMatcher,
  type WorkspaceFileMatch,
  workspaceGlobMatcher,
} from "./workspace_glob.ts";

const jailNote =
  " Content is held in memory only; a user Save As is the only route to disk.";

export function createJailFilesystemSandbox(
  jail: MemoryJail,
  disk: FilesystemSandbox | undefined,
  rootPath: () => string,
): FilesystemSandbox {
  async function request(req: SandboxRequest): Promise<SandboxResponse> {
    const { id, op, args } = req;
    const ok = (result: string) => ({ id, ok: true, result });
    const error = (message: string) => ({
      id,
      ok: false,
      error: message.startsWith("Error: ") ? message : "Error: " + message,
    });
    if (op === "read_attachment") {
      return disk
        ? await disk.request(req)
        : error("Workspace file unavailable.");
    }
    if (typeof args.path !== "string") return error("Supply a workspace path.");
    const root = rootPath();
    const safe = resolveSafePath(args.path, root);
    if (!safe.ok) return error(safe.error);
    const key = toRelativePath(safe.path, root);
    if (op === "read") {
      const held = jail.read(key);
      return held.ok
        ? ok(held.value)
        : disk
        ? await disk.request(req)
        : error(held.error);
    }
    if (op === "write" || op === "edit") {
      let content: string;
      if (op === "edit") {
        const held = jail.read(key);
        if (!held.ok) {
          return error("Only files created in the jail can be edited.");
        }
        const edits = parseFileEdits(args);
        if (!edits.ok) return error(edits.error);
        const updated = applyFileEdits(held.value, edits.value);
        if (!updated.ok) return error(updated.error);
        content = updated.value;
      } else {
        if (typeof args.content !== "string") {
          return error("Supply file content.");
        }
        content = args.content;
      }
      const stored = jail.write(key, content);
      if (!stored.ok) return error(stored.error);
      const bytes = new TextEncoder().encode(content).length;
      return ok(
        (op === "edit"
          ? `Edited ${key} (${bytes} bytes written).`
          : `Wrote ${bytes} bytes to ${key}.`) + jailNote + (op === "edit" ? ` Jail revision: ${stored.value}.` : ""),
      );
    }
    const directory = key === "." || jail.directories().includes(key);
    const prefix = key === "." ? "" : key + "/";
    if (op === "search" && args.content_search === true) {
      const held = key === "." ? { ok: false } as const : jail.exportEntry(key);
      if (!held.ok) {
        if (!directory) {
          return disk
            ? await disk.request(req)
            : error("Workspace file unavailable.");
        }
        return error(
          args.guard_directory === true && args.exact_file !== true
            ? SEARCH_DIRECTORY_REQUIRES_AUTHORIZATION
            : "Content detail requires one exact workspace file.",
        );
      }
      const pattern = String(args.pattern);
      const valid = contentSearchArgs(args, pattern, key);
      if (!valid.ok) return error(valid.error);
      if (args.multiline === true) {
        const result = searchMultilineBytes(
          args,
          pattern,
          key,
          held.value.bytes,
        );
        return result.startsWith("Error: ") ? error(result) : ok(result);
      }
      if (
        typeof args.file_glob === "string" &&
        !filenameMatcher(args.file_glob)(posix.basename(key))
      ) {
        return ok("No matches found.");
      }
      return ok(
        nativeContentMatcher(args, pattern)(
          key,
          new TextDecoder().decode(held.value.bytes),
        ).join("\n") || "No matches found.",
      );
    }
    const files = jail.list().filter((f) => f.path.startsWith(prefix));
    const diskResult: SandboxResponse = disk
      ? await disk.request(req)
      : error("Workspace path unavailable.");
    if (!diskResult.ok && !directory && !jail.has(key)) return diskResult;
    if (op === "list") {
      if (jail.has(key)) return error("The workspace path is a file.");
      const records = new Set(
        diskResult.ok && diskResult.result !== "(empty directory)"
          ? diskResult.result?.split("\n")
          : [],
      );
      for (
        const path of [
          ...files.map((f) => f.path),
          ...jail.directories().filter((d) => d.startsWith(prefix)).map((d) =>
            d + "/"
          ),
        ]
      ) {
        const relative = path.slice(prefix.length);
        const slash = relative.indexOf("/");
        if (!relative || relative === "/") continue;
        const name = prefix +
          (slash < 0 ? relative : relative.slice(0, slash + 1));
        records.delete(name.endsWith("/") ? name.slice(0, -1) : name + "/");
        records.add(name);
      }
      return ok([...records].sort().join("\n") || "(empty directory)");
    }
    if (op === "search" && args.enumerate_names === true) {
      const matches = filenameMatcher(String(args.pattern));
      const paths = new Set<string>(
        diskResult.ok ? JSON.parse(diskResult.result ?? "[]") : [],
      );
      for (const { path } of jail.list()) {
        if (
          (path === key || path.startsWith(prefix)) &&
          matches(posix.basename(path))
        ) paths.add(path);
      }
      if (paths.size > 2000) {
        return error("Filename search matched too many paths.");
      }
      return ok(JSON.stringify([...paths].sort()));
    }
    if (op === "glob") {
      if (jail.has(key)) return error("Glob requires a workspace directory.");
      const matches = workspaceGlobMatcher(String(args.pattern));
      const extensions = isSearchFileType(args.file_type)
        ? searchFileTypeExtensions(args.file_type)
        : undefined;
      const diskMatches: WorkspaceFileMatch[] = diskResult.ok
        ? JSON.parse(diskResult.result ?? "[]")
        : [];
      const all = new Map(diskMatches.map((m) => [m.path, m]));
      for (const file of files) {
        if (
          matches(file.path.slice(prefix.length)) &&
          (!extensions ||
            extensions.some((e) => file.path.toLowerCase().endsWith("." + e)))
        ) {
          all.set(file.path, { path: file.path, modifiedAt: file.modified });
        }
      }
      if (all.size > 2000) return error("Glob matched too many files.");
      return ok(
        JSON.stringify(
          [...all.values()].sort((a, b) =>
            (b.modifiedAt ?? -Infinity) - (a.modifiedAt ?? -Infinity) ||
            a.path.localeCompare(b.path)
          ),
        ),
      );
    }
    return diskResult;
  }
  return {
    async request(req) {
      try {
        return await request(req);
      } catch (err) {
        return {
          id: req.id,
          ok: false,
          error: `Error: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    },
    shutdown: () => disk?.shutdown(),
  };
}
