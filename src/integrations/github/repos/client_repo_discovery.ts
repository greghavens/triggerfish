/** Authenticated GitHub repository discovery and fork API primitives. @module */

import type { Result } from "../../../core/types/classification.ts";
import type {
  GitHubAccount,
  GitHubError,
  GitHubFork,
  GitHubRepo,
} from "../types.ts";
import {
  type ApiRequestFn,
  buildRepoPath,
  type ClassifyRepoFn,
  extractRepoVisibility,
  type RawRepo,
} from "../client_http.ts";
import { mapRawRepoToGitHubRepo } from "./client_repos_query.ts";

const badResponse = (message: string) => ({
  ok: false as const,
  error: { status: 502, message },
});

export async function fetchAuthenticatedUser(
  request: ApiRequestFn,
): Promise<Result<GitHubAccount, GitHubError>> {
  const result = await request<GitHubAccount>("/user", { redirect: "error" });
  if (!result.ok) return result;
  const user = result.value.data;
  if (
    !user || !Number.isSafeInteger(user.id) || user.id <= 0 ||
    typeof user.login !== "string" ||
    !/^[a-z\d][a-z\d_-]{0,38}$/i.test(user.login)
  ) {
    return badResponse("GitHub returned an invalid account identity.");
  }
  return { ok: true, value: { id: user.id, login: user.login } };
}

interface SearchRepository extends RawRepo {
  readonly permissions?: { readonly pull?: boolean };
  readonly disabled?: boolean;
}

export async function searchGitHubRepositories(
  request: ApiRequestFn,
  classify: ClassifyRepoFn,
  query: string,
  perPage = 20,
): Promise<Result<readonly GitHubRepo[], GitHubError>> {
  const limit = Math.min(30, Math.max(1, Math.trunc(perPage)));
  const params = new URLSearchParams({ q: query, per_page: String(limit) });
  const result = await request<{ items: readonly SearchRepository[] }>(
    "/search/repositories?" + params.toString(),
    { redirect: "error" },
  );
  if (!result.ok) return result;
  if (!Array.isArray(result.value.data?.items)) {
    return badResponse("GitHub returned an invalid repository search result.");
  }
  const repositories = result.value.data.items.slice(0, limit).filter((repo) =>
    repo && !repo.disabled && repo.permissions?.pull !== false &&
    Number.isSafeInteger(repo.id) && repo.id > 0 &&
    typeof repo.full_name === "string" &&
    (typeof repo.private === "boolean" || !!repo.visibility) &&
    ["public", "private", "internal"].includes(extractRepoVisibility(repo))
  );
  return {
    ok: true,
    value: repositories.map((repo) => mapRawRepoToGitHubRepo(repo, classify)),
  };
}

export async function createPersonalGitHubFork(
  request: ApiRequestFn,
  owner: string,
  repo: string,
): Promise<Result<GitHubFork, GitHubError>> {
  const result = await request<RawRepo & { owner?: { id?: number } }>(
    buildRepoPath(owner, repo) + "/forks",
    {
      method: "POST",
      body: { name: repo, default_branch_only: false },
      redirect: "error",
    },
  );
  if (!result.ok) return result;
  const fork = result.value.data;
  if (
    !fork || !Number.isSafeInteger(fork.id) || fork.id <= 0 ||
    typeof fork.full_name !== "string" || !fork.owner?.id ||
    !Number.isSafeInteger(fork.owner.id) || fork.owner.id <= 0 ||
    (typeof fork.private !== "boolean" && !fork.visibility)
  ) {
    return badResponse("GitHub returned an invalid fork identity.");
  }
  const visibility = extractRepoVisibility(fork);
  if (
    visibility !== "public" && visibility !== "private" &&
    visibility !== "internal"
  ) {
    return badResponse("GitHub returned an invalid fork visibility.");
  }
  return {
    ok: true,
    value: {
      id: fork.id,
      fullName: fork.full_name,
      ownerId: fork.owner.id,
      visibility,
    },
  };
}
