/**
 * GitHub client — workflow run queries and controls.
 *
 * @module
 */

import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type {
  GitHubError,
  GitHubWorkflowRun,
  GitHubWorkflowRunState,
} from "../types.ts";
import type {
  ApiRequestFn,
  ClassifyRepoFn,
  RawWorkflowRun,
} from "../client_http.ts";
import {
  buildRepoPath,
  fetchRepoClassification,
  fetchRepoClassificationIdentity,
} from "../client_http.ts";

export { searchGitHubCode, searchGitHubIssues } from "./client_search.ts";

// ─── Workflow runs ───────────────────────────────────────────────────────────

/** Build the workflow runs API path. */
function buildWorkflowRunsPath(
  owner: string,
  repo: string,
  workflow?: string,
): string {
  const base = buildRepoPath(owner, repo);
  if (workflow) {
    return `${base}/actions/workflows/${encodeURIComponent(workflow)}/runs`;
  }
  return `${base}/actions/runs`;
}

/** Map a raw workflow run to a GitHubWorkflowRun domain type. */
function mapRawWorkflowRunToGitHubRun(
  r: RawWorkflowRun,
  classification: ClassificationLevel,
): GitHubWorkflowRun {
  const repositoryId = r.repository?.id;
  return {
    id: r.id,
    ...(typeof repositoryId === "number" &&
      Number.isSafeInteger(repositoryId) &&
      repositoryId > 0 && { repositoryId }),
    name: r.name ?? "",
    status: r.status,
    conclusion: r.conclusion ?? null,
    headBranch: r.head_branch,
    htmlUrl: r.html_url,
    createdAt: r.created_at,
    classification,
  };
}

/** Fetch workflow runs from a GitHub repo. */
export async function fetchRepoWorkflowRuns(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  opts?: {
    readonly workflow?: string;
    readonly branch?: string;
    readonly perPage?: number;
  },
): Promise<Result<readonly GitHubWorkflowRun[], GitHubError>> {
  const path = buildWorkflowRunsPath(owner, repo, opts?.workflow);
  const params = new URLSearchParams();
  if (opts?.branch) params.set("branch", opts.branch);
  params.set("per_page", String(opts?.perPage ?? 10));

  const result = await apiRequest<
    { workflow_runs: readonly RawWorkflowRun[] }
  >(`${path}?${params.toString()}`);
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  const runs = result.value.data.workflow_runs.map((r) =>
    mapRawWorkflowRunToGitHubRun(r, classification)
  );
  return { ok: true, value: runs };
}

/** Read exact run state without retrieving workflow inputs, logs, or artifact URLs. */
export async function fetchRepoWorkflowRunState(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  runId: number,
  attempt?: number,
): Promise<Result<GitHubWorkflowRunState, GitHubError>> {
  if (
    !Number.isSafeInteger(runId) || runId < 1 ||
    attempt !== undefined && (!Number.isSafeInteger(attempt) || attempt < 1)
  ) {
    return {
      ok: false,
      error: { status: 400, message: "Invalid workflow run identity." },
    };
  }
  const runPath = `${buildRepoPath(owner, repo)}/actions/runs/${runId}`;
  const result = await apiRequest<RawWorkflowRun>(
    attempt === undefined ? runPath : `${runPath}/attempts/${attempt}`,
  );
  if (!result.ok) return result;
  const run = result.value.data;
  const repositoryId = run?.repository?.id;
  const actualAttempt = run?.run_attempt;
  if (
    run?.id !== runId || typeof repositoryId !== "number" ||
    !Number.isSafeInteger(repositoryId) || repositoryId < 1 ||
    typeof actualAttempt !== "number" || !Number.isSafeInteger(actualAttempt) ||
    actualAttempt < 1 || attempt !== undefined && actualAttempt !== attempt ||
    typeof run.status !== "string" || !/^[a-z_]{1,40}$/.test(run.status) ||
    (run.conclusion != null &&
      (typeof run.conclusion !== "string" ||
        !/^[a-z_]{1,40}$/.test(run.conclusion)))
  ) {
    return {
      ok: false,
      error: {
        status: 502,
        message: "Unexpected workflow run identity or state.",
      },
    };
  }
  const repository = await fetchRepoClassificationIdentity(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  if (
    repository?.repositoryId !== repositoryId ||
    repository.fullName?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()
  ) {
    return {
      ok: false,
      error: {
        status: 502,
        message: "Workflow repository identity could not be verified.",
      },
    };
  }
  return {
    ok: true,
    value: {
      id: runId,
      repositoryId,
      attempt: actualAttempt,
      status: run.status,
      conclusion: run.conclusion ?? null,
      classification: repository.classification,
    },
  };
}

/** Cancel a workflow run on a GitHub repo. */
export async function cancelRepoWorkflowRun(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  runId: number,
): Promise<
  Result<
    {
      readonly cancelled: boolean;
      readonly classification: ClassificationLevel;
    },
    GitHubError
  >
> {
  const path = `${buildRepoPath(owner, repo)}/actions/runs/${runId}/cancel`;
  const result = await apiRequest<undefined>(path, { method: "POST" });
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  return { ok: true, value: { cancelled: true, classification } };
}

/** Trigger a workflow dispatch on a GitHub repo. */
export async function dispatchRepoWorkflow(
  apiRequest: ApiRequestFn,
  classifyRepo: ClassifyRepoFn,
  owner: string,
  repo: string,
  workflow: string,
  ref: string,
  inputs?: Readonly<Record<string, string>>,
): Promise<
  Result<
    {
      readonly triggered: boolean;
      readonly classification: ClassificationLevel;
    },
    GitHubError
  >
> {
  const path = `${buildRepoPath(owner, repo)}/actions/workflows/${
    encodeURIComponent(workflow)
  }/dispatches`;
  const result = await apiRequest<undefined>(
    path,
    { method: "POST", body: { ref, inputs: inputs ?? {} } },
  );
  if (!result.ok) return result;

  const classification = await fetchRepoClassification(
    apiRequest,
    classifyRepo,
    owner,
    repo,
  );
  return { ok: true, value: { triggered: true, classification } };
}
