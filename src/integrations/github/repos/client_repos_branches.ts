/**
 * Reads, creates, and deletes GitHub repository branches.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type { GitHubBranch, GitHubRepositoryPage } from "../types.ts";
import type { GitHubError } from "../types.ts";
import type {
  ApiRequestFn,
  ClassifyRepoFn,
  RawBranch,
} from "../client_http.ts";
import {
  buildRepoPath,
  fetchRepoClassification,
  readRepoClassificationIdentity,
} from "../client_http.ts";

import { fetchIdentityBoundPage } from "./client_repos_pages.ts";

/** Fetch branches from a GitHub repo. */
export async function fetchRepoBranches(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  opts?: { readonly perPage?: number; readonly page?: number },
): Promise<Result<GitHubRepositoryPage<GitHubBranch>, GitHubError>> {
  const params = new URLSearchParams();
  params.set("per_page", String(opts?.perPage ?? 30));
  if (opts?.page !== undefined) params.set("page", String(opts.page));

  const page = await fetchIdentityBoundPage<RawBranch>(
    apiRequest,
    classifyRepo,
    owner,
    repo,
    "branches",
    params,
  );
  if (!page.ok) return page;
  const { data, classification, repositoryId } = page.value;
  const branches: readonly GitHubBranch[] = data.map((b) => ({
    name: b.name,
    protected: b.protected,
    classification,
  }));
  return {
    ok: true,
    value: repositoryId === undefined
      ? branches
      : Object.assign(branches, { repositoryId }),
  };
}

/** Resolve one exact branch and bind its commit to the live repository identity. */
export async function fetchExactRepoBranch(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  branch: string,
): Promise<
  Result<
    GitHubBranch & { readonly sha: string; readonly repositoryId: number },
    GitHubError
  >
> {
  const slug = `${owner}/${repo}`.toLowerCase();
  const first = await readRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  if (!first.ok) return first;
  const before = first.value;
  if (
    !Number.isSafeInteger(before.repositoryId) ||
    before.repositoryId <= 0 || before.fullName.toLowerCase() !== slug
  ) {
    return {
      ok: false,
      error: { status: 404, message: "Repository identity is unavailable." },
    };
  }
  const path = "/branches/" + encodeURIComponent(branch);
  type Branch = RawBranch & { readonly commit?: { readonly sha?: string } };
  const bound = await apiRequest<Branch>(
    "/repositories/" + before.repositoryId + path,
    { redirect: "error" },
  );
  const result = !bound.ok && [404, 405].includes(bound.error.status)
    ? await apiRequest<Branch>(buildRepoPath(owner, repo) + path, {
      redirect: "error",
    })
    : bound;
  if (!result.ok) return result;
  const latest = await readRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  if (!latest.ok) return latest;
  const current = latest.value;
  const data = result.value.data;
  const sha = data?.commit?.sha;
  if (
    current.repositoryId !== before.repositoryId ||
    current.fullName.toLowerCase() !== slug ||
    current.classification !== before.classification ||
    data?.name !== branch || typeof sha !== "string" ||
    !/^[a-f\d]{40}$/i.test(sha)
  ) {
    return {
      ok: false,
      error: { status: 409, message: "Repository branch identity changed." },
    };
  }
  return {
    ok: true,
    value: {
      name: data.name,
      protected: data.protected,
      classification: current.classification,
      repositoryId: current.repositoryId,
      sha,
    },
  };
}

/** Create a branch on a GitHub repo via git refs API. */
export async function createRepoBranch(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  branchName: string,
  sha: string,
): Promise<
  Result<
    {
      readonly ref: string;
      readonly sha: string;
      readonly classification: ClassificationLevel;
    },
    GitHubError
  >
> {
  const result = await apiRequest<{
    ref: string;
    object: { sha: string };
  }>(
    `${buildRepoPath(owner, repo)}/git/refs`,
    { method: "POST", body: { ref: `refs/heads/${branchName}`, sha } },
  );
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  return {
    ok: true,
    value: {
      ref: result.value.data.ref,
      sha: result.value.data.object.sha,
      classification,
    },
  };
}

/** Delete a branch on a GitHub repo via git refs API. */
export async function deleteRepoBranch(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  branchName: string,
): Promise<
  Result<
    {
      readonly deleted: boolean;
      readonly classification: ClassificationLevel;
    },
    GitHubError
  >
> {
  const result = await apiRequest<undefined>(
    `${buildRepoPath(owner, repo)}/git/refs/heads/${
      encodeURIComponent(branchName)
    }`,
    { method: "DELETE" },
  );
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  return { ok: true, value: { deleted: true, classification } };
}
