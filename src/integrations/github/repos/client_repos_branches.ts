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
import { buildRepoPath, fetchRepoClassification } from "../client_http.ts";

import { fetchIdentityBoundPage } from "./client_repos_pages.ts";

/** Fetch branches from a GitHub repo. */
export async function fetchRepoBranches(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  opts?: { readonly perPage?: number },
): Promise<Result<GitHubRepositoryPage<GitHubBranch>, GitHubError>> {
  const params = new URLSearchParams();
  params.set("per_page", String(opts?.perPage ?? 30));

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
