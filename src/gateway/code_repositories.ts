/** Owner-selected GitHub repositories and persistent Code checkouts. @module */

import { codeBranchName, repositorySlug } from "../core/coding_git_ref.ts";
import { dirname, join } from "@std/path";
import { createLogger } from "../core/logger/mod.ts";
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
import { type GitHubClient, visibilityToClassification } from "../integrations/github/client.ts";
import type {
  GitHubClassificationConfig,
  GitHubBranch,
  GitHubError,
  GitHubRepo,
  GitHubRepoDetail,
  GitHubRepositoryPage,
  RepoVisibility,
} from "../integrations/github/types.ts";

import { managedProjectWorktree } from "./project_worktrees.ts";
import { codingNamePattern, isCodingPath } from "../core/coding_config.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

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

interface CheckoutBinding {
  readonly volume: number | null;
  readonly directory: number | null;
  readonly gitDirectory: number | null;
}

interface LocalGitHubPolicy {
  readonly enabled: boolean;
  readonly apiBase?: string;
  readonly classificationConfig?: GitHubClassificationConfig;
}

interface CodeWorkspace {
  readonly project: string;
  readonly worktree: "main";
  readonly repository: string;
  readonly classification: ClassificationLevel;
  readonly repositoryId: number;
  readonly visibility?: RepoVisibility;
  readonly checkout?: CheckoutBinding;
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

export class CodeRepositoryConnectionError extends Error {}
export class CodeRepositoryRateLimitError extends CodeRepositoryConnectionError {
  constructor(message: string, readonly retryAt: number) { super(message); }
}
const log = createLogger("code-repositories");
class RepositoryUnavailable extends CodeRepositoryConnectionError {
  constructor(readonly status: number, stage = "read this repository") {
    super(status ? `GitHub could not ${stage} (HTTP ${status}).` : `GitHub could not ${stage}. Check the network connection.`);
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


function checkAuthentication(error: GitHubError, operation = "verify repository access"): void {
  log.warn("GitHub Code request failed", {
    operation, status: error.status, remaining: error.rateLimitRemaining, reset: error.rateLimitReset,
  });
  if (error.status === 429 || error.status === 403 &&
    (error.rateLimitRemaining === 0 || /rate limit/i.test(error.message))) {
    const reset = Number(error.rateLimitReset) * 1000;
    const retryAt = error.retryAfter !== undefined && error.retryAfter > 0
      ? Date.now() + error.retryAfter * 1000
      : error.rateLimitRemaining === 0 && Number.isFinite(new Date(reset).getTime())
      ? reset
      : Date.now() + 60_000;
    throw new CodeRepositoryRateLimitError(
      `GitHub rate-limited the request to ${operation}. Retry after ${new Date(retryAt).toISOString()}.`,
      retryAt,
    );
  }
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

/** Git receives the credential only in its isolated HTTPS transport environment. */
async function githubGit(
  origin: string,
  token: string,
  cwd: string,
  args: string[],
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
          error: "Unapproved GitHub transport destination.",
        }),
    authorized,
  );
  if (!proxy.ok) throw new CodeRepositoryConnectionError("GitHub checkout transport is unavailable.");
  try {
    return await new Deno.Command("git", {
      cwd,
      args: [
        "-c", "core.hooksPath=/dev/null",
        "-c", "core.fsmonitor=false",
        "-c", "credential.helper=",
        "-c", "http.followRedirects=false",
        "-c", "http.proxy=" + proxy.value.url,
        ...args,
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
      stdout: "piped",
      stderr: "piped",
      signal,
    }).output();
  } finally {
    await proxy.value.close();
  }
}

async function cloneCheckout(
  origin: string,
  token: string,
  target: string,
  defaultBranch: string,
  signal?: AbortSignal,
) {
  const result = await githubGit(origin, token, dirname(target), [
    "clone", "--single-branch", "--no-tags", "--branch", defaultBranch, "--", origin, target,
  ], signal);
  if (!result.success) {
    log.warn("GitHub clone failed", {operation: "cloneCheckout", exitCode: result.code});
    throw new CodeRepositoryConnectionError("Git could not clone the selected GitHub branch.");
  }
  const head = await Deno.readTextFile(join(target, ".git", "HEAD"));
  if (head.trimEnd() !== "ref: refs/heads/" + defaultBranch) {
    throw new CodeRepositoryConnectionError(
      "GitHub checkout did not resolve to the requested branch.",
    );
  }
  const commit = await new Deno.Command("git", {
    cwd: target,
    args: ["rev-parse", "--verify", "HEAD"],
    clearEnv: true,
    env: { PATH: Deno.env.get("PATH") ?? "", GIT_CONFIG_NOSYSTEM: "1" },
    stdout: "piped",
    stderr: "null",
    signal,
  }).output();
  if (!commit.success) {
    throw new CodeRepositoryConnectionError("GitHub checkout commit is unavailable.");
  }
  return new TextDecoder().decode(commit.stdout).trim();
}

const gitCommitId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type CheckoutGit = (args: string[], cwd: string, signal?: AbortSignal, limit?: number) => Promise<string>;
type GitPush = typeof githubGit;

/** Publish a fixed commit through a repository without local remotes, config, or hooks. */
async function pushCheckout(
  transport: GitPush,
  origin: string,
  token: string,
  objects: string,
  commit: string,
  ref: string,
  git: CheckoutGit,
  access: Access,
) {
  if (await Deno.realPath(objects) !== objects || /[\r\n]/.test(objects)) {
    throw new CodeRepositoryConnectionError("The Code checkout objects are unavailable.");
  }
  const directory = await Deno.makeTempDir({ prefix: "triggerfish-code-push-" });
  try {
    await git([
      "init", "--bare", "--template=",
      ...(commit.length === 64 ? ["--object-format=sha256"] : []),
    ], directory, access.signal);
    await Deno.writeTextFile(join(directory, "objects", "info", "alternates"), objects + "\n");
    access.checked();
    const result = await transport(origin, token, directory, [
      "push", "--porcelain", "--no-verify", "--no-follow-tags", "--recurse-submodules=no",
      "--", origin, commit + ":" + ref,
    ], access.signal);
    if (result.success) return;
    const detail = new TextDecoder().decode(result.stdout) + new TextDecoder().decode(result.stderr);
    if (/non-fast-forward|fetch first/i.test(detail)) {
      throw new CodeRepositoryConnectionError("The destination branch has newer or different commits. Choose another branch or reconcile it before pushing.");
    }
    if (/protected branch|repository rule|GH006|GH013/i.test(detail)) {
      throw new CodeRepositoryConnectionError("GitHub blocked a direct push to this branch. Choose another branch.");
    }
    throw new CodeRepositoryConnectionError("GitHub rejected the push. Check the connection’s write access and the destination branch.");
  } finally {
    await Deno.remove(directory, { recursive: true });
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
  localPolicy: () => LocalGitHubPolicy = () => ({ enabled: true }),
  localCredential?: () => Promise<string | undefined>,
  pushTransport: GitPush = githubGit,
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

  type CatalogEntry = {
    id: number; name: string; visibility: RepoVisibility; classification: ClassificationLevel; defaultBranch?: string;
  };
  type Catalog = { identity: string; entries: CatalogEntry[]; revision?: string };
  const catalogKey = "coding-github-repository-catalog";
  async function catalogIdentity(token: string, base?: string) {
    const scope = JSON.stringify([apiLocation(base).href, token]);
    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
    return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
  }
  const summary = ({name, classification, defaultBranch}: CatalogEntry) => ({
    name, classification, ...(defaultBranch && { defaultBranch }),
  });
  async function amendCatalog(conn: GitHubConnection, retain: (entry: CatalogEntry) => boolean, deny: boolean) {
    const identity = await catalogIdentity(conn.token, conn.apiBase);
    await navigator.locks.request(catalogKey, async () => {
      const raw = await storage.get(catalogKey);
      const catalog: Catalog = raw ? JSON.parse(raw) : { identity, entries: [] };
      if (catalog.identity !== identity) return;
      const entries = catalog.entries.filter(retain);
      if (!deny && entries.length === catalog.entries.length) return;
      // Record a denial even for an empty catalog to fence racing refreshes.
      await storage.set(catalogKey, JSON.stringify({ identity, entries, revision: crypto.randomUUID() }));
    });
  }
  async function forgetDeniedCatalog(conn: GitHubConnection, error: GitHubError, slug?: string) {
    if (error.status !== 401 && error.status !== 404 &&
      !(error.status === 403 && error.rateLimitRemaining !== 0 && !/rate limit/i.test(error.message))) return;
    await amendCatalog(conn, entry => error.status !== 401 && !!slug && entry.name.toLowerCase() !== slug.toLowerCase(), true);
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
      await forgetDeniedCatalog(conn, result.error, repository);
      checkAuthentication(result.error, "read repository metadata");
      throw new RepositoryUnavailable(result.error.status, "read repository metadata");
    }
    const repo = result.value;
    const classification = classificationOf(repo);
    // A confirmed transfer, replacement or visibility change immediately withdraws
    // the prior name until the next complete inventory; it never adds a new grant.
    await amendCatalog(conn, entry => entry.name.toLowerCase() !== repository.toLowerCase() && entry.id !== repo.id ||
      entry.name === repo.fullName && entry.id === repo.id && entry.visibility === repo.visibility, false);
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
      if (!current.ok) checkAuthentication(current.error, "verify repository metadata after listing branches");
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
      await forgetDeniedCatalog(conn, contents.error, repository);
      checkAuthentication(contents.error, "list repository branches");
      throw new RepositoryUnavailable(contents.error.status, "list repository branches");
    }
    await verifyBranchPage(conn, current.repo, contents.value, access);
    return {
      ...current,
      hasBranches: contents.value.length > 0,
    };
  }

  type GitHubLocation = Pick<GitHubConnection, "apiBase">;
  const forkStoragePrefix = (conn: GitHubLocation) =>
    forkKey + apiLocation(conn.apiBase).href.replace(/\/+$/, "") + ":";
  const forkStorageKey = (conn: GitHubLocation, repository: string) =>
    forkStoragePrefix(conn) + repository.toLowerCase();

  async function readFork(conn: GitHubLocation, repository: string) {
    const raw = await storage.get(forkStorageKey(conn, repository));
    return raw ? JSON.parse(raw) as CodeFork : undefined;
  }

  async function readForksById(conn: GitHubLocation) {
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
    conn: GitHubLocation,
    repo: Pick<GitHubRepo, "id" | "fullName">,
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
      if (result.error.status === 401) await forgetDeniedCatalog(conn, result.error);
      checkAuthentication(result.error, "verify the connected account");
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
      if (result.error.status !== 404) await forgetDeniedCatalog(conn, result.error, repository.repo.fullName);
      checkAuthentication(result.error, "verify the selected branch");
      throw new RepositoryUnavailable(result.error.status, "verify the selected branch");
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
      await forgetDeniedCatalog(conn, result.error, repository);
      checkAuthentication(result.error, "list repository branches");
      throw new RepositoryUnavailable(result.error.status, "list repository branches");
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

  async function checkoutBinding(main: string): Promise<CheckoutBinding | undefined> {
    if (!await managedProjectWorktree(main, main)) return;
    const directory = await Deno.stat(main);
    const gitDirectory = await Deno.stat(join(main, ".git"));
    return { volume: directory.dev, directory: directory.ino, gitDirectory: gitDirectory.ino };
  }

  async function localRepositoryFloor(policy: LocalGitHubPolicy, name: string, id: number,
    visibility: RepoVisibility, forks: ReadonlyMap<number, CodeFork>) {
    let floor = visibilityToClassification(visibility, name, policy.classificationConfig);
    let repo = { fullName: name, id };
    const ancestors = new Set<number>();
    for (;;) {
      const fork = await readRepositoryFork(policy, repo, forks);
      if (!fork) break;
      if (ancestors.size >= 8 || ancestors.has(repo.id) ||
        fork.repositoryId !== undefined && fork.repositoryId !== repo.id ||
        !parseClassification(fork.classification).ok || !repositorySlug(fork.source) ||
        !Number.isSafeInteger(fork.sourceId) || fork.sourceId <= 0 ||
        !Object.hasOwn(visibilityRank, fork.sourceVisibility)) return;
      ancestors.add(repo.id);
      const source = visibilityToClassification(fork.sourceVisibility, fork.source, policy.classificationConfig);
      floor = maxClassification(floor, maxClassification(source, fork.classification));
      repo = { fullName: fork.source, id: fork.sourceId };
    }
    return floor;
  }

  async function authorizeRepository(project: string, access: Access) {
    access.checked();
    const policy = localPolicy();
    if (!policy.enabled) return;
    const saved = await read(project);
    if (!saved || !Number.isSafeInteger(saved.repositoryId) || saved.repositoryId <= 0 ||
      saved.branch !== undefined && !codeBranchName(saved.branch) ||
      saved.visibility !== undefined && !Object.hasOwn(visibilityRank, saved.visibility)) return;
    trustedCloneUrl(policy.apiBase, saved.repository, saved.origin);
    // A legacy binding may have retained a higher connection floor. Its saved
    // partition remains authoritative and may never fall below today's local policy.
    const floor = await localRepositoryFloor(policy, saved.repository, saved.repositoryId, saved.visibility ?? "public", await readForksById(policy));
    if (!floor || (saved.visibility === undefined ? !canFlowTo(floor, saved.classification) : floor !== saved.classification)) return;
    const root = await codingWorkspaceBase(baseDir);
    const main = join(root, project, "main", saved.classification.toLowerCase(), "repo");
    const binding = await checkoutBinding(main);
    if (!binding || saved.checkout && (saved.checkout.volume !== binding.volume ||
      saved.checkout.directory !== binding.directory || saved.checkout.gitDirectory !== binding.gitDirectory)) return;
    const file = join(main, ".git", "config");
    if (await Deno.realPath(file).catch(() => undefined) !== file || !(await Deno.lstat(file)).isFile) return;
    // Read only the primary checkout’s origin configuration, with includes, URL rewrites
    // and global Git configuration disabled. This command has no network operation.
    const origin = await new Deno.Command("git", {
      args: ["config", "--no-includes", "--file", file, "--get-all", "remote.origin.url"],
      cwd: main, clearEnv: true, env: { PATH: Deno.env.get("PATH") ?? "", GIT_CONFIG_NOSYSTEM: "1" },
      stdout: "piped", stderr: "null", signal: access.signal,
    }).output();
    if (!origin.success || new TextDecoder().decode(origin.stdout).trimEnd() !== saved.origin) return;
    access.checked();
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

  async function cachedInventory(access: Access) {
    access.checked();
    const policy = localPolicy();
    const policyStamp = JSON.stringify(policy);
    if (!policy.enabled) return [];
    const token = localCredential ? await localCredential() : (await resolveConnection(access.signal))?.token;
    if (!token) return [];
    const identity = await catalogIdentity(token, policy.apiBase);
    const raw = await storage.get(catalogKey);
    if (!raw) return [];
    const catalog = JSON.parse(raw) as Catalog;
    if (catalog.identity !== identity || !Array.isArray(catalog.entries)) return [];
    const forks = await readForksById(policy);
    const visible = [];
    for (const entry of catalog.entries) {
      if (!repositorySlug(entry.name) || !Number.isSafeInteger(entry.id) || entry.id <= 0 ||
        !Object.hasOwn(visibilityRank, entry.visibility) || !parseClassification(entry.classification).ok ||
        entry.defaultBranch !== undefined && !codeBranchName(entry.defaultBranch)) continue;
      const floor = await localRepositoryFloor(policy, entry.name, entry.id, entry.visibility, forks);
      if (floor === entry.classification) visible.push(summary(entry));
    }
    if (await storage.get(catalogKey) !== raw || JSON.stringify(localPolicy()) !== policyStamp ||
      localCredential && await localCredential() !== token) return [];
    access.checked();
    return visible;
  }

  async function preparePush(project: string, tree: string, access: Access, git: CheckoutGit) {
    const saved = await authorizeRepository(project, access);
    if (!saved || !await authorizeCheckout(saved, tree, access)) {
      throw new CodeRepositoryConnectionError("The GitHub checkout is unavailable.");
    }
    const root = join(await codingWorkspaceBase(baseDir), project);
    const checkout = (worktree: string) => join(root, worktree, saved.classification.toLowerCase(), "repo");
    const repo = checkout(tree);
    const main = checkout("main");
    const source = async (args: string[], cwd = repo) => (await git(["--no-replace-objects", ...args], cwd, access.signal)).trim();
    const commit = await source(["rev-parse", "--verify", "HEAD^{commit}"]);
    const branch = await source(["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
    const upstream = await source(["rev-parse", "--symbolic-full-name", "@{upstream}"], main).catch(() => "");
    if (!gitCommitId.test(commit) || !upstream.startsWith("refs/remotes/origin/") ||
      !codeBranchName(upstream.slice("refs/remotes/origin/".length))) {
      throw new CodeRepositoryConnectionError("The checkout has no verified GitHub branch to publish.");
    }
    return { saved, repo, main, commit, branch: codeBranchName(branch) ? branch : upstream.slice("refs/remotes/origin/".length), upstream };
  }

  return {
    async push(
      project: string,
      tree: string,
      requestedBranch: unknown,
      access: Access,
      git: CheckoutGit,
      authorizePath: (path: string) => Promise<boolean>,
      sessionClassification: ClassificationLevel,
    ) {
      const checkout = await preparePush(project, tree, access, git);
      const branch = requestedBranch === undefined ? checkout.branch : requestedBranch;
      if (!codeBranchName(branch) || redactCredentialText(branch) !== branch) {
        throw new CodeRepositoryConnectionError("Choose a valid GitHub branch.");
      }
      const conn = await connection(access);
      const remote = await verify(checkout.saved, conn, access);
      const destination = visibilityToClassification(remote.repo.visibility, remote.repo.fullName);
      if (!canFlowTo(checkout.saved.classification, destination) ||
        !canFlowTo(sessionClassification, destination) ||
        !canFlowTo(remote.workspace.classification, destination)) {
        throw new CodeRepositoryConnectionError("The repository cannot receive changes at this Code classification.");
      }
      const baseline = (await git(["--no-replace-objects", "rev-parse", "--verify", checkout.upstream + "^{commit}"], checkout.repo, access.signal)).trim();
      if (!gitCommitId.test(baseline)) throw new CodeRepositoryConnectionError("The GitHub source branch is unavailable.");
      const paths = new Set((await git([
        "--no-replace-objects", "log", "--format=", "--name-only", "-z", "--no-renames",
        "--diff-merges=separate", checkout.commit, "--not", baseline, "--",
      ], checkout.repo, access.signal, Infinity)).split("\0").filter(Boolean));
      // Only trust the repository's recorded remote history as a publication baseline.
      if (!await git(["--no-replace-objects", "merge-base", "--is-ancestor", baseline, checkout.commit], checkout.repo, access.signal).then(() => true, () => false)) {
        throw new CodeRepositoryConnectionError("The local branch does not include the synced GitHub history. Reconcile it before pushing.");
      }
      for (const path of paths) {
        if (!isCodingPath(path) || !await authorizePath(path)) {
          throw new CodeRepositoryConnectionError("A commit contains a path outside this Code session’s access.");
        }
      }
      const latest = await preparePush(project, tree, access, git);
      if (latest.commit !== checkout.commit || latest.repo !== checkout.repo ||
        JSON.stringify(latest.saved) !== JSON.stringify(checkout.saved) ||
        localCredential && await localCredential() !== conn.token) {
        throw new CodeRepositoryConnectionError("The Code checkout or GitHub connection changed. Reopen Push.");
      }
      const ref = "refs/remotes/origin/" + branch;
      const previous = (await git(["rev-parse", "--verify", "--quiet", ref], checkout.main, access.signal).catch(() => "")).trim();
      const timeout = AbortSignal.timeout(60_000);
      await pushCheckout(pushTransport, checkout.saved.origin, conn.token, join(checkout.main, ".git", "objects"),
        checkout.commit, "refs/heads/" + branch, git, { ...access, signal: access.signal ? AbortSignal.any([access.signal, timeout]) : timeout });
      try {
        await git(["update-ref", "--create-reflog", "-m", "update by push", ref, checkout.commit, previous || "0".repeat(checkout.commit.length)], checkout.main);
        return { branch, commit: checkout.commit, ref };
      } catch {
        return { branch, commit: checkout.commit, ref: undefined };
      }
    },
    /** Share verified local checkout evidence across linked worktrees in one catalog request. */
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
    async repositories(access: Access, cached = false) {
      if (cached) return await cachedInventory(access);
      const conn = await connection(access);
      const identity = await catalogIdentity(conn.token, conn.apiBase);
      const before = await storage.get(catalogKey);
      const forksById = await readForksById(conn);
      const repositories = new Map<string, CatalogEntry>();
      const perPage = 100;
      for (let page = 1;; page++) {
        const result = await conn.client.listRepos({ page, perPage });
        access.checked();
        if (!result.ok) {
          await forgetDeniedCatalog(conn, result.error);
          checkAuthentication(result.error, "list repositories");
          throw new RepositoryUnavailable(result.error.status, "list repositories");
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
            id: repo.id, visibility: repo.visibility, name: repo.fullName,
            classification,
            ...(codeBranchName(repo.defaultBranch) &&
              { defaultBranch: repo.defaultBranch }),
          });
        }
        if (result.value.length < perPage || !added) break;
      }
      const entries = [...repositories.values()];
      if (localCredential && (await localCredential() !== conn.token || !localPolicy().enabled ||
        apiLocation(localPolicy().apiBase).href !== apiLocation(conn.apiBase).href)) {
        throw new CodeRepositoryConnectionError("The GitHub connection changed during refresh.");
      }
      access.checked();
      const published = await navigator.locks.request(catalogKey, async () => {
        access.checked();
        // A newer listing or confirmed denial wins over this in-flight refresh.
        if (await storage.get(catalogKey) !== before) return false;
        await storage.set(catalogKey, JSON.stringify({identity, entries}));
        return true;
      });
      access.checked();
      return published ? entries.map(summary) : await cachedInventory(access);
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
        if (found.error.status === 401) await forgetDeniedCatalog(conn, found.error);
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
          await forgetDeniedCatalog(conn, result.error, repository);
          checkAuthentication(result.error, "list repository branches");
          throw new RepositoryUnavailable(result.error.status, "list repository branches");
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
          checkout: await checkoutBinding(checkout),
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
      for (const key of keys) {
        const project = key.slice(workspaceKey.length);
        if (!workspaceId.test(project)) continue;
        try {
          const saved = await authorizeRepository(project, access);
          if (saved) workspaces.push(workspaceSummary(saved));
        } catch { access.checked(); }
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
