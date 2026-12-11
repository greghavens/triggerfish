/** Private coding build checkouts materialized from an authorized snapshot. @module */

import { dirname, join } from "@std/path";
import { createWorkspace } from "../../../exec/workspace.ts";
import type { Workspace } from "../../../exec/workspace_types.ts";
import type { JailSnapshot } from "../../../exec/memory_jail.ts";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import {
  projectChangeJournal,
  readProjectSnapshotChanges,
} from "../../project_snapshots.ts";

const patchLimit = 2 * 1024 * 1024;
const stagingDirectory = (workspace: Workspace) =>
  join(workspace.scratchPath, ".coding-builds");

export async function recoverCodingBuildCheckouts(workspace: Workspace) {
  const root = stagingDirectory(workspace);
  const canonical = await Deno.realPath(root).catch((error) => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
  if (!canonical) return;
  if (canonical !== root) throw Error("Invalid coding build directory.");
  for await (const entry of Deno.readDir(root)) {
    if (!entry.isDirectory || !/^build-[a-f\d-]+$/i.test(entry.name)) continue;
    const dir = join(root, entry.name);
    const lockPath = join(dir, ".live");
    const lockInfo = await Deno.lstat(lockPath).catch(() => undefined);
    if (!lockInfo?.isFile || lockInfo.isSymlink || (lockInfo.nlink ?? 1) > 1) {
      continue;
    }
    const lock = await Deno.open(lockPath, { read: true, write: true }).catch(
      () => undefined,
    );
    if (!lock) continue;
    try {
      if (await lock.tryLock(true)) {
        await Deno.remove(dir, { recursive: true }).catch(() => {});
      }
    } finally {
      lock.close();
    }
  }
}

export async function stageCodingBuild(
  parent: Workspace,
  id: string,
  classification: ClassificationLevel,
  snapshot: JailSnapshot,
  signal: AbortSignal,
) {
  const root = stagingDirectory(parent);
  await Deno.mkdir(root, { mode: 0o700, recursive: true });
  if (await Deno.realPath(root) !== root) {
    throw Error("Invalid coding build directory.");
  }
  const dir = join(root, "build-" + id);
  // Create and lock a control file before exposing the checkout to any worker.
  await Deno.mkdir(dir, { mode: 0o700 });
  const lock = await Deno.open(join(dir, ".live"), {
    write: true,
    read: true,
    createNew: true,
    mode: 0o600,
  });
  const close = async () => {
    try {
      await Deno.remove(dir, { recursive: true });
    } finally {
      lock.close();
    }
  };
  try {
    if (!await lock.tryLock(true)) {
      throw Error("Could not claim the coding build.");
    }
    signal.throwIfAborted();
    const workspace = await createWorkspace({
      basePath: dir,
      agentId: "worker",
    });
    const repository = join(
      workspace.path,
      classification.toLowerCase(),
      "repo",
    );
    const snapshotDirectory = join(dir, "snapshots");
    await Deno.mkdir(repository, { mode: 0o700 });
    for (const relative of snapshot.directories) {
      signal.throwIfAborted();
      await Deno.mkdir(join(repository, relative), { recursive: true });
    }
    for (const file of snapshot.files) {
      signal.throwIfAborted();
      const path = join(repository, file.path);
      await Deno.mkdir(dirname(path), { recursive: true });
      await Deno.writeFile(path, file.data, {
        createNew: true,
        mode: file.mode,
      });
      if (Deno.build.os !== "windows") await Deno.chmod(path, file.mode);
    }
    const result = await new Deno.Command("git", {
      args: ["-c", "init.templateDir=", "init", "--quiet"],
      cwd: repository,
      clearEnv: true,
      env: {
        PATH: Deno.env.get("PATH") ?? "/usr/bin:/bin",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdin: "null",
      stdout: "null",
      stderr: "null",
      signal,
    }).output();
    if (!result.success) {
      throw Error("Could not initialize the coding build checkout.");
    }
    const journal = projectChangeJournal(repository, snapshotDirectory);
    return {
      workspace,
      repository,
      snapshotDirectory,
      record: journal.record,
      async patch() {
        const id = await journal.save();
        if (!id) return;
        const changes = await readProjectSnapshotChanges(snapshotDirectory, id);
        if (JSON.stringify(changes).length > patchLimit) {
          throw Error("The delegated patch exceeds its size limit.");
        }
        return changes;
      },
      close,
    };
  } catch (error) {
    await close().catch(() => {});
    throw error;
  }
}
