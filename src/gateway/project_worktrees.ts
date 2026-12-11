/** Resolve Git's linked checkouts within one classified project. */
import { dirname, join, resolve } from "@std/path";
import { codingNamePattern } from "../core/coding_config.ts";

export async function managedProjectWorktree(
  main: string,
  repo: string,
): Promise<boolean> {
  try {
    if (await Deno.realPath(repo) !== repo) return false;
    const gitdir = join(main, ".git");
    if (
      await Deno.realPath(gitdir) !== gitdir ||
      !(await Deno.stat(gitdir)).isDirectory
    ) return false;
    if (repo === main) return true;
    const link = join(repo, ".git");
    const info = await Deno.lstat(link);
    if (!info.isFile || info.size > 4096) return false;
    const path = (await Deno.readTextFile(link)).match(/^gitdir: (.+)\r?\n?$/)
      ?.[1];
    if (!path) return false;
    const entry = resolve(repo, path);
    const links = join(gitdir, "worktrees");
    if (dirname(entry) !== links || await Deno.realPath(entry) !== entry) {
      return false;
    }
    const common = join(entry, "commondir");
    const commonInfo = await Deno.lstat(common);
    if (
      !commonInfo.isFile || commonInfo.size > 4096 ||
      resolve(entry, (await Deno.readTextFile(common)).trimEnd()) !== gitdir
    ) return false;
    const back = join(entry, "gitdir");
    const backInfo = await Deno.lstat(back);
    return backInfo.isFile && backInfo.size <= 4096 &&
      resolve(entry, (await Deno.readTextFile(back)).trimEnd()) === link;
  } catch {
    return false;
  }
}

export async function listManagedProjectWorktrees(
  projectDirectory: string,
  classificationDirectory: string,
) {
  const main = join(projectDirectory, "main", classificationDirectory, "repo");
  const worktrees: { worktree: string; repo: string }[] = [];
  for await (const entry of Deno.readDir(projectDirectory)) {
    if (!entry.isDirectory || !codingNamePattern.test(entry.name)) continue;
    const repo = join(
      projectDirectory,
      entry.name,
      classificationDirectory,
      "repo",
    );
    if (await managedProjectWorktree(main, repo)) {
      worktrees.push({ worktree: entry.name, repo });
    }
  }
  return worktrees.sort((a, b) => a.worktree.localeCompare(b.worktree));
}

type WorktreeScope = {
  readonly main: string;
  readonly project: string;
  readonly projectDirectory: string;
  readonly classification: string;
  readonly worktreePath: (worktree: string) => string;
  readonly checked: () => void;
  readonly reauthorize: () => Promise<void>;
  readonly git: (args: string[], cwd: string) => Promise<string>;
  readonly branchCheckout?: (
    branch: string,
    use: (path: string) => Promise<void>,
  ) => Promise<void>;
  readonly remoteBranches?: () => Promise<unknown>;
  readonly prepare: (worktree: string) => Promise<void>;
  readonly lock: (
    worktree: string,
    operation: () => Promise<unknown>,
  ) => Promise<unknown>;
};

type Preview = {
  readonly token: string;
  readonly head: string;
  readonly sessions: string[];
  readonly expires: number;
};

export class CodeWorktreeError extends Error {}

export const codeWorktreeCatalogKey = (scope: string) =>
  "coding-worktree:" + scope;

export function createProjectWorktreeActions(options: {
  readonly storage: import("../core/storage/provider.ts").StorageProvider;
  readonly branchName: (value: unknown) => value is string;
  readonly sessions: (channelPrefix: string) => Promise<string[]>;
  readonly purge: (channelPrefix: string) => Promise<void>;
  readonly afterRemoval?: (project: string) => Promise<void>;
}) {
  const { storage, branchName, sessions, purge } = options;
  const previews = new Map<string, Preview>();
  const commitPattern = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
  const cleanupPrefix = "coding-worktree-cleanup:";

  async function head(scope: WorktreeScope, repo: string, ref = "HEAD") {
    const value = (await scope.git([
      "rev-parse",
      "--verify",
      "--end-of-options",
      ref + "^{commit}",
    ], repo)).trim();
    if (!commitPattern.test(value)) throw Error("Invalid revision.");
    return value;
  }

  return async function worktreeAction(
    request: Readonly<Record<string, unknown>>,
    scope: WorktreeScope,
  ): Promise<unknown> {
    if (!await managedProjectWorktree(scope.main, scope.main)) {
      throw new CodeWorktreeError("The primary checkout is unavailable.");
    }
    const key = (tree: string) =>
      `coding:${scope.project}:${tree}:${scope.classification}:`;
    const ref = (tree: string) => "refs/triggerfish/worktrees/" + tree;
    const catalog = (tree: string) => codeWorktreeCatalogKey(key(tree));
    const cleanup = (tree: string) => cleanupPrefix + key(tree);
    const finishRemoval = async (tree: string) => {
      await purge(key(tree));
      await scope.git(["update-ref", "-d", ref(tree)], scope.main);
      await storage.delete(catalog(tree));
      await storage.delete(cleanup(tree));
      await options.afterRemoval?.(scope.project);
    };
    const target = request.target;
    switch (request.operation) {
      case "list": {
        const projectPrefix = cleanupPrefix + "coding:" + scope.project + ":";
        for (const marker of await storage.list(projectPrefix)) {
          const [tree, level, rest] = marker.slice(projectPrefix.length).split(
            ":",
          );
          if (
            !codingNamePattern.test(tree) || tree === "main" ||
            level !== scope.classification || rest !== ""
          ) continue;
          await scope.lock(tree, async () => {
            if (
              await storage.get(marker) &&
              !await managedProjectWorktree(
                scope.main,
                scope.worktreePath(tree),
              ) &&
              !await Deno.lstat(scope.worktreePath(tree)).catch((error) => {
                if (!(error instanceof Deno.errors.NotFound)) throw error;
              })
            ) await finishRemoval(tree);
          }).catch(() => {});
        }
        const linked = await listManagedProjectWorktrees(
          scope.projectDirectory,
          scope.classification.toLowerCase(),
        );
        const worktrees = [];
        for (const { worktree, repo } of linked) {
          const info = await storage.get(catalog(worktree));
          const branch = info
            ? JSON.parse(info).branch
            : (await scope.git(["rev-parse", "--abbrev-ref", "HEAD"], repo))
              .trim();
          worktrees.push({
            worktree,
            branch: branchName(branch) ? branch : undefined,
          });
        }
        await scope.reauthorize();
        return { worktrees };
      }
      case "branches": {
        if (scope.remoteBranches) return await scope.remoteBranches();
        const result = await scope.git([
          "for-each-ref",
          "--format=%(refname)",
          "refs/heads/",
          "refs/remotes/origin/",
        ], scope.main);
        const branches = [
          ...new Set(
            result.split("\n").map((name) =>
              name.replace(/^refs\/(heads\/|remotes\/origin\/)/, "")
            ).filter(branchName),
          ),
        ].sort();
        await scope.reauthorize();
        return { branches };
      }
    }
    if (
      typeof target !== "string" || !codingNamePattern.test(target) ||
      target === "main"
    ) {
      throw new CodeWorktreeError("Choose a name for a secondary worktree.");
    }
    const repo = scope.worktreePath(target);
    const catalogKey = catalog(target);
    const cleanupKey = cleanup(target);
    return await scope.lock(target, async () => {
      if (await storage.get(cleanupKey)) {
        if (await managedProjectWorktree(scope.main, repo)) {
          await storage.delete(cleanupKey);
        } else {
          if (
            await Deno.lstat(repo).catch((error) => {
              if (!(error instanceof Deno.errors.NotFound)) throw error;
            })
          ) {
            throw new CodeWorktreeError(
              "The removed checkout path still exists.",
            );
          }
          await finishRemoval(target);
          if (request.operation === "remove") return { removed: target };
        }
      }
      if (request.operation === "create") {
        const branch = request.branch;
        if (!branchName(branch)) {
          throw new CodeWorktreeError("Choose a valid branch.");
        }
        if (
          await Deno.lstat(repo).catch((error) => {
            if (!(error instanceof Deno.errors.NotFound)) throw error;
          })
        ) {
          throw new CodeWorktreeError(
            "A checkout with this name already exists.",
          );
        }
        await scope.prepare(target);
        const create = async (source?: string) => {
          try {
            let sha: string;
            if (source) {
              sha = await head(scope, source);
              await scope.git([
                "-c",
                "protocol.allow=never",
                "-c",
                "protocol.file.allow=always",
                "fetch",
                "--no-recurse-submodules",
                "--no-tags",
                "--no-write-fetch-head",
                "--",
                source,
                "+HEAD:" + ref(target),
              ], scope.main);
              if (await head(scope, scope.main, ref(target)) !== sha) {
                throw Error("Branch changed.");
              }
            } else {
              sha = await head(
                scope,
                scope.main,
                "refs/remotes/origin/" + branch,
              )
                .catch(() => head(scope, scope.main, "refs/heads/" + branch));
              await scope.git(["update-ref", ref(target), sha], scope.main);
            }
            await scope.reauthorize();
            await storage.set(
              catalogKey,
              JSON.stringify({ branch, base: sha }),
            );
            await scope.git(
              ["worktree", "add", "--detach", "--", repo, sha],
              scope.main,
            );
            await scope.reauthorize();
          } finally {
            if (!await managedProjectWorktree(scope.main, repo)) {
              await storage.delete(catalogKey).catch(() => {});
              await scope.git(["update-ref", "-d", ref(target)], scope.main)
                .catch(() => {});
            }
          }
        };
        if (scope.branchCheckout) await scope.branchCheckout(branch, create);
        else await create();
        return { created: target, branch };
      }
      if (
        request.operation !== "remove" ||
        !await managedProjectWorktree(scope.main, repo)
      ) {
        throw new CodeWorktreeError("Choose an existing secondary worktree.");
      }
      const status = await scope.git([
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
      ], repo);
      if (status) {
        throw new CodeWorktreeError(
          "The worktree contains changes. Save or remove them before removing the worktree.",
        );
      }
      const revision = await head(scope, repo);
      const saved = await storage.get(catalogKey);
      const baseline = saved ? JSON.parse(saved).base : undefined;
      if (
        baseline !== revision && !(await scope.git([
          "for-each-ref",
          "--contains",
          revision,
          "--format=%(refname)",
          "refs/heads/",
          "refs/remotes/",
          "refs/tags/",
        ], scope.main)).trim()
      ) {
        throw new CodeWorktreeError(
          "Preserve the worktree’s commits on a branch before removing it.",
        );
      }
      const listed = await sessions(key(target));
      if (request.apply !== true) {
        const token = crypto.randomUUID();
        const now = Date.now();
        for (const [id, preview] of previews) {
          if (preview.expires <= now) previews.delete(id);
        }
        if (previews.size >= 256) {
          previews.delete(previews.keys().next().value!);
        }
        previews.set(cleanupKey, {
          token,
          head: revision,
          sessions: listed,
          expires: now + 300_000,
        });
        await scope.reauthorize();
        return {
          preview: { token, worktree: target, sessions: listed.length },
        };
      }
      const preview = previews.get(cleanupKey);
      if (
        !preview || request.token !== preview.token ||
        preview.expires <= Date.now() ||
        preview.head !== revision || preview.sessions.join() !== listed.join()
      ) {
        throw new CodeWorktreeError(
          "Review the current worktree before removing it.",
        );
      }
      await scope.reauthorize();
      await storage.set(cleanupKey, "true");
      if (
        !await managedProjectWorktree(scope.main, repo) ||
        await scope.git([
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignored=matching",
        ], repo) ||
        await head(scope, repo) !== revision
      ) {
        await storage.delete(cleanupKey);
        throw new CodeWorktreeError(
          "The worktree changed. Review it again before removing it.",
        );
      }
      await scope.git(["worktree", "remove", "--", repo], scope.main);
      previews.delete(cleanupKey);
      await finishRemoval(target);
      scope.checked();
      return { removed: target };
    });
  };
}
