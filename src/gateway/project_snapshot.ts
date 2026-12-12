/** Bounded private copies of authorized checkout contents. @module */

import { dirname, join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";
import type { JailFile, JailSnapshot } from "../exec/memory_jail.ts";
import { projectPath } from "./project_instructions.ts";

const maxBytes = 32 * 1024 * 1024;
const maxGitListingBytes = 2 * 1024 * 1024;
const maxEntries = 12_000;

/** Check every working-tree entry exposed by a scoped command mount. */
export async function authorizeProjectCommandMount(
  repository: string,
  directory: string | undefined,
  authorize: (path: string) => Promise<boolean>,
  signal?: AbortSignal,
): Promise<boolean> {
  if (directory && !await authorize(directory)) return false;
  async function visit(directory: string | undefined): Promise<boolean> {
    for await (const entry of Deno.readDir(join(repository, directory ?? ""))) {
      signal?.throwIfAborted();
      if (!directory && entry.name === ".git") continue;
      const path = directory ? join(directory, entry.name) : entry.name;
      if (!isCodingPath(path) || !await authorize(path)) return false;
      const info = await Deno.lstat(join(repository, path));
      if (info.isDirectory ? !await visit(path) : !info.isFile || (info.nlink ?? 1) !== 1) return false;
    }
    return true;
  }
  await projectPath(repository, directory);
  return await visit(directory);
}

async function checkoutFiles(
  repository: string,
  directory: string | undefined,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const child = new Deno.Command("git", {
    args: [
      "--no-pager",
      "--literal-pathspecs",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "core.hooksPath=/dev/null",
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
      "--",
      ...(directory ? [directory] : []),
    ],
    cwd: repository,
    clearEnv: true,
    env: {
      PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    signal,
  }).spawn();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const paths: string[] = [];
  let bytes = 0;
  let partial = "";
  try {
    for await (const chunk of child.stdout) {
      bytes += chunk.byteLength;
      if (bytes > maxGitListingBytes) {
        throw Error("Checkout has too many files.");
      }
      const entries = (partial + decoder.decode(chunk, { stream: true })).split(
        "\0",
      );
      partial = entries.pop()!;
      paths.push(...entries);
      if (paths.length > maxEntries) {
        throw Error("Checkout has too many files.");
      }
    }
    partial += decoder.decode();
    if (!(await child.status).success || partial) {
      throw Error("Could not list project files.");
    }
    return paths;
  } catch (error) {
    try {
      child.kill("SIGKILL");
    } catch { /* The Git process may already have exited. */ }
    await child.status;
    throw error;
  }
}

export async function projectSnapshot(options: {
  readonly repository: string;
  readonly directory?: string;
  readonly include?: readonly string[];
  readonly authorize: (path: string) => Promise<boolean>;
  readonly signal?: AbortSignal;
}): Promise<JailSnapshot> {
  const { repository, directory, authorize, signal } = options;
  await projectPath(repository, directory);
  if (directory && !await authorize(directory)) {
    throw Error("The sandbox scope is unavailable.");
  }
  const listing = await checkoutFiles(repository, directory, signal);
  const files: JailFile[] = [];
  const directories = new Set<string>(directory ? [directory] : []);
  const allowedDirs = new Map<string, boolean>();
  let bytes = 0;
  async function authorizeParents(path: string) {
    for (let dir = dirname(path); dir !== "."; dir = dirname(dir)) {
      if (dir === directory) break;
      const cached = allowedDirs.get(dir);
      const allowed = cached ?? await authorize(dir);
      allowedDirs.set(dir, allowed);
      if (!allowed) return false;
    }
    return true;
  }

  for (const relative of new Set([...listing, ...options.include ?? []])) {
    signal?.throwIfAborted();
    if (
      !isCodingPath(relative) ||
      (directory && !relative.startsWith(directory + "/")) ||
      !await authorizeParents(relative) || !await authorize(relative)
    ) continue;
    const path = join(repository, relative);
    let before: Deno.FileInfo;
    try {
      before = await Deno.lstat(path);
      if (!before.isFile || (before.nlink ?? 1) > 1) continue;
      await projectPath(repository, relative);
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) continue;
      throw error;
    }
    if (bytes + before.size > maxBytes) {
      throw Error("Sandbox checkout exceeds its size limit.");
    }
    using file = await Deno.open(path);
    const opened = await file.stat();
    if (
      !opened.isFile || opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      opened.size !== before.size || (opened.nlink ?? 1) > 1
    ) {
      throw Error("Checkout changed during snapshot.");
    }
    const data = new Uint8Array(before.size);
    let offset = 0;
    while (offset < data.length) {
      const count = await file.read(data.subarray(offset));
      if (count === null) throw Error("Checkout changed during snapshot.");
      offset += count;
    }
    const after = await file.stat();
    if (
      after.size !== before.size ||
      after.mtime?.getTime() !== before.mtime?.getTime()
    ) {
      throw Error("Checkout changed during snapshot.");
    }
    bytes += offset;
    files.push({ path: relative, data, mode: (before.mode ?? 0o600) & 0o777 });
    for (let dir = dirname(relative); dir !== "."; dir = dirname(dir)) {
      directories.add(dir);
      if (dir === directory) break;
    }
  }
  signal?.throwIfAborted();
  return { revision: 0, files, directories: [...directories] };
}
