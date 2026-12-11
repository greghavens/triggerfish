/** Durable cleanup for an exact product-owned Code checkout. */
import { createHash } from "node:crypto";
import { join } from "@std/path";
import { codingNamePattern } from "../core/coding_config.ts";
import { promptQueueKey } from "../core/conversation/prompt_queue.ts";
import { CLASSIFICATION_DIRS, WORKSPACE_SUBDIRS } from "../core/security/constants.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import { type ClassificationLevel, parseClassification } from "../core/types/classification.ts";
import { codeWorkspaceBindingKey, codingWorkspaceBase } from "./code_repositories.ts";
import { codeWorktreeCatalogKey, managedProjectWorktree } from "./project_worktrees.ts";

type Scope = {
  project: string;
  worktree: string;
  classification: ClassificationLevel;
  session: string;
};
type DirectoryIdentity = readonly [number, number];
type Disposition = "conversation" | "checkout" | "retain-primary";
type Intent = Scope & {
  disposition: "checkout" | "retain-primary";
  binding: string;
  directory: DirectoryIdentity;
  primary: DirectoryIdentity;
  ownedDirectory?: DirectoryIdentity;
};

const marker = (channel: string) => "coding-checkout-delete:" + channel;
const orphan = (project: string) => "coding-orphaned-primary:" + project;
const channel = ({ project, worktree, classification, session }: Scope) =>
  `coding:${project}:${worktree}:${classification}:${session}`;
const pointer = (scope: Scope) => "session-id:" + channel(scope);

async function fileInfo(path: string) {
  return await Deno.lstat(path).catch(error => {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  });
}

async function identity(path: string): Promise<DirectoryIdentity | undefined> {
  const info = await fileInfo(path);
  if (!info) return;
  if (!info.isDirectory || info.dev === null || info.ino === null || await Deno.realPath(path) !== path) {
    throw Error("The managed Code checkout is unavailable.");
  }
  return [info.dev, info.ino];
}

function sameIdentity(actual: DirectoryIdentity | undefined, reviewed: DirectoryIdentity) {
  return actual?.[0] === reviewed[0] && actual[1] === reviewed[1];
}

async function hasEntries(path: string) {
  const info = await fileInfo(path);
  if (!info) return false;
  if (!info.isDirectory || info.isSymlink || await Deno.realPath(path) !== path) return true;
  for await (const _entry of Deno.readDir(path)) return true;
  return false;
}

const classificationDirectories = ["public", ...Object.values(CLASSIFICATION_DIRS)];

async function removeEmptyDirectory(path: string) {
  const info = await fileInfo(path);
  if (!info?.isDirectory || await hasEntries(path)) return;
  await Deno.remove(path).catch(async error => {
    if (!(error instanceof Deno.errors.NotFound) && !await hasEntries(path)) throw error;
  });
}

async function pruneWorkspaceTree(tree: string) {
  const info = await fileInfo(tree);
  if (!info?.isDirectory || await Deno.realPath(tree) !== tree) return;
  for (const name of [...classificationDirectories, ""]) {
    const directory = join(tree, name);
    for (const child of WORKSPACE_SUBDIRS) await removeEmptyDirectory(join(directory, child));
    if (name) await removeEmptyDirectory(directory);
  }
  await removeEmptyDirectory(tree);
}

export function createCodeWorkspaceCleanup(
  baseDir: string,
  storage: StorageProvider,
  git: (args: string[], cwd: string) => Promise<string>,
  purgeCheckout: (prefix: string) => Promise<void>,
) {
  async function paths(scope: Scope) {
    const { project, worktree } = scope;
    codeWorkspaceBindingKey(project);
    if (!codingNamePattern.test(worktree) || !parseClassification(scope.classification).ok) {
      throw Error("The managed Code checkout is invalid.");
    }
    const root = await codingWorkspaceBase(baseDir);
    const directory = join(root, project);
    const tree = join(directory, worktree);
    const classDir = scope.classification.toLowerCase();
    return {
      directory, tree,
      owned: join(tree, classDir),
      checkout: join(tree, classDir, "repo"),
      main: join(directory, "main", classDir, "repo"),
      quarantine: join(root, ".deleted-" + project + "-" + scope.session),
    };
  }

  async function sessionsOrQueued(prefix: string, excluded?: Scope) {
    const sessions = await storage.list("session-id:" + prefix);
    if (sessions.some(key => !excluded || key !== pointer(excluded))) return true;
    const ownedQueue = excluded && promptQueueKey(channel(excluded));
    for (const key of await storage.list(promptQueueKey(prefix))) {
      if (key === ownedQueue) continue;
      const raw = await storage.get(key);
      if (!raw) continue;
      const queue = JSON.parse(raw);
      if (!Array.isArray(queue.items) || queue.items.length || queue.withdrawal) return true;
    }
    return false;
  }

  async function linked(scope: Scope, main: string) {
    return await hasEntries(join(main, ".git", "worktrees")) ||
      (await storage.list(codeWorktreeCatalogKey(`coding:${scope.project}:`))).length > 0;
  }

  async function review(scope: Scope, managed: boolean) {
    const saved = await storage.get(pointer(scope));
    if (!saved) throw Error("The Code session could not be found.");
    let disposition: Disposition = "conversation";
    let intent: Intent | undefined;
    if (managed) {
      const binding = await storage.get(codeWorkspaceBindingKey(scope.project));
      const path = await paths(scope);
      const directory = await identity(scope.worktree === "main" ? path.directory : path.tree);
      const primary = await identity(path.main);
      const ownedDirectory = await identity(path.owned);
      const empty = !await sessionsOrQueued(`coding:${scope.project}:${scope.worktree}:`, scope);
      if (binding && directory && primary && ownedDirectory && empty && await managedProjectWorktree(path.main, path.checkout)) {
        if (scope.worktree !== "main") disposition = "checkout";
        else if (!await linked(scope, path.main) &&
          !await sessionsOrQueued(`coding:${scope.project}:`, scope)) disposition = "checkout";
        else if (await linked(scope, path.main)) disposition = "retain-primary";
        if (disposition !== "conversation") intent = { ...scope, disposition, binding, directory, primary, ownedDirectory };
      }
    }
    const token = createHash("sha256").update(JSON.stringify([scope, saved, disposition, intent])).digest("hex");
    return { token, disposition, saved, mutation: intent && { key: marker(channel(scope)), expected: null, value: JSON.stringify(intent) } };
  }

  async function removePrimary(intent: Intent) {
    const path = await paths(intent);
    const binding = codeWorkspaceBindingKey(intent.project);
    const current = await storage.get(binding);
    if (current !== null && current !== intent.binding) throw Error("The managed Code binding changed.");
    const previous = await identity(path.directory);
    const owned = await identity(path.owned);
    const staged = await identity(path.quarantine);
    if ((previous && !sameIdentity(previous, intent.directory)) ||
      await sessionsOrQueued(`coding:${intent.project}:`) || await linked(intent, path.main)) {
      throw Error("The managed Code workspace changed.");
    }
    if (owned) {
      if (current === null || staged ||
        (intent.ownedDirectory && !sameIdentity(owned, intent.ownedDirectory)) ||
        !sameIdentity(await identity(path.main), intent.primary)) {
        throw Error("The managed Code workspace changed.");
      }
      await Deno.rename(path.owned, path.quarantine);
    }
    const removed = await identity(path.quarantine);
    if (removed) {
      if (!intent.ownedDirectory && sameIdentity(removed, intent.directory)) {
        // A prior release staged an entire project. Restore the root so retry
        // can remove only the owned partition and preserve other contents.
        if (previous) throw Error("The staged Code workspace changed.");
        await Deno.rename(path.quarantine, path.directory);
        return await removePrimary(intent);
      }
      const expected = intent.ownedDirectory ?? owned;
      if (expected ? !sameIdentity(removed, expected)
        : !sameIdentity(await identity(join(path.quarantine, "repo")), intent.primary)) {
        throw Error("The staged Code workspace changed.");
      }
      await Deno.remove(path.quarantine, { recursive: true });
    }
    if (previous) {
      for await (const entry of Deno.readDir(path.directory)) {
        if (entry.isDirectory && codingNamePattern.test(entry.name)) {
          await pruneWorkspaceTree(join(path.directory, entry.name));
        }
      }
      await removeEmptyDirectory(path.directory);
    }
    await purgeCheckout(`coding:${intent.project}:main:${intent.classification}:`);
    if (current !== null && !await storage.compareAndSetBatch?.([
      { key: binding, expected: intent.binding, value: null },
    ])) {
      throw Error("The managed Code binding changed.");
    }
    await storage.delete(orphan(intent.project));
  }

  async function removeSecondary(intent: Intent) {
    const path = await paths(intent);
    const scope = `coding:${intent.project}:${intent.worktree}:${intent.classification}:`;
    if (await storage.get(codeWorkspaceBindingKey(intent.project)) !== intent.binding ||
      !sameIdentity(await identity(path.main), intent.primary) ||
      await sessionsOrQueued(`coding:${intent.project}:${intent.worktree}:`)) {
      throw Error("The managed Code worktree changed.");
    }
    const tree = await identity(path.tree);
    if (tree) {
      if (!sameIdentity(tree, intent.directory)) throw Error("The managed Code worktree changed.");
      const owned = await identity(path.owned);
      if (owned && intent.ownedDirectory && !sameIdentity(owned, intent.ownedDirectory)) {
        throw Error("The managed Code worktree changed.");
      }
      if (await fileInfo(path.checkout)) {
        if (!await managedProjectWorktree(path.main, path.checkout)) throw Error("The managed Code worktree changed.");
        await git(["worktree", "remove", "--force", "--", path.checkout], path.main);
      }
      if (!sameIdentity(await identity(path.tree), intent.directory)) throw Error("The managed Code worktree changed.");
      if (owned) {
        if (!sameIdentity(await identity(path.owned), owned)) throw Error("The managed Code worktree changed.");
        await Deno.remove(path.owned, { recursive: true });
      }
      await pruneWorkspaceTree(path.tree);
    }
    await purgeCheckout(scope);
    await git(["update-ref", "-d", "refs/triggerfish/worktrees/" + intent.worktree], path.main);
    await storage.delete(codeWorktreeCatalogKey(scope));
  }

  async function finish(sessionChannel: string) {
    const key = marker(sessionChannel);
    const raw = await storage.get(key);
    if (raw === null) return;
    const intent = JSON.parse(raw) as Intent;
    if (channel(intent) !== sessionChannel || !/^[a-f\d-]{36}$/i.test(intent.session)) {
      throw Error("The managed Code cleanup is invalid.");
    }
    await navigator.locks.request("coding-checkout-cleanup:" + intent.project, async () => {
      if (await storage.get(key) !== raw) return;
      if (await storage.get(pointer(intent)) !== null) throw Error("The managed Code session still exists.");
      const secondaryDone = key + ":secondary";
      const primaryRetained = key + ":retained";
      if (intent.disposition === "retain-primary") {
        const settled = await storage.get(primaryRetained);
        if (settled === null) {
          const path = await paths(intent);
          const binding = await storage.get(codeWorkspaceBindingKey(intent.project));
          const directory = await identity(path.directory);
          const prior = await storage.get(orphan(intent.project));
          // Older cleanup could remove both before retiring this marker.
          // The absence of both never authorizes removal of a new checkout.
          const alreadyRemoved = binding === null &&
            (!directory || sameIdentity(directory, intent.directory)) &&
            !await identity(path.owned) && !await identity(path.quarantine) && !await sessionsOrQueued(`coding:${intent.project}:`);
          const alreadyRetained = prior === raw && (binding === intent.binding || binding === null);
          if (!alreadyRemoved && !alreadyRetained &&
            (binding !== intent.binding || !sameIdentity(directory, intent.directory))) {
            throw Error("The managed Code workspace changed.");
          }
          if (!await storage.compareAndSetBatch?.([
            { key: primaryRetained, expected: null, value: raw },
            ...(!alreadyRemoved && !alreadyRetained ? [{ key: orphan(intent.project), expected: prior, value: raw }] : []),
          ])) throw Error("The deferred Code workspace cleanup changed.");
        } else if (settled !== raw) throw Error("The deferred Code workspace cleanup changed.");
      } else if (intent.disposition === "checkout" && intent.worktree === "main") await removePrimary(intent);
      else if (intent.disposition === "checkout") {
        const settled = await storage.get(secondaryDone);
        if (settled === null) {
          await removeSecondary(intent);
          await storage.set(secondaryDone, raw);
        } else if (settled !== raw) throw Error("The managed Code cleanup changed.");
      } else throw Error("The managed Code cleanup is invalid.");
      await removeOrphan(intent.project, intent.binding);
      const staged = await storage.get(secondaryDone);
      const retained = await storage.get(primaryRetained);
      if (!await storage.compareAndSetBatch?.([
        { key, expected: raw, value: null },
        ...(staged === null ? [] : [{ key: secondaryDone, expected: staged, value: null }]),
        ...(retained === null ? [] : [{ key: primaryRetained, expected: retained, value: null }]),
      ])) throw Error("The managed Code cleanup changed.");
    });
  }

  async function removeOrphan(project: string, binding?: string) {
    const former = await storage.get(orphan(project));
    if (!former) return;
    const primary = JSON.parse(former) as Intent;
    if (primary.project !== project || primary.worktree !== "main" ||
      (binding !== undefined && primary.binding !== binding) ||
      primary.disposition !== "retain-primary") throw Error("The deferred Code workspace cleanup changed.");
    const path = await paths(primary);
    if (!await sessionsOrQueued(`coding:${project}:`) && !await linked(primary, path.main)) {
      await removePrimary(primary);
    }
  }

  function finishOrphan(project: string) {
    return navigator.locks.request("coding-checkout-cleanup:" + project, () => removeOrphan(project));
  }

  async function recoverOrphans() {
    const prefix = orphan("");
    for (const key of await storage.list(prefix).catch(() => [])) {
      await finishOrphan(key.slice(prefix.length)).catch(() => {});
    }
  }

  return { review, finish, finishOrphan, recoverOrphans };
}
