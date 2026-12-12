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
  readRepoClassificationIdentity,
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
  const initial = await readRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  if (!initial.ok && [401, 403, 429].includes(initial.error.status)) {
    return initial;
  }
  const identity = initial.ok ? initial.value : undefined;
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
  if (bound && !bound.ok && [401, 403, 429].includes(bound.error.status)) {
    return bound;
  }
  const result = bound?.ok ? bound : await apiRequest<readonly T[]>(
    `${buildRepoPath(owner, repo)}/${resource}?${params}`,
  );
  if (!result.ok) return result;
  const latest = await readRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  if (!latest.ok && [401, 403, 429].includes(latest.error.status)) {
    return latest;
  }
  const current = latest.ok ? latest.value : undefined;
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
