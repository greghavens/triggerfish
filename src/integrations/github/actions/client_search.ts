/**
 * Searches GitHub code and issues and classifies the returned repository data.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type {
  GitHubCodeSearchItem,
  GitHubError,
  GitHubIssueSearchItem,
} from "../types.ts";
import type {
  ApiRequestFn,
  ClassifyRepoFn,
  RawCodeSearchItem,
  RawIssueSearchItem,
} from "../client_http.ts";

// ─── Code search ─────────────────────────────────────────────────────────────

/** Map a raw code search item to a GitHubCodeSearchItem. */
function mapRawCodeSearchItemToResult(
  item: RawCodeSearchItem,
  classifyRepo: ClassifyRepoFn,
): GitHubCodeSearchItem {
  return {
    path: item.path,
    repo: item.repository.full_name,
    htmlUrl: item.html_url,
    textMatches: (item.text_matches ?? []).map((m) => m.fragment ?? ""),
    classification: classifyRepo(
      item.repository.visibility ??
        (item.repository.private ? "private" : "public"),
      item.repository.full_name,
    ),
  };
}

/** Search code across GitHub repositories. */
export async function searchGitHubCode(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  query: string,
  opts?: { readonly perPage?: number },
): Promise<Result<readonly GitHubCodeSearchItem[], GitHubError>> {
  const params = new URLSearchParams();
  params.set("q", query);
  params.set("per_page", String(opts?.perPage ?? 10));

  const result = await apiRequest<
    { items: readonly RawCodeSearchItem[] }
  >(`/search/code?${params.toString()}`);
  if (!result.ok) return result;

  const items = result.value.data.items.map((item) =>
    mapRawCodeSearchItemToResult(item, classifyRepo)
  );
  return { ok: true, value: items };
}

// ─── Issue search ────────────────────────────────────────────────────────────

/** Derive classification from a raw issue search item. */
function classifyIssueSearchItem(
  item: RawIssueSearchItem,
  classifyRepo: ClassifyRepoFn,
  repoFullName: string,
): ClassificationLevel {
  if (item.repository) {
    return classifyRepo(
      item.repository.visibility ??
        (item.repository.private ? "private" : "public"),
      item.repository.full_name,
    );
  }
  // No repository metadata — default to CONFIDENTIAL (default-deny).
  return repoFullName ? classifyRepo("private", repoFullName) : "CONFIDENTIAL";
}

/** Map a raw issue search item to a GitHubIssueSearchItem. */
function mapRawIssueSearchItemToResult(
  item: RawIssueSearchItem,
  classifyRepo: ClassifyRepoFn,
  baseUrl: string,
): GitHubIssueSearchItem {
  const repoFullName = item.repository_url?.replace(
    `${baseUrl}/repos/`,
    "",
  ) ?? "";
  return {
    number: item.number,
    title: item.title,
    repo: repoFullName,
    state: item.state,
    htmlUrl: item.html_url,
    classification: classifyIssueSearchItem(item, classifyRepo, repoFullName),
  };
}

/** Search issues across GitHub repositories. */
export async function searchGitHubIssues(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  baseUrl: string,
  query: string,
  opts?: {
    readonly perPage?: number;
    readonly sort?: string;
    readonly order?: "asc" | "desc";
  },
): Promise<Result<readonly GitHubIssueSearchItem[], GitHubError>> {
  const params = new URLSearchParams();
  params.set("q", query);
  params.set("per_page", String(opts?.perPage ?? 10));
  if (opts?.sort) params.set("sort", opts.sort);
  if (opts?.order) params.set("order", opts.order);

  const result = await apiRequest<
    { items: readonly RawIssueSearchItem[] }
  >(`/search/issues?${params.toString()}`);
  if (!result.ok) return result;

  const items = result.value.data.items.map((item) =>
    mapRawIssueSearchItemToResult(item, classifyRepo, baseUrl)
  );
  return { ok: true, value: items };
}
