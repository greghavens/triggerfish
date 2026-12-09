/**
 * Execution tools for the agent workspace.
 *
 * Provides file I/O and workspace listing within the agent's
 * isolated workspace directory. All file operations are sandboxed
 * to the workspace — path traversal is blocked.
 *
 * Command execution lives in `command.ts`.
 *
 * @module
 */

import type { Result } from "../core/types/classification.ts";
import type { Workspace } from "./workspace.ts";
import { join, relative, resolve } from "@std/path";
import { isRealPathWithinJail } from "../core/security/path_jail.ts";
import { createLogger } from "../core/logger/logger.ts";
import { invokeShellCommand } from "./command.ts";

const log = createLogger("exec");

/** Result of writing a file. */
export interface WriteResult {
  /** Absolute path of the written file. */
  readonly path: string;
  /** Number of bytes written. */
  readonly bytesWritten: number;
}

/** Result of running a command. */
export interface RunResult {
  readonly workspaceError?: string;
  /** Standard output. */
  readonly stdout: string;
  /** Standard error. */
  readonly stderr: string;
  /** Process exit code. */
  readonly exitCode: number;
  /** Execution duration in milliseconds. */
  readonly duration: number;
}

/** A file entry returned by ls. */
export interface FileEntry {
  /** File name relative to the listed directory. */
  readonly name: string;
  /** File size in bytes. */
  readonly size: number;
  /** Whether this entry is a directory. */
  readonly isDirectory: boolean;
}

/** Options for creating execution tools. */
export interface ExecToolsOptions {
  /** Override CWD for command execution (e.g., session-taint workspace dir). */
  readonly cwdOverride?: string | (() => string);
  /** Keep the command cwd and recognized operands inside the active workspace. */
  readonly restrictCommandPaths?: boolean;
  /**
   * Memory-only jail: commands run inside a mount namespace whose
   * filesystem writes are volatile (tmpfs workspace + read-only root),
   * so nothing a command creates can reach disk.
   */
  readonly jailed?: boolean;
  readonly jail?: import("./memory_jail.ts").MemoryJail | (() => import("./memory_jail.ts").MemoryJail);
}

/** Execution tools bound to a workspace. */
export interface ExecTools {
  /** Write a file to the workspace. Path is relative to workspace root. */
  write(path: string, content: string): Promise<Result<WriteResult, string>>;
  /** Read a file from the workspace. Path is relative to workspace root. */
  read(path: string): Promise<Result<string, string>>;
  /** Run a shell command in the workspace directory. */
  runCommand(command: string, cwd?: string, signal?: AbortSignal): Promise<Result<RunResult, string>>;
  /** List files in the workspace (or a subdirectory). */
  ls(path?: string): Promise<Result<readonly FileEntry[], string>>;
}

/**
 * Resolve a relative path within the workspace, blocking path traversal.
 *
 * @returns The resolved absolute path, or null if it escapes the workspace.
 */
function resolveWorkspacePath(
  workspace: Workspace,
  relativePath: string,
): string | null {
  const resolved = resolve(join(workspace.path, relativePath));
  if (!isRealPathWithinJail(resolved, workspace.path)) {
    return null;
  }
  return resolved;
}

async function writeFile(
  workspace: Workspace,
  path: string,
  content: string,
): Promise<Result<WriteResult, string>> {
  const resolved = resolveWorkspacePath(workspace, path);
  if (resolved === null) {
    return {
      ok: false,
      error: `Path "${path}" escapes the workspace directory`,
    };
  }

  try {
    const parentDir = resolve(resolved, "..");
    await Deno.mkdir(parentDir, { recursive: true });
    const encoder = new TextEncoder();
    const bytes = encoder.encode(content);
    await Deno.writeFile(resolved, bytes);
    return {
      ok: true,
      value: { path: resolved, bytesWritten: bytes.byteLength },
    };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to write "${path}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

async function readFile(
  workspace: Workspace,
  path: string,
): Promise<Result<string, string>> {
  const resolved = resolveWorkspacePath(workspace, path);
  if (resolved === null) {
    return {
      ok: false,
      error: `Path "${path}" escapes the workspace directory`,
    };
  }

  try {
    const content = await Deno.readTextFile(resolved);
    return { ok: true, value: content };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to read "${path}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

async function listDirectory(
  workspace: Workspace,
  path?: string,
): Promise<Result<readonly FileEntry[], string>> {
  const targetPath = path
    ? resolveWorkspacePath(workspace, path)
    : workspace.path;

  if (targetPath === null) {
    return {
      ok: false,
      error: `Path "${path}" escapes the workspace directory`,
    };
  }

  try {
    const entries: FileEntry[] = [];
    for await (const entry of Deno.readDir(targetPath)) {
      let size = 0;
      try {
        const stat = await Deno.stat(join(targetPath, entry.name));
        size = stat.size ?? 0;
      } catch (err) {
        log.debug("Workspace file stat failed, reporting size 0", {
          file: entry.name,
          err,
        });
      }
      entries.push({ name: entry.name, size, isDirectory: entry.isDirectory });
    }
    return { ok: true, value: entries };
  } catch (err) {
    return {
      ok: false,
      error: `Failed to list "${path ?? "."}": ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/**
 * Create execution tools bound to a workspace.
 *
 * All file operations are sandboxed to the workspace directory.
 * Path traversal attempts (e.g. `../../etc/passwd`) are blocked.
 *
 * @param workspace - The workspace to bind tools to
 * @param options - Optional overrides (e.g., cwdOverride for taint-aware CWD)
 */
export function createExecTools(
  workspace: Workspace,
  options?: ExecToolsOptions,
): ExecTools {
  const activeJail = () => typeof options?.jail === "function" ? options.jail() : options?.jail;
  const jailKey = (path: string) => {
    const override = options?.cwdOverride;
    const root = (typeof override === "function" ? override() : override) ?? workspace.path;
    const key = relative(root, resolve(root, path)).replaceAll("\\", "/");
    return key === ".." || key.startsWith("../") ? undefined : key || ".";
  };
  const unavailable = { ok: false, error: "Jailed workspace path unavailable." } as const;
  return {
    write: (path, content) => {
      if (!options?.jailed && !options?.jail) return writeFile(workspace, path, content);
      const jail = activeJail(), key = jailKey(path);
      if (!jail || !key || key === ".") return Promise.resolve(unavailable);
      const stored = jail.write(key, content);
      return Promise.resolve(stored.ok
        ? { ok: true, value: { path: key, bytesWritten: new TextEncoder().encode(content).length } }
        : stored);
    },
    read: (path) => {
      if (!options?.jailed && !options?.jail) return readFile(workspace, path);
      const jail = activeJail(), key = jailKey(path);
      return Promise.resolve(jail && key && key !== "." ? jail.read(key) : unavailable);
    },
    runCommand: (command, cwd, signal) =>
      invokeShellCommand(workspace, command, options, cwd, signal),
    ls: (path = ".") => {
      if (!options?.jailed && !options?.jail) return listDirectory(workspace, path);
      const jail = activeJail(), key = jailKey(path);
      if (!jail || !key || (key !== "." && !jail.directories().includes(key))) return Promise.resolve(unavailable);
      const prefix = key === "." ? "" : key + "/";
      const items = [
        ...jail.directories().map(name => ({ name, size: 0, isDirectory: true })),
        ...jail.list().map(file => ({ name: file.path, size: file.bytes, isDirectory: false })),
      ].filter(item => item.name.startsWith(prefix))
        .map(item => ({ ...item, name: item.name.slice(prefix.length) }))
        .filter(item => item.name && !item.name.includes("/"));
      return Promise.resolve({ok:true, value:items});
    },
  };
}
