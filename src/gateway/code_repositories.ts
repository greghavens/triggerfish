/** Owner-selected GitHub repositories and persistent Code checkouts. @module */

import { codeBranchName, repositorySlug } from "../core/coding_git_ref.ts";
import { dirname, join } from "@std/path";
import { createWorkspace } from "../exec/workspace.ts";
import type { StorageProvider } from "../core/storage/provider.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
  parseClassification,
} from "../core/types/classification.ts";
import { createEgressProxy } from "../core/security/egress_proxy.ts";
import { resolveAndCheck } from "../core/security/ssrf.ts";
import type { GitHubClient } from "../integrations/github/client.ts";
import type {
  GitHubBranch,
  GitHubError,
  GitHubRepo,
  GitHubRepoDetail,
  GitHubRepositoryPage,
  RepoVisibility,
} from "../integrations/github/types.ts";

import { managedProjectWorktree } from "./project_worktrees.ts";
import { codingNamePattern } from "../core/coding_config.ts";

interface GitHubConnection {
  readonly client:
    & Pick<GitHubClient, "listRepos" | "getRepo" | "listBranches">
    & Partial<
      Pick<
        GitHubClient,
        | "getAuthenticatedUser"
        | "getBranch"
        | "searchRepositories"
        | "forkRepository"
      >
    >;
  readonly apiBase?: string;
  readonly token: string;
}

interface CodeWorkspace {
  readonly project: string;
  readonly worktree: "main";
  readonly repository: string;
  readonly classification: ClassificationLevel;
  readonly repositoryId: number;
  readonly visibility?: RepoVisibility;
  readonly origin: string;
  readonly branch?: string;
}

interface CodeFork {
  readonly repository: string;
  readonly ownerId: number;
  readonly source: string;
  readonly sourceId: number;
  readonly sourceVisibility: RepoVisibility;
  readonly branch: string;
  readonly classification: ClassificationLevel;
  readonly requestedAt: number;
  readonly repositoryId?: number;
  readonly ready?: boolean;
}

class RepositoryUnavailable extends Error {
  constructor(readonly status: number) {
    super("GitHub repository access is unavailable.");
  }
}

type Access = { readonly checked: () => void; readonly signal?: AbortSignal };
export { codeBranchName } from "../core/coding_git_ref.ts";
const workspaceId = /^code-[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;
const workspaceKey = "coding-github-workspace:";
export function codeWorkspaceBindingKey(project: string) {
  if (!workspaceId.test(project)) throw new Error("The managed Code workspace is invalid.");
  return workspaceKey + project;
}
const forkKey = "coding-github-fork:";
const searchLimit = 20;
const retryForkAfterMs = 30_000;
const visibilityRank: Record<RepoVisibility, number> = {
  public: 0,
  internal: 1,
  private: 2,
};

/** An owner-facing connection diagnostic without upstream response details. */
export class CodeRepositoryConnectionError extends Error {}

function checkAuthentication(error: GitHubError): void {
  if (error.status === 401) {
    throw new CodeRepositoryConnectionError(
      "GitHub rejected the configured credential. Run `triggerfish connect github` to reconnect.",
    );
  }
  if (
    error.status === 403 && error.rateLimitRemaining !== 0 &&
    /single.sign.on|\bsso\b|insufficient (?:scope|permission)|resource not accessible/i
      .test(error.message)
  ) {
    throw new CodeRepositoryConnectionError(
      "GitHub denied repository access. Check the connection’s permissions and organization authorization.",
    );
  }
}

function classificationOf(
  repository: GitHubRepo,
): ClassificationLevel {
  const level = parseClassification(repository.classification);
  if (
    !level.ok || !repositorySlug(repository.fullName) ||
    !["public", "private", "internal"].includes(repository.visibility) ||
    !Number.isSafeInteger(repository.id) || repository.id <= 0
  ) throw new Error("GitHub repository identity is invalid.");
  return level.value;
}

function apiLocation(base: string | undefined): URL {
  const api = new URL(base ?? "https://api.github.com");
  if (
    api.protocol !== "https:" || api.username || api.password || api.search ||
    api.hash
  ) {
    throw new Error("The GitHub API origin is invalid.");
  }
  return api;
}

function trustedCloneUrl(
  apiBase: string | undefined,
  repo: string,
  value: string,
) {
  const api = apiLocation(apiBase);
  const url = new URL(value);
  const host = api.hostname === "api.github.com" && api.port === ""
    ? "github.com"
    : api.host;
  if (
    url.protocol !== "https:" || url.host !== host || url.username ||
    url.password || url.search || url.hash ||
    url.pathname.toLowerCase() !== `/${repo.toLowerCase()}.git`
  ) throw new Error("GitHub repository origin is invalid.");
  return url.href;
}

/** Git reads its authentication header only from the subprocess environment. */
async function cloneCheckout(
  origin: string,
  token: string,
  target: string,
  defaultBranch: string,
  signal?: AbortSignal,
) {
  const env = Object.fromEntries(
    ["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"].flatMap(
      (key) => {
        const value = Deno.env.get(key);
        return value ? [[key, value]] : [];
      },
    ),
  );
  const url = new URL(origin);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const port = Number(url.port || 443);
  const authorized = (hostname: string, requestedPort: number) =>
    hostname === host && requestedPort === port && !signal?.aborted;
  const proxy = createEgressProxy(
    (hostname, requestedPort) =>
      authorized(hostname, requestedPort)
        ? resolveAndCheck(hostname)
        : Promise.resolve({
          ok: false,
          error: "Unapproved GitHub clone destination.",
        }),
    authorized,
  );
  if (!proxy.ok) throw new Error("GitHub checkout transport is unavailable.");
  try {
    const result = await new Deno.Command("git", {
      cwd: dirname(target),
      args: [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "credential.helper=",
        "-c",
        "http.followRedirects=false",
        "-c",
        "http.proxy=" + proxy.value.url,
        "clone",
        "--single-branch",
        "--no-tags",
        "--branch",
        defaultBranch,
        "--",
        origin,
        target,
      ],
      clearEnv: true,
      env: {
        ...env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "https",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "http.extraHeader",
        GIT_CONFIG_VALUE_0: "Authorization: Basic " +
          btoa("x-access-token:" + token),
      },
      stdout: "null",
      stderr: "null",
      signal,
    }).output();
    if (!result.success) throw new Error("GitHub checkout failed.");
    const head = await Deno.readTextFile(join(target, ".git", "HEAD"));
    if (head.trimEnd() !== "ref: refs/heads/" + defaultBranch) {
      throw new Error(
        "GitHub checkout did not resolve to the requested branch.",
      );
    }
    const commit = await new Deno.Command("git", {
      cwd: target,
      args: ["rev-parse", "--verify", "HEAD"],
      env,
      clearEnv: true,
      stdout: "piped",
      stderr: "null",
      signal,
    }).output();
    if (!commit.success) {
      throw new Error("GitHub checkout commit is unavailable.");
    }
    return new TextDecoder().decode(commit.stdout).trim();
  } finally {
    await proxy.value.close();
  }
}

/** Resolve the coding root while rejecting redirects outside the data directory. */
export async function codingWorkspaceBase(baseDir: string): Promise<string> {
  const path = join(baseDir, "coding-projects");
  await Deno.mkdir(path, { recursive: true, mode: 0o700 });
  const canonical = await Deno.realPath(path);
  if (canonical !== join(await Deno.realPath(baseDir), "coding-projects")) {
    throw new Error("The coding workspace path is invalid.");
  }
  return canonical;
}

function workspaceSummary(
  { project, worktree, repository, classification, branch }: CodeWorkspace,
) {
  return {
    project,
    worktree,
    repository,
    classification,
    ...(branch && { branch }),
  };
}

export function createCodeRepositories(
  baseDir: string,
  storage: StorageProvider,
  resolveConnection: (
    signal?: AbortSignal,
  ) => Promise<GitHubConnection | undefined>,
  clone: (
    origin: string,
    token: string,
    target: string,
    branch: string,
    signal?: AbortSignal,
  ) => Promise<string | void> = cloneCheckout,
) {
  async function connection(access: Access) {
    access.checked();
    const result = await resolveConnection(access.signal);
    access.checked();
    if (!result) {
      throw new CodeRepositoryConnectionError(
        "Run `triggerfish connect github` to use Code repositories.",
      );
    }
    apiLocation(result.apiBase);
    return result;
  }

  async function readRepository(
    conn: GitHubConnection,
    repository: string,
    access: Access,
  ) {
    const [owner, name] = repository.split("/");
    const result = await conn.client.getRepo(owner, name);
    access.checked();
    if (!result.ok) {
      checkAuthentication(result.error);
      throw new RepositoryUnavailable(result.error.status);
    }
    const repo = result.value;
    const classification = classificationOf(repo);
    if (repo.fullName.toLowerCase() !== repository.toLowerCase()) {
      throw new Error("GitHub repository identity changed.");
    }
    if (!codeBranchName(repo.defaultBranch)) {
      throw new Error("GitHub repository default branch is invalid.");
    }
    return {
      workspace: {
        repository: repo.fullName,
        repositoryId: repo.id,
        visibility: repo.visibility,
        classification,
        origin: trustedCloneUrl(conn.apiBase, repo.fullName, repo.cloneUrl),
      },
      defaultBranch: repo.defaultBranch,
      repo,
    };
  }

  async function verifyBranchPage(
    conn: GitHubConnection,
    repo: GitHubRepoDetail,
    contents: GitHubRepositoryPage<GitHubBranch>,
    access: Access,
  ) {
    const classification = classificationOf(repo);
    if (contents.repositoryId !== repo.id) {
      // Enterprise versions can serve branches by slug without supporting the
      // numeric-ID route. Confirm the repository metadata after that read.
      const [owner, name] = repo.fullName.split("/");
      const current = await conn.client.getRepo(owner, name);
      access.checked();
      if (!current.ok) checkAuthentication(current.error);
      if (
        contents.repositoryId !== undefined || !current.ok ||
        current.value.id !== repo.id ||
        current.value.fullName !== repo.fullName ||
        current.value.cloneUrl !== repo.cloneUrl ||
        current.value.defaultBranch !== repo.defaultBranch ||
        current.value.visibility !== repo.visibility ||
        classificationOf(current.value) !== classification
      ) throw new Error("GitHub repository identity changed.");
    }
    if (
      contents.some((branch) =>
        branch.classification !== classification
      )
    ) throw new Error("GitHub repository classification changed.");
  }

  async function inspect(
    conn: GitHubConnection,
    repository: string,
    access: Access,
  ) {
    const current = await readRepository(conn, repository, access);
    const [owner, name] = current.repo.fullName.split("/");
    const contents = await conn.client.listBranches(owner, name, {
      perPage: 1,
    });
    access.checked();
    if (!contents.ok) {
      checkAuthentication(contents.error);
      throw new RepositoryUnavailable(contents.error.status);
    }
    await verifyBranchPage(conn, current.repo, contents.value, access);
    return {
      ...current,
      hasBranches: contents.value.length > 0,
    };
  }

  const forkStoragePrefix = (conn: GitHubConnection) =>
    forkKey + apiLocation(conn.apiBase).href.replace(/\/+$/, "") + ":";
  const forkStorageKey = (conn: GitHubConnection, repository: string) =>
    forkStoragePrefix(conn) + repository.toLowerCase();

  async function readFork(conn: GitHubConnection, repository: string) {
    const raw = await storage.get(forkStorageKey(conn, repository));
    return raw ? JSON.parse(raw) as CodeFork : undefined;
  }

  async function readForksById(conn: GitHubConnection) {
    const byId = new Map<number, CodeFork>();
    for (const key of await storage.list(forkStoragePrefix(conn))) {
      const raw = await storage.get(key);
      if (!raw) continue;
      const fork = JSON.parse(raw) as CodeFork;
      if (fork.repositoryId !== undefined) byId.set(fork.repositoryId, fork);
    }
    return byId;
  }

  async function readRepositoryFork(
    conn: GitHubConnection,
    repo: GitHubRepo,
    byId?: ReadonlyMap<number, CodeFork>,
  ) {
    return await readFork(conn, repo.fullName) ??
      (byId ?? await readForksById(conn)).get(repo.id);
  }

  async function authenticatedAccount(conn: GitHubConnection, access: Access) {
    if (!conn.client.getAuthenticatedUser) {
      throw new Error("GitHub account lookup is unavailable.");
    }
    const result = await conn.client.getAuthenticatedUser();
    access.checked();
    if (!result.ok) {
      checkAuthentication(result.error);
      throw new CodeRepositoryConnectionError(
        "The connected GitHub account could not be verified.",
      );
    }
    return result.value;
  }

  function verifyForkIdentity(
    fork: CodeFork,
    destination:
      & Pick<GitHubRepo, "fullName" | "id" | "visibility">
      & {
        readonly ownerId?: number;
        readonly parentId?: number;
        readonly fork?: boolean;
      },
    currentSourceVisibility: RepoVisibility,
    allowRename = false,
  ) {
    if (
      destination.ownerId !== fork.ownerId ||
      ((!allowRename || fork.repositoryId === undefined) &&
        destination.fullName.toLowerCase() !== fork.repository.toLowerCase()) ||
      (fork.repositoryId !== undefined &&
        destination.id !== fork.repositoryId) ||
      destination.fork !== true || destination.parentId !== fork.sourceId ||
      visibilityRank[destination.visibility] <
        Math.max(
          visibilityRank[fork.sourceVisibility],
          visibilityRank[currentSourceVisibility],
        )
    ) {
      throw new CodeRepositoryConnectionError(
        "GitHub returned a fork that does not match the authorized source and visibility.",
      );
    }
  }

  async function authorizedRepository(
    conn: GitHubConnection,
    repository: string,
    access: Access,
    seen: ReadonlySet<number> = new Set(),
    inspectRepository: typeof readRepository = inspect,
  ): Promise<Awaited<ReturnType<typeof readRepository>>> {
    const destination = await inspectRepository(conn, repository, access);
    const fork = await readRepositoryFork(conn, destination.repo);
    if (!fork) return destination;
    if (seen.size >= 8 || seen.has(destination.repo.id)) {
      throw new Error("GitHub fork ancestry could not be verified.");
    }
    const source = await authorizedRepository(
      conn,
      fork.source,
      access,
      new Set([...seen, destination.repo.id]),
      inspectRepository,
    );
    if (source.repo.id !== fork.sourceId) {
      throw new CodeRepositoryConnectionError(
        "The GitHub fork source has changed.",
      );
    }
    verifyForkIdentity(fork, destination.repo, source.repo.visibility, true);
    return {
      ...destination,
      workspace: {
        ...destination.workspace,
        classification: maxClassification(
          destination.workspace.classification,
          maxClassification(
            fork.classification,
            source.workspace.classification,
          ),
        ),
      },
    };
  }

  async function verifyBranch(
    conn: GitHubConnection,
    repository: Awaited<ReturnType<typeof readRepository>>,
    branch: string,
    access: Access,
  ): Promise<string | undefined> {
    if (!conn.client.getBranch) return;
    const [owner, name] = repository.repo.fullName.split("/");
    const result = await conn.client.getBranch(owner, name, branch);
    access.checked();
    if (!result.ok) {
      checkAuthentication(result.error);
      throw new RepositoryUnavailable(result.error.status);
    }
    if (
      result.value.repositoryId !== repository.repo.id ||
      result.value.name !== branch ||
      result.value.classification !==
        classificationOf(repository.repo)
    ) throw new Error("GitHub repository branch identity changed.");
    return result.value.sha;
  }

  type BranchModelInventory = {
    readonly models: readonly string[];
    readonly modelStatus: { readonly provider: string; readonly model: string };
  };
  type BranchModels = (classification: ClassificationLevel) => BranchModelInventory;

  async function pagedBranches(
    conn: GitHubConnection,
    repository: string,
    page: number,
    search: string,
    access: Access,
    modelsFor?: BranchModels,
  ) {
    const current = await authorizedRepository(
      conn,
      repository,
      access,
      new Set(),
      readRepository,
    );
    const [owner, name] = current.repo.fullName.split("/");
    const perPage = 100;
    const result = await conn.client.listBranches(owner, name, {
      perPage,
      page,
    });
    access.checked();
    if (!result.ok) {
      checkAuthentication(result.error);
      throw new CodeRepositoryConnectionError(
        "GitHub branches could not be loaded.",
      );
    }
    await verifyBranchPage(conn, current.repo, result.value, access);
    const matches = (name: string) =>
      name.toLowerCase().includes(search.toLowerCase());
    const names = new Set(
      result.value.map((branch) => branch.name).filter((name) =>
        codeBranchName(name) && matches(name)
      ),
    );
    const full = result.value.length === perPage;
    if (page === 1 && result.value.length > 0) {
      if (matches(current.defaultBranch)) names.add(current.defaultBranch);
      if (full && matches("main") && !names.has("main")) {
        try {
          if (await verifyBranch(conn, current, "main", access)) {
            names.add("main");
          }
        } catch (error) {
          if (
            !(error instanceof RepositoryUnavailable) || error.status !== 404
          ) throw error;
        }
      }
    }
    let modelInventory: BranchModelInventory | undefined;
    if (modelsFor) {
      const latest = await authorizedRepository(conn, repository, access, new Set(), readRepository);
      if (latest.repo.id !== current.repo.id ||
        latest.workspace.classification !== current.workspace.classification) {
        throw new Error("GitHub repository branch identity changed.");
      }
      access.checked();
      modelInventory = modelsFor(latest.workspace.classification);
    }
    return {
      repository: current.repo.fullName,
      defaultBranch: page === 1 && result.value.length === 0
        ? ""
        : current.defaultBranch,
      branches: [...names].sort((left, right) =>
        Number(right === current.defaultBranch) -
          Number(left === current.defaultBranch) ||
        left.localeCompare(right)
      ),
      ...(full && page < Number.MAX_SAFE_INTEGER && { nextPage: page + 1 }),
      ...modelInventory,
    };
  }

  async function forkStatus(
    conn: GitHubConnection,
    fork: CodeFork,
    access: Access,
    branch = fork.branch,
  ) {
    const source = await authorizedRepository(conn, fork.source, access);
    if (source.repo.id !== fork.sourceId) {
      throw new CodeRepositoryConnectionError(
        "The GitHub fork source has changed.",
      );
    }
    const pending = {
      repository: fork.repository,
      branch,
      classification: maxClassification(
        fork.classification,
        source.workspace.classification,
      ),
      status: "pending" as const,
    };
    let destination: Awaited<ReturnType<typeof inspect>>;
    try {
      destination = await inspect(conn, fork.repository, access);
    } catch (error) {
      if (
        error instanceof RepositoryUnavailable &&
        [404, 409].includes(error.status)
      ) return pending;
      throw error;
    }
    verifyForkIdentity(fork, destination.repo, source.repo.visibility);
    if (!destination.hasBranches) return pending;
    try {
      if (!await verifyBranch(conn, destination, branch, access)) {
        throw new Error("The destination branch cannot be verified.");
      }
    } catch (error) {
      if (error instanceof RepositoryUnavailable) {
        if (error.status === 404) {
          if (fork.ready || Date.now() - fork.requestedAt >= retryForkAfterMs) {
            throw new CodeRepositoryConnectionError(
              `The GitHub fork does not have the selected branch (${branch}).`,
            );
          }
          return pending;
        }
        if (error.status === 409) return pending;
      }
      throw error;
    }
    if (!fork.ready) {
      await storage.set(
        forkStorageKey(conn, fork.repository),
        JSON.stringify({
          ...fork,
          repositoryId: destination.repo.id,
          ready: true,
        }),
      );
    }
    return {
      repository: destination.repo.fullName,
      branch,
      classification: maxClassification(
        pending.classification,
        destination.workspace.classification,
      ),
      status: "ready" as const,
    };
  }

  async function verify(
    saved: CodeWorkspace,
    conn: GitHubConnection,
    access: Access,
  ) {
    const current = await authorizedRepository(conn, saved.repository, access);
    const latest = current.workspace;
    if (
      saved.repositoryId !== latest.repositoryId ||
      saved.origin !== latest.origin ||
      // Earlier versions kept public checkouts at the GitHub connection level.
      // Reopen them at their stored level, while checking fresh access and identity.
      (saved.visibility !== undefined && saved.visibility !== current.repo.visibility) ||
      (saved.classification !== latest.classification &&
        (saved.visibility !== undefined || current.repo.visibility !== "public" ||
          !canFlowTo(latest.classification, saved.classification)))
    ) throw new Error("GitHub repository access or classification changed.");
    return current;
  }

  async function read(project: string): Promise<CodeWorkspace | undefined> {
    const raw = await storage.get(workspaceKey + project);
    if (!raw) return;
    const saved = JSON.parse(raw) as CodeWorkspace;
    if (
      saved.project !== project || saved.worktree !== "main" ||
      !repositorySlug(saved.repository) ||
      !parseClassification(saved.classification).ok
    ) throw new Error("Invalid stored Code workspace.");
    return saved;
  }

  async function authorizeRepository(project: string, access: Access) {
    const saved = await read(project);
    if (!saved) return;
    await verify(saved, await connection(access), access);
    return saved;
  }

  async function authorizeCheckout(saved: CodeWorkspace, tree: string, access: Access) {
    access.checked();
    if (tree !== "main") {
      const root = join(await codingWorkspaceBase(baseDir), saved.project);
      const classification = saved.classification.toLowerCase();
      const main = join(root, "main", classification, "repo");
      const repo = join(root, tree, classification, "repo");
      if (!await managedProjectWorktree(main, repo)) return;
    }
    access.checked();
    return saved;
  }

  return {
    /** Share fresh repository evidence across linked checkouts in one catalog request. */
    catalogAuthorization(access: Access) {
      const verified = new Map<string, ReturnType<typeof authorizeRepository>>();
      return async (project: string, tree: string) => {
        if (!workspaceId.test(project) || !codingNamePattern.test(tree)) return;
        access.checked();
        let pending = verified.get(project);
        if (!pending) {
          pending = authorizeRepository(project, access);
          verified.set(project, pending);
        }
        const saved = await pending;
        return saved ? await authorizeCheckout(saved, tree, access) : undefined;
      };
    },
    async repositories(access: Access) {
      const conn = await connection(access);
      const forksById = await readForksById(conn);
      const repositories = new Map<
        string,
        {
          name: string;
          classification: ClassificationLevel;
          defaultBranch?: string;
        }
      >();
      const perPage = 100;
      for (let page = 1;; page++) {
        const result = await conn.client.listRepos({ page, perPage });
        access.checked();
        if (!result.ok) {
          checkAuthentication(result.error);
          throw new Error("GitHub repository list is unavailable.");
        }
        let added = false;
        for (const repo of result.value) {
          const current = classificationOf(repo);
          const inherited = await readRepositoryFork(conn, repo, forksById);
          const classification = inherited
            ? maxClassification(current, inherited.classification)
            : current;
          const lookup = repo.fullName.toLowerCase();
          added ||= !repositories.has(lookup);
          repositories.set(lookup, {
            name: repo.fullName,
            classification,
            ...(codeBranchName(repo.defaultBranch) &&
              { defaultBranch: repo.defaultBranch }),
          });
        }
        if (result.value.length < perPage || !added) break;
      }
      return [...repositories.values()];
    },
    async search(query: unknown, access: Access) {
      if (typeof query !== "string" || query.length > 144) {
        throw new CodeRepositoryConnectionError(
          "Enter a repository name to search GitHub.",
        );
      }
      const text = query.trim();
      if (text.length < 3) return [];
      const parts = text.split("/");
      const owner = parts.length === 2 ? parts[0] : undefined;
      const term = parts.at(-1) ?? "";
      if (
        parts.length > 2 ||
        (owner !== undefined && !/^[a-z\d][a-z\d_-]{0,38}$/i.test(owner)) ||
        !/^[a-z\d_.-]{1,100}$/i.test(term)
      ) {
        throw new CodeRepositoryConnectionError(
          "Search using a repository name or owner/repository.",
        );
      }
      const conn = await connection(access);
      if (!conn.client.searchRepositories) {
        throw new Error("GitHub repository search is unavailable.");
      }
      const found = await conn.client.searchRepositories(
        `${term} in:name${owner ? " user:" + owner : ""}`,
        { perPage: searchLimit },
      );
      access.checked();
      if (!found.ok) {
        checkAuthentication(found.error);
        throw new CodeRepositoryConnectionError(
          "GitHub repository search is unavailable.",
        );
      }
      const matches = new Map<
        string,
        {
          name: string;
          classification: ClassificationLevel;
          visibility: RepoVisibility;
          defaultBranch?: string;
        }
      >();
      const forksById = await readForksById(conn);
      for (const repo of found.value.slice(0, searchLimit)) {
        if (!repositorySlug(repo.fullName)) continue;
        const [matchedOwner, matchedName] = repo.fullName.toLowerCase().split(
          "/",
        );
        if (
          (owner && matchedOwner !== owner.toLowerCase()) ||
          !matchedName.includes(term.toLowerCase())
        ) continue;
        const classification = classificationOf(repo);
        const inherited = await readRepositoryFork(conn, repo, forksById);
        matches.set(repo.fullName.toLowerCase(), {
          name: repo.fullName,
          visibility: repo.visibility,
          ...(codeBranchName(repo.defaultBranch) &&
            { defaultBranch: repo.defaultBranch }),
          classification: inherited
            ? maxClassification(classification, inherited.classification)
            : classification,
        });
      }
      access.checked();
      return [...matches.values()];
    },
    async branches(
      repository: unknown,
      query: unknown,
      access: Access,
      page?: unknown,
      modelsFor?: BranchModels,
    ) {
      if (!repositorySlug(repository)) {
        throw new CodeRepositoryConnectionError("Choose a GitHub repository.");
      }
      if (
        query !== undefined &&
        (typeof query !== "string" || query.length > 255 ||
          /[\p{Cc}\p{Cf}]/u.test(query))
      ) throw new CodeRepositoryConnectionError("Enter a valid branch search.");
      const search = typeof query === "string" ? query.trim() : "";
      if (
        page !== undefined &&
        (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1)
      ) {
        throw new CodeRepositoryConnectionError("Choose a valid branch page.");
      }
      const conn = await connection(access);
      if (page !== undefined) {
        return await pagedBranches(conn, repository, page, search, access, modelsFor);
      }
      const current = await authorizedRepository(conn, repository, access);
      const [owner, name] = current.repo.fullName.split("/");
      const classification = classificationOf(current.repo);
      const names = new Set<string>();
      const seen = new Set<string>();
      for (let page = 1;; page++) {
        const result = await conn.client.listBranches(owner, name, {
          perPage: 100,
          page,
        });
        access.checked();
        if (!result.ok) {
          checkAuthentication(result.error);
          throw new CodeRepositoryConnectionError(
            "GitHub branches could not be loaded.",
          );
        }
        if (
          (result.value.repositoryId !== undefined &&
            result.value.repositoryId !== current.repo.id) ||
          result.value.some((branch) =>
            branch.classification !==
              classification
          )
        ) throw new Error("GitHub repository branch identity changed.");
        let added = false;
        for (const branch of result.value) {
          if (!seen.has(branch.name)) {
            seen.add(branch.name);
            added = true;
          }
          if (
            codeBranchName(branch.name) &&
            branch.name.toLowerCase().includes(search.toLowerCase())
          ) {
            names.add(branch.name);
          }
        }
        if (result.value.length < 100 || !added) break;
      }
      for (
        const candidate of new Set([current.defaultBranch, "main", search])
      ) {
        if (
          !codeBranchName(candidate) || names.has(candidate) ||
          !candidate.toLowerCase().includes(search.toLowerCase())
        ) continue;
        try {
          if (await verifyBranch(conn, current, candidate, access)) {
            names.add(candidate);
          }
        } catch (error) {
          if (
            !(error instanceof RepositoryUnavailable) || error.status !== 404
          ) throw error;
        }
      }
      const stillCurrent = await authorizedRepository(conn, repository, access);
      if (
        stillCurrent.repo.id !== current.repo.id ||
        stillCurrent.defaultBranch !== current.defaultBranch ||
        stillCurrent.workspace.classification !==
          current.workspace.classification
      ) throw new Error("GitHub repository branch identity changed.");
      const branches = [...names].sort((left, right) =>
        Number(right === current.defaultBranch) -
          Number(left === current.defaultBranch) || left.localeCompare(right)
      );
      access.checked();
      return {
        repository: current.repo.fullName,
        defaultBranch: current.defaultBranch,
        branches,
        ...modelsFor?.(stillCurrent.workspace.classification),
      };
    },
    async fork(repository: unknown, access: Access, selectedBranch?: unknown) {
      if (!repositorySlug(repository)) {
        throw new CodeRepositoryConnectionError(
          "Choose a GitHub repository to fork.",
        );
      }
      const conn = await connection(access);
      if (!conn.client.forkRepository) {
        throw new Error("Creating GitHub forks is unavailable.");
      }
      const source = await authorizedRepository(conn, repository, access);
      const branch = selectedBranch ?? source.defaultBranch;
      if (
        !codeBranchName(branch) ||
        !await verifyBranch(conn, source, branch, access)
      ) {
        throw new CodeRepositoryConnectionError(
          "The source branch could not be verified.",
        );
      }
      if (source.repo.allowForking === false) {
        throw new CodeRepositoryConnectionError(
          "The source repository does not allow forks.",
        );
      }
      const account = await authenticatedAccount(conn, access);
      const [owner, name] = source.repo.fullName.split("/");
      const target = account.login + "/" + name;
      if (target.toLowerCase() === source.repo.fullName.toLowerCase()) {
        throw new CodeRepositoryConnectionError(
          "This repository is already in the connected GitHub account.",
        );
      }
      const key = forkStorageKey(conn, target);
      return await navigator.locks.request(key, async () => {
        access.checked();
        const existing = await readFork(conn, target);
        if (existing) {
          if (
            existing.sourceId !== source.repo.id ||
            existing.ownerId !== account.id
          ) {
            throw new CodeRepositoryConnectionError(
              "This fork name is already reserved for a different GitHub repository.",
            );
          }
          const status = await forkStatus(conn, existing, access, branch);
          if (
            status.status === "ready" || existing.repositoryId !== undefined ||
            Date.now() - existing.requestedAt < retryForkAfterMs
          ) return status;
        }
        const destination = await conn.client.getRepo(account.login, name);
        access.checked();
        let fork: CodeFork = {
          ownerId: account.id,
          repository: target,
          source: source.repo.fullName,
          sourceId: source.repo.id,
          sourceVisibility: existing &&
              visibilityRank[existing.sourceVisibility] >
                visibilityRank[source.repo.visibility]
            ? existing.sourceVisibility
            : source.repo.visibility,
          branch,
          classification: maxClassification(
            existing?.classification ?? source.workspace.classification,
            source.workspace.classification,
          ),
          requestedAt: Date.now(),
        };
        if (destination.ok) {
          verifyForkIdentity(fork, destination.value, source.repo.visibility);
          fork = { ...fork, repositoryId: destination.value.id, ready: true };
          await storage.set(key, JSON.stringify(fork));
          return await forkStatus(conn, fork, access);
        }
        if (destination.error.status !== 404) {
          checkAuthentication(destination.error);
          throw new CodeRepositoryConnectionError(
            "The fork destination could not be verified.",
          );
        }
        await storage.set(key, JSON.stringify(fork));
        access.checked();
        const created = await conn.client.forkRepository!(owner, name);
        if (!created.ok) {
          // A network failure can leave GitHub processing the fork. Keep the
          // intent so a retry checks readiness without sending a second POST.
          if ([400, 401, 403, 404, 422, 429].includes(created.error.status)) {
            await storage.delete(key);
          }
          access.checked();
          checkAuthentication(created.error);
          throw new CodeRepositoryConnectionError(
            "GitHub could not create the fork. Check the account and repository’s forking permissions.",
          );
        }
        const value = created.value;
        if (
          value.ownerId !== fork.ownerId ||
          value.fullName.toLowerCase() !== target.toLowerCase() ||
          visibilityRank[value.visibility] <
            visibilityRank[fork.sourceVisibility]
        ) throw new Error("GitHub returned an unexpected fork destination.");
        fork = { ...fork, repositoryId: value.id };
        await storage.set(key, JSON.stringify(fork));
        access.checked();
        return await forkStatus(conn, fork, access);
      });
    },
    async forkStatus(
      repository: unknown,
      access: Access,
      selectedBranch?: unknown,
    ) {
      if (!repositorySlug(repository)) {
        throw new CodeRepositoryConnectionError(
          "Choose the destination GitHub fork.",
        );
      }
      const conn = await connection(access);
      return await navigator.locks.request(
        forkStorageKey(conn, repository),
        async () => {
          access.checked();
          const fork = await readFork(conn, repository);
          if (
            !fork ||
            (await authenticatedAccount(conn, access)).id !== fork.ownerId
          ) {
            throw new CodeRepositoryConnectionError(
              "The GitHub fork is unavailable.",
            );
          }
          const branch = selectedBranch ?? fork.branch;
          if (!codeBranchName(branch)) {
            throw new CodeRepositoryConnectionError("Choose a valid branch.");
          }
          return await forkStatus(conn, fork, access, branch);
        },
      );
    },
    async start(repository: unknown, access: Access, selectedBranch?: unknown) {
      if (!repositorySlug(repository)) {
        throw new Error("Choose a GitHub repository.");
      }
      const conn = await connection(access);
      const selected = await authorizedRepository(conn, repository, access);
      const branch = selectedBranch ?? selected.defaultBranch;
      if (!codeBranchName(branch)) {
        throw new CodeRepositoryConnectionError("Choose a valid branch.");
      }
      if (selectedBranch !== undefined && !conn.client.getBranch) {
        throw new CodeRepositoryConnectionError(
          "The requested branch could not be verified.",
        );
      }
      const sha = await verifyBranch(conn, selected, branch, access);
      const details = selected.workspace;
      const project = "code-" + crypto.randomUUID();
      const worktree = "main";
      const root = await codingWorkspaceBase(baseDir);
      const workspaceDir = join(root, project);
      access.checked();
      await Deno.mkdir(workspaceDir, { mode: 0o700 });
      let saved = false;
      try {
        const workspace = await createWorkspace({
          basePath: workspaceDir,
          agentId: worktree,
        });
        const parent = join(
          workspace.path,
          details.classification.toLowerCase(),
        );
        if (await Deno.realPath(parent) !== parent) {
          throw new Error("The coding workspace path is invalid.");
        }
        const checkout = join(parent, "repo");
        access.checked();
        const timeout = AbortSignal.timeout(120_000);
        const clonedSha = await clone(
          details.origin,
          conn.token,
          checkout,
          branch,
          access.signal ? AbortSignal.any([access.signal, timeout]) : timeout,
        );
        access.checked();
        if (await Deno.realPath(checkout) !== checkout) {
          throw new Error("The GitHub checkout is invalid.");
        }
        const value: CodeWorkspace = {
          project,
          worktree,
          ...details,
          ...(selectedBranch !== undefined && { branch }),
        };
        const latestConnection = await connection(access);
        const latest = await verify(value, latestConnection, access);
        const latestSha = await verifyBranch(
          latestConnection,
          latest,
          branch,
          access,
        );
        if (
          (selectedBranch === undefined && latest.defaultBranch !== branch) ||
          sha !== latestSha || (sha !== undefined && clonedSha !== sha)
        ) {
          throw new CodeRepositoryConnectionError(
            "The GitHub branch changed during checkout. Try again.",
          );
        }
        const key = workspaceKey + project;
        try {
          await storage.set(key, JSON.stringify(value));
          access.checked();
          saved = true;
          return workspaceSummary(value);
        } catch (error) {
          await storage.delete(key);
          throw error;
        }
      } finally {
        if (!saved) await Deno.remove(workspaceDir, { recursive: true });
      }
    },
    async workspaces(access: Access) {
      const workspaces: ReturnType<typeof workspaceSummary>[] = [];
      const keys = await storage.list(workspaceKey);
      access.checked();
      if (!keys.length) return workspaces;
      const conn = await connection(access);
      const root = await codingWorkspaceBase(baseDir);
      for (const key of keys) {
        const project = key.slice(workspaceKey.length);
        if (!workspaceId.test(project)) continue;
        try {
          const workspace = await read(project);
          if (!workspace) continue;
          await verify(workspace, conn, access);
          const path = join(
            root,
            project,
            workspace.worktree,
            workspace.classification.toLowerCase(),
            "repo",
          );
          if (await Deno.realPath(path) === path) {
            workspaces.push(workspaceSummary(workspace));
          }
        } catch (error) {
          access.checked();
          if (error instanceof CodeRepositoryConnectionError) throw error;
        }
      }
      return workspaces;
    },
    async withBranchCheckout<T>(
      project: string,
      branch: string,
      access: Access,
      use: (checkout: string) => Promise<T>,
    ) {
      if (!workspaceId.test(project) || !codeBranchName(branch)) {
        throw Error("Choose a valid Code branch.");
      }
      const saved = await read(project);
      if (!saved) throw Error("The Code repository is unavailable.");
      const conn = await connection(access);
      const selected = await verify(saved, conn, access);
      if (!conn.client.getBranch) {
        throw Error("The Code branch cannot be verified.");
      }
      const expected = await verifyBranch(conn, selected, branch, access);
      const root = await codingWorkspaceBase(baseDir);
      const staging = await Deno.makeTempDir({ dir: root, prefix: ".branch-" });
      try {
        const checkout = join(staging, "repo");
        const timeout = AbortSignal.timeout(120_000);
        const actual = await clone(
          saved.origin,
          conn.token,
          checkout,
          branch,
          access.signal ? AbortSignal.any([access.signal, timeout]) : timeout,
        );
        const latestConnection = await connection(access);
        const latest = await verify(saved, latestConnection, access);
        const latestSha = await verifyBranch(
          latestConnection,
          latest,
          branch,
          access,
        );
        if (
          !expected || expected !== actual || expected !== latestSha ||
          await Deno.realPath(checkout) !== checkout
        ) {
          throw Error("The Code branch changed during checkout.");
        }
        access.checked();
        return await use(checkout);
      } finally {
        await Deno.remove(staging, { recursive: true });
      }
    },
    async authorize(project: string, tree: string, access: Access) {
      if (!workspaceId.test(project) || !codingNamePattern.test(tree)) return;
      const saved = await authorizeRepository(project, access);
      return saved ? await authorizeCheckout(saved, tree, access) : undefined;
    },
  };
}

export type CodeRepositories = ReturnType<typeof createCodeRepositories>;
