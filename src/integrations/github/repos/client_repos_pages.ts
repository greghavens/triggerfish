/**
 * Reads repository pages while checking their repository identity.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type { GitHubError } from "../types.ts";
import type { ApiRequestFn, ClassifyRepoFn } from "../client_http.ts";
import {
  buildRepoPath,
  fetchRepoClassificationIdentity,
} from "../client_http.ts";

/** Read a page bound to the upstream repository ID when available. */
export async function fetchIdentityBoundPage<T>(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  resource: "branches" | "releases",
  params: URLSearchParams,
): Promise<
  Result<{
    data: readonly T[];
    classification: ClassificationLevel;
    repositoryId?: number;
  }, GitHubError>
> {
  const identity = await fetchRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  const repositoryId = identity?.repositoryId;
  const exactIdentity = typeof repositoryId === "number" &&
    Number.isSafeInteger(repositoryId) &&
    repositoryId > 0 &&
    identity?.fullName?.toLowerCase() === `${owner}/${repo}`.toLowerCase();
  const bound = exactIdentity
    ? await apiRequest<readonly T[]>(
      `/repositories/${repositoryId}/${resource}?${params}`,
    )
    : undefined;
  const result = bound?.ok ? bound : await apiRequest<readonly T[]>(
    `${buildRepoPath(owner, repo)}/${resource}?${params}`,
  );
  if (!result.ok) return result;
  const current = await fetchRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  const confirmed = bound?.ok && current?.repositoryId === repositoryId &&
    current?.fullName?.toLowerCase() === `${owner}/${repo}`.toLowerCase();
  const classification = !bound?.ok || confirmed
    ? current?.classification ?? "CONFIDENTIAL"
    : "CONFIDENTIAL";
  return {
    ok: true,
    value: {
      data: result.value.data,
      classification,
      ...(confirmed && { repositoryId }),
    },
  };
}
