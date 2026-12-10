/**
 * Lists repository commits and releases.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type {
  GitHubCommit,
  GitHubRelease,
  GitHubRepositoryPage,
} from "../types.ts";
import type { GitHubError } from "../types.ts";
import type {
  ApiRequestFn,
  ClassifyRepoFn,
  RawCommit,
  RawRelease,
} from "../client_http.ts";
import { buildRepoPath, fetchRepoClassification } from "../client_http.ts";

import { fetchIdentityBoundPage } from "./client_repos_pages.ts";

/** Map a raw commit to a GitHubCommit domain type. */
function mapRawCommitToGitHubCommit(
  c: RawCommit,
  classification: ClassificationLevel,
): GitHubCommit {
  return {
    sha: c.sha,
    message: c.commit.message,
    author: c.commit.author?.name ?? c.author?.login ?? "unknown",
    date: c.commit.author?.date ?? "",
    htmlUrl: c.html_url,
    classification,
  };
}

/** Fetch commits from a GitHub repo. */
export async function fetchRepoCommits(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  opts?: { readonly sha?: string; readonly perPage?: number },
): Promise<Result<readonly GitHubCommit[], GitHubError>> {
  const params = new URLSearchParams();
  if (opts?.sha) params.set("sha", opts.sha);
  params.set("per_page", String(opts?.perPage ?? 20));

  const result = await apiRequest<readonly RawCommit[]>(
    `${buildRepoPath(owner, repo)}/commits?${params.toString()}`,
  );
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  const commits = result.value.data.map((c) =>
    mapRawCommitToGitHubCommit(c, classification)
  );
  return { ok: true, value: commits };
}

/** Fetch releases from a GitHub repo. */
export async function fetchRepoReleases(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  opts?: { readonly perPage?: number },
): Promise<Result<GitHubRepositoryPage<GitHubRelease>, GitHubError>> {
  const params = new URLSearchParams();
  params.set("per_page", String(opts?.perPage ?? 10));

  const page = await fetchIdentityBoundPage<RawRelease>(
    apiRequest,
    classifyRepo,
    owner,
    repo,
    "releases",
    params,
  );
  if (!page.ok) return page;
  const { data, classification, repositoryId } = page.value;
  const releases: readonly GitHubRelease[] = data.map((r) => ({
    id: r.id,
    tagName: r.tag_name,
    name: r.name ?? null,
    draft: r.draft,
    prerelease: r.prerelease,
    createdAt: r.created_at,
    publishedAt: r.published_at ?? null,
    htmlUrl: r.html_url,
    assets: r.assets.map((a) => ({
      name: a.name,
      contentType: a.content_type,
      size: a.size,
      downloadCount: a.download_count,
      downloadUrl: a.browser_download_url,
      classification,
    })),
    classification,
  }));
  return {
    ok: true,
    value: repositoryId === undefined
      ? releases
      : Object.assign(releases, { repositoryId }),
  };
}
