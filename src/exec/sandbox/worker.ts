/**
 * Sandboxed filesystem worker — runs inside a permission-restricted Deno Worker.
 *
 * Permissions are restricted at the Worker level by the parent:
 *   read: [workspacePath], write: [workspacePath], run: ["grep", "find"]
 *   net: false, env: false, ffi: false
 *
 * Receives SandboxRequest messages via postMessage, dispatches by operation,
 * returns SandboxResponse messages via postMessage.
 *
 * @module
 */

import { readPinnedAttachment } from "./attachment_file.ts";
import { applyFileEdits, parseFileEdits } from "./file_edits.ts";
import {
  contentSearchArgs,
  SEARCH_DIRECTORY_REQUIRES_AUTHORIZATION,
} from "./search_options.ts";
import { searchMultilineFile } from "./multiline_search.ts";
import { searchNativeContent, searchNativeNames } from "./native_search.ts";
import { enumerateLegacyNames } from "./legacy_name_search.ts";
import {
  isSearchFileType,
  searchFileTypeExtensions,
} from "./search_file_types.ts";
import {
  enumerateWorkspaceFiles,
  WorkspaceGlobError,
} from "./workspace_glob.ts";
import { parentDir, resolveSafePath, toRelativePath } from "./worker_paths.ts";

import type { SandboxRequest, SandboxResponse } from "./protocol.ts";

// ─── Workspace root ─────────────────────────────────────────────────────────

let workspaceRoot = "";

// ─── Operation handlers ─────────────────────────────────────────────────────

async function handleRead(
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const path = args.path;
  if (typeof path !== "string" || path.length === 0) {
    return formatError("read_file requires a 'path' argument (string)");
  }
  const resolved = resolveSafePath(path, workspaceRoot);
  if (!resolved.ok) return formatError(resolved.error);
  return await Deno.readTextFile(resolved.path);
}

async function handleWrite(
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const path = args.path;
  const content = args.content;
  if (typeof path !== "string" || path.length === 0) {
    return formatError("write_file requires a 'path' argument (string)");
  }
  if (typeof content !== "string") {
    return formatError("write_file requires a 'content' argument (string)");
  }
  const resolved = resolveSafePath(path, workspaceRoot);
  if (!resolved.ok) return formatError(resolved.error);

  await Deno.mkdir(parentDir(resolved.path), { recursive: true });
  await Deno.writeTextFile(resolved.path, content);
  const info = await Deno.stat(resolved.path);
  return `Wrote ${info.size} bytes to ${
    toRelativePath(resolved.path, workspaceRoot)
  }`;
}

async function handleList(
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const path = args.path;
  if (typeof path !== "string" || path.length === 0) {
    return formatError("list_directory requires a 'path' argument (string)");
  }
  const resolved = resolveSafePath(path, workspaceRoot);
  if (!resolved.ok) return formatError(resolved.error);

  const relDir = toRelativePath(resolved.path, workspaceRoot);
  const prefix = relDir === "." ? "" : relDir.replace(/\/?$/, "/");
  const entries: string[] = [];
  for await (const entry of Deno.readDir(resolved.path)) {
    const suffix = entry.isDirectory ? "/" : "";
    entries.push(`${prefix}${entry.name}${suffix}`);
  }
  return entries.length > 0 ? entries.join("\n") : "(empty directory)";
}

async function handleSearch(
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const path = args.path;
  const pattern = args.pattern;
  if (typeof path !== "string" || path.length === 0) {
    return formatError("search_files requires a 'path' argument (string)");
  }
  if (typeof pattern !== "string" || pattern.length === 0) {
    return formatError("search_files requires a 'pattern' argument (string)");
  }
  const resolved = resolveSafePath(path, workspaceRoot);
  if (!resolved.ok) return formatError(resolved.error);

  const isContentSearch = args.content_search === true;
  const cmd = isContentSearch ? "grep" : "find";
  const searchPath = await Deno.realPath(resolved.path);
  const realWorkspace = await Deno.realPath(workspaceRoot);
  if (!resolveSafePath(searchPath, realWorkspace).ok) {
    return formatError("Search path is outside the workspace.");
  }
  if (!isContentSearch && args.enumerate_names === true) {
    if (
      toRelativePath(searchPath, realWorkspace) !==
        toRelativePath(resolved.path, workspaceRoot)
    ) {
      return formatError(
        "Filename search requires a canonical workspace path.",
      );
    }
    if (Deno.build.os === "windows") {
      return JSON.stringify(
        await searchNativeNames(realWorkspace, searchPath, pattern),
      );
    }
    return await enumerateLegacyNames(realWorkspace, searchPath, pattern);
  }
  const readsDetails = isContentSearch &&
    (args.exact_file === true || args.guard_directory === true ||
      args.multiline === true ||
      args.output_mode === "content" ||
      args.output_mode === "count");
  if (
    readsDetails &&
    toRelativePath(searchPath, realWorkspace) !==
      toRelativePath(resolved.path, workspaceRoot)
  ) {
    return formatError("Content detail requires one exact workspace file.");
  }
  if (readsDetails) {
    const info = await Deno.stat(searchPath);
    if (
      info.isDirectory && args.guard_directory === true &&
      args.exact_file !== true
    ) return SEARCH_DIRECTORY_REQUIRES_AUTHORIZATION;
    if (!info.isFile) {
      return formatError("Content detail requires one exact workspace file.");
    }
  }
  if (isContentSearch && args.multiline === true) {
    return await searchMultilineFile(
      args,
      pattern,
      searchPath,
      toRelativePath(searchPath, realWorkspace),
    );
  }
  const cmdArgs = isContentSearch
    ? contentSearchArgs(args, pattern, searchPath)
    : {
      ok: true as const,
      value: [searchPath, "-name", pattern, "-type", "f"],
    };
  if (!cmdArgs.ok) return formatError(cmdArgs.error);
  if (Deno.build.os === "windows") {
    if (isContentSearch) {
      return await searchNativeContent(
        realWorkspace,
        searchPath,
        args,
        pattern,
      );
    }
    return (await searchNativeNames(realWorkspace, searchPath, pattern)).join(
      "\n",
    ) || "No files found matching pattern.";
  }
  const proc = new Deno.Command(cmd, {
    args: cmdArgs.value,
    env: { LD_LIBRARY_PATH: "", DYLD_LIBRARY_PATH: "" },
    stdout: "piped",
    stderr: "piped",
  });
  const output = await proc.output();
  if (args.exact_file === true && output.code === 1) return "No matches found.";
  const stdout = new TextDecoder().decode(output.stdout).trim();
  if (stdout.length === 0) {
    return isContentSearch
      ? "No matches found."
      : "No files found matching pattern.";
  }
  return stdout.split("\n").map((line) => toRelativePath(line, realWorkspace))
    .join("\n");
}

async function handleEdit(
  args: Readonly<Record<string, unknown>>,
): Promise<string> {
  const path = args.path;
  if (typeof path !== "string" || path.length === 0) {
    return formatError("edit_file requires a 'path' argument (string)");
  }
  const edits = parseFileEdits(args);
  if (!edits.ok) return formatError(edits.error);
  const resolved = resolveSafePath(path, workspaceRoot);
  if (!resolved.ok) return formatError(resolved.error);

  const content = await Deno.readTextFile(resolved.path);
  const updated = applyFileEdits(content, edits.value);
  if (!updated.ok) return formatError(updated.error);
  await Deno.writeTextFile(resolved.path, updated.value);
  return `Edited ${
    toRelativePath(resolved.path, workspaceRoot)
  } (${updated.value.length} bytes written)`;
}

// ─── Dispatch ───────────────────────────────────────────────────────────────

function formatError(msg: string): string {
  return `Error: ${msg}`;
}

async function dispatch(
  req: SandboxRequest,
): Promise<SandboxResponse> {
  try {
    let result: string;
    switch (req.op) {
      case "read_attachment":
        result = readPinnedAttachment(workspaceRoot, req.args);
        break;
      case "read":
        result = await handleRead(req.args);
        break;
      case "write":
        result = await handleWrite(req.args);
        break;
      case "list":
        result = await handleList(req.args);
        break;
      case "search":
        result = await handleSearch(req.args);
        break;
      case "glob": {
        const { path, pattern, file_type } = req.args;
        try {
          result = typeof path === "string" && typeof pattern === "string" &&
              (file_type === undefined || isSearchFileType(file_type))
            ? JSON.stringify(
              await enumerateWorkspaceFiles(
                workspaceRoot,
                path,
                pattern,
                file_type === undefined
                  ? undefined
                  : searchFileTypeExtensions(file_type),
              ),
            )
            : formatError("Workspace enumeration requires a path and pattern");
        } catch (error) {
          result = formatError(
            error instanceof WorkspaceGlobError
              ? error.message
              : "Glob requires a readable canonical workspace directory.",
          );
        }
        break;
      }
      case "edit":
        result = await handleEdit(req.args);
        break;
      default:
        return { id: req.id, ok: false, error: `Unknown operation: ${req.op}` };
    }
    const isError = result.startsWith("Error: ");
    return isError
      ? { id: req.id, ok: false, error: result }
      : { id: req.id, ok: true, result };
  } catch (err) {
    if (err instanceof Deno.errors.PermissionDenied) {
      return {
        id: req.id,
        ok: false,
        error: `Permission denied: ${err.message}`,
      };
    }
    return {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

// ─── Worker scope (typed for compile-time checking) ─────────────────────────

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent) => void) | null;
  postMessage(data: unknown): void;
};

// ─── Message handler ────────────────────────────────────────────────────────

workerScope.onmessage = async (event: MessageEvent) => {
  const data = event.data;

  if (data?.type === "init") {
    if (!workspaceRoot) {
      if (
        typeof data.workspacePath !== "string" ||
        data.workspacePath.length === 0
      ) {
        workerScope.postMessage({
          id: "unknown",
          ok: false,
          error:
            "Sandbox init failed: workspacePath must be a non-empty string",
        });
        return;
      }
      workspaceRoot = data.workspacePath;
    }
    workerScope.postMessage({ type: "ready" });
    return;
  }

  if (!workspaceRoot) {
    workerScope.postMessage({
      id: data?.id ?? "unknown",
      ok: false,
      error: "Sandbox worker not initialized (missing init message)",
    });
    return;
  }

  const req = data as SandboxRequest;
  const resp = await dispatch(req);
  workerScope.postMessage(resp);
};
