/**
 * Durable projection for an explicitly approved GitHub Actions status read.
 * @module
 */

import {
  branchProtectionCountsValid,
  isApprovedHistoryBranchName,
  normalizeHistoryBranches,
  normalizePublishedRelease,
  normalizeWorkflowRunCreatedAt,
} from "../core/execution_traces.ts";
import type { AgentRecoveryPolicy } from "../core/agent_recovery.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";

const statuses = new Set([
  "queued",
  "in_progress",
  "completed",
  "requested",
  "waiting",
  "pending",
]);
const conclusions = new Set([
  "action_required",
  "cancelled",
  "failure",
  "neutral",
  "skipped",
  "stale",
  "success",
  "timed_out",
  "startup_failure",
]);
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/;
const workflowPattern = /^(?:[1-9][0-9]{0,11}|[a-zA-Z0-9_.-]{1,100}\.ya?ml)$/;

function approvedWorkflowArgs(
  name: string,
  args: Record<string, unknown>,
  repositories: ReadonlySet<string>,
): Record<string, unknown> | undefined {
  if (
    name !== "github_actions" || args.action !== "list_runs" ||
    typeof args.repo !== "string" || !repositories.has(args.repo) ||
    args.workflow !== undefined &&
      (typeof args.workflow !== "string" ||
        !workflowPattern.test(args.workflow)) ||
    args.per_page !== undefined &&
      (typeof args.per_page !== "number" ||
        !Number.isSafeInteger(args.per_page) ||
        args.per_page < 1 || args.per_page > 100) ||
    Object.keys(args).some((key) =>
      key !== "action" && key !== "repo" && key !== "workflow" &&
      key !== "per_page"
    )
  ) return undefined;
  return {
    action: "list_runs",
    repo: args.repo,
    ...(args.workflow !== undefined && { workflow: args.workflow }),
    ...(args.per_page !== undefined && { per_page: args.per_page }),
  };
}

function projectWorkflowStatus(text: string): string | undefined {
  if (text.length > 512_000) return;
  try {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed?.runs) || parsed.runs.length > 100) return;
    const runs = [];
    for (const value of parsed.runs) {
      if (
        !value || !Number.isSafeInteger(value.id) || value.id < 1 ||
        !statuses.has(value.status) ||
        (value.conclusion !== null && !conclusions.has(value.conclusion))
      ) {
        return;
      }
      const createdAt = normalizeWorkflowRunCreatedAt(value.created_at);
      runs.push({
        id: value.id,
        status: value.status,
        conclusion: value.conclusion,
        ...(createdAt && { created_at: createdAt }),
      });
    }
    const repositoryId = parsed.repositoryId;
    return JSON.stringify({
      runs,
      ...(Number.isSafeInteger(repositoryId) && repositoryId > 0 &&
        { repositoryId }),
    });
  } catch {
    return undefined;
  }
}

/** Verify current access separately from the completed Actions call. */
export function createWorkflowRecoveryPolicy(options: {
  readonly repositories: readonly string[];
  readonly classification: () => ClassificationLevel;
  readonly repositoryStatus?: boolean;
  readonly pullStatus?: boolean;
  readonly runStatus?: boolean;
  readonly releaseStatus?: boolean;
  readonly branchProtection?: boolean;
  readonly branchNames?: Readonly<Record<string, readonly string[]>>;
  readonly authorizeRepository: (
    repo: string,
    classification: ClassificationLevel,
    workflow: string | undefined,
    repositoryId: number,
    metadataOnly?: boolean,
    pullAccess?: boolean,
    contentsProbe?: "branches" | "commits",
  ) => Promise<boolean>;
}): AgentRecoveryPolicy {
  if (
    !options.repositories.length || options.repositories.length > 64 ||
    options.repositories.some((repo) =>
      !repoPattern.test(repo) || /\/(?:\.|\.\.)$/.test(repo)
    )
  ) {
    throw new Error(
      "Agent recovery requires approved GitHub repository names.",
    );
  }
  const repos = new Set(options.repositories);
  const branchNames = new Map<string, ReadonlySet<string>>();
  for (const [repo, names] of Object.entries(options.branchNames ?? {})) {
    if (
      !repos.has(repo) || !Array.isArray(names) || names.length > 20 ||
      !names.every(isApprovedHistoryBranchName) ||
      new Set(names).size !== names.length
    ) {
      throw new Error(
        "Agent recovery branch names must be exact and approved.",
      );
    }
    branchNames.set(repo, new Set(names));
  }
  const projectCall = (
    { name, args }: { name: string; args: Record<string, unknown> },
  ) => {
    if (
      options.runStatus && name === "github_actions" &&
      args.action === "get_run" && typeof args.repo === "string" &&
      repos.has(args.repo) && Object.keys(args).length === 4 &&
      typeof args.run_id === "number" && Number.isSafeInteger(args.run_id) &&
      args.run_id > 0 &&
      typeof args.attempt === "number" && Number.isSafeInteger(args.attempt) &&
      args.attempt > 0
    ) {
      return {
        action: "get_run",
        repo: args.repo,
        run_id: args.run_id,
        attempt: args.attempt,
      };
    }
    if (
      args.action === "get" && typeof args.repo === "string" &&
      repos.has(args.repo)
    ) {
      if (
        options.repositoryStatus && name === "github_repos" &&
        Object.keys(args).length === 2
      ) {
        return { action: "get", repo: args.repo };
      }
      if (
        options.pullStatus && name === "github_pulls" &&
        Object.keys(args).length === 3 &&
        typeof args.pr_number === "number" &&
        Number.isSafeInteger(args.pr_number) &&
        args.pr_number > 0
      ) {
        return { action: "get", repo: args.repo, pr_number: args.pr_number };
      }
    }
    if (
      name === "github_repos" &&
      ((options.releaseStatus && args.action === "list_releases") ||
        (options.branchProtection && args.action === "list_branches")) &&
      typeof args.repo === "string" && repos.has(args.repo) &&
      Object.keys(args).every((key) =>
        ["action", "repo", "per_page"].includes(key)
      ) &&
      (args.per_page === undefined || typeof args.per_page === "number" &&
          Number.isSafeInteger(args.per_page) && args.per_page >= 1 &&
          args.per_page <= 100)
    ) {
      return {
        action: args.action,
        repo: args.repo,
        ...(args.per_page !== undefined && { per_page: args.per_page }),
      };
    }
    return approvedWorkflowArgs(name, args, repos);
  };
  function projectBranchProtection(
    text: string,
    limit: number,
    approved: ReadonlySet<string> | undefined,
  ): string | undefined {
    if (text.length > 512_000) return;
    try {
      const parsed = JSON.parse(text);
      const { repositoryId, branches } = parsed;
      if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) return;
      let { protectedCount, unprotectedCount } = parsed;
      let candidates = parsed.approvedBranches;
      if (branches !== undefined) {
        if (
          !Array.isArray(branches) || branches.length > limit ||
          branches.some((branch) => typeof branch?.protected !== "boolean")
        ) return;
        protectedCount = branches.filter((branch) => branch.protected).length;
        unprotectedCount = branches.length - protectedCount;
        candidates = branches.flatMap(({ name, protected: status }) =>
          approved?.has(name) ? [{ name, protected: status }] : []
        );
        if (!candidates.length) candidates = undefined;
      }
      if (
        !branchProtectionCountsValid(protectedCount, unprotectedCount, limit)
      ) return;
      const approvedBranches = candidates === undefined
        ? undefined
        : normalizeHistoryBranches(
          candidates,
          protectedCount,
          unprotectedCount,
        );
      if (
        candidates !== undefined && (!approvedBranches ||
          approvedBranches.some(({ name }) => !approved?.has(name)))
      ) return;
      return JSON.stringify({
        repositoryId,
        protectedCount,
        unprotectedCount,
        ...(approvedBranches && { approvedBranches }),
      });
    } catch {
      return undefined;
    }
  }
  function projectReleaseStatus(
    text: string,
    limit: number,
  ): string | undefined {
    if (text.length > 512_000) return;
    try {
      const { repositoryId, releases } = JSON.parse(text);
      if (
        !Number.isSafeInteger(repositoryId) || repositoryId < 1 ||
        !Array.isArray(releases) || releases.length > limit
      ) return;
      const published = [];
      for (const row of releases) {
        if (row?.draft === true) continue;
        if (
          row?.draft !== false &&
          (row?.draft !== undefined || !row || Object.keys(row).length !== 3)
        ) return;
        const normalized = normalizePublishedRelease(row);
        if (!normalized) return;
        published.push(normalized);
      }
      return JSON.stringify({ repositoryId, releases: published });
    } catch {
      return undefined;
    }
  }
  function projectPullStatus(number: number, text: string): string | undefined {
    if (text.length > 512_000) return;
    try {
      const result = JSON.parse(text);
      const { repositoryId, state, mergeable } = result;
      if (
        result.number !== number || !Number.isSafeInteger(repositoryId) ||
        repositoryId < 1 || (state !== "open" && state !== "closed") ||
        (mergeable !== null && typeof mergeable !== "boolean")
      ) return;
      return JSON.stringify({ number, repositoryId, state, mergeable });
    } catch {
      return undefined;
    }
  }
  function projectRepositoryStatus(
    repo: string,
    text: string,
  ): string | undefined {
    if (text.length > 512_000) return;
    try {
      const { name, repositoryId, visibility } = JSON.parse(text);
      if (
        typeof name !== "string" || name.toLowerCase() !== repo.toLowerCase() ||
        !Number.isSafeInteger(repositoryId) || repositoryId < 1 ||
        !["public", "internal", "private"].includes(visibility)
      ) return;
      return JSON.stringify({ name: repo, repositoryId, visibility });
    } catch {
      return undefined;
    }
  }
  function projectExactRun(runId: number, attempt: number, text: string) {
    try {
      const raw = JSON.parse(text);
      if (
        raw?.id !== runId || raw.attempt !== attempt ||
        !Number.isSafeInteger(raw.repositoryId) || raw.repositoryId < 1 ||
        typeof raw.status !== "string" || !/^[a-z_]{1,40}$/.test(raw.status) ||
        (raw.conclusion !== null &&
          (typeof raw.conclusion !== "string" ||
            !/^[a-z_]{1,40}$/.test(raw.conclusion)))
      ) return;
      return JSON.stringify({
        id: runId,
        repositoryId: raw.repositoryId,
        attempt,
        status: raw.status,
        conclusion: raw.conclusion,
      });
    } catch {
      return;
    }
  }

  return {
    version: "github-actions-status-v1",
    classification: options.classification,
    projectCall,
    isReplaySafeRead: (call) => projectCall(call) !== undefined,
    projectResult(call, text) {
      const args = projectCall(call);
      if (!args) return;
      if (
        args.action === "get_run" &&
        typeof args.run_id === "number" && typeof args.attempt === "number"
      ) {
        return projectExactRun(args.run_id, args.attempt, text);
      }
      if (args.action === "list_branches") {
        return projectBranchProtection(
          text,
          Number(args.per_page ?? 30),
          branchNames.get(String(args.repo)),
        );
      }
      if (args.action === "list_releases") {
        return projectReleaseStatus(text, Number(args.per_page ?? 10));
      }
      if (typeof args.pr_number === "number") {
        return projectPullStatus(args.pr_number, text);
      }
      return args.action === "get"
        ? projectRepositoryStatus(String(args.repo), text)
        : projectWorkflowStatus(text);
    },
    resultResourceId(projected) {
      return JSON.parse(projected).repositoryId;
    },
    projectTracePayload(call, projected) {
      const args = projectCall(call);
      if (
        args?.action === "get_run" &&
        typeof args.run_id === "number" && typeof args.attempt === "number"
      ) {
        const safe = projectExactRun(args.run_id, args.attempt, projected);
        if (!safe || safe !== projected) return;
        const { repositoryId, status, conclusion } = JSON.parse(safe);
        return {
          kind: "github_actions_run_status",
          repo: String(args.repo),
          repositoryId,
          id: args.run_id,
          attempt: args.attempt,
          status,
          conclusion,
        };
      }
      if (args?.action === "list_branches") {
        const safe = projectBranchProtection(
          projected,
          Number(args.per_page ?? 30),
          branchNames.get(String(args.repo)),
        );
        if (!safe || safe !== projected) return;
        const {
          repositoryId,
          protectedCount,
          unprotectedCount,
          approvedBranches,
        } = JSON.parse(
          safe,
        );
        return {
          kind: "github_branch_protection",
          repo: String(args.repo),
          repositoryId,
          ...(typeof args.per_page === "number" && { perPage: args.per_page }),
          protectedCount,
          unprotectedCount,
          ...(approvedBranches && { approvedBranches }),
        };
      }
      if (args?.action === "list_releases") {
        const safe = projectReleaseStatus(
          projected,
          Number(args.per_page ?? 10),
        );
        if (!safe || safe !== projected) return;
        const { repositoryId, releases } = JSON.parse(safe);
        return {
          kind: "github_release_status",
          repo: String(args.repo),
          repositoryId,
          ...(typeof args.per_page === "number" && { perPage: args.per_page }),
          releases,
        };
      }
      if (typeof args?.pr_number === "number") {
        const safe = projectPullStatus(args.pr_number, projected);
        if (safe !== projected || !safe) return;
        return {
          kind: "github_pull_status",
          repo: String(args.repo),
          ...JSON.parse(safe),
        };
      }
      if (args?.action === "get") {
        const safe = projectRepositoryStatus(String(args.repo), projected);
        if (safe !== projected) return;
        const { repositoryId, visibility } = JSON.parse(safe);
        return {
          kind: "github_repository_status",
          repo: String(args.repo),
          repositoryId,
          visibility,
        };
      }
      const safe = projectWorkflowStatus(projected);
      if (!args || !safe || safe !== projected) return undefined;
      const { runs, repositoryId } = JSON.parse(safe);
      if (!Number.isSafeInteger(repositoryId) || repositoryId < 1) {
        return undefined;
      }
      return {
        kind: "github_actions_status",
        repo: String(args.repo),
        repositoryId,
        ...(typeof args.workflow === "string" && { workflow: args.workflow }),
        ...(typeof args.per_page === "number" && { perPage: args.per_page }),
        runs,
      };
    },

    authorizeSavedProjection(receipt, projection) {
      const args = projectCall(receipt);
      if (
        args?.action === "get_run" &&
        typeof args.run_id === "number" && typeof args.attempt === "number"
      ) {
        return projectExactRun(args.run_id, args.attempt, projection) ===
          projection;
      }
      return args?.action !== "list_branches" ||
        projectBranchProtection(
            projection,
            Number(args.per_page ?? 30),
            branchNames.get(String(args.repo)),
          ) === projection;
    },
    authorize(receipt) {
      const args = projectCall(receipt);
      if (!args || receipt.resourceId === undefined) {
        return Promise.resolve(false);
      }
      return options.authorizeRepository(
        String(args.repo),
        receipt.classification,
        typeof args.workflow === "string" ? args.workflow : undefined,
        receipt.resourceId,
        args.action === "get" && typeof args.pr_number !== "number",
        typeof args.pr_number === "number",
        args.action === "list_releases"
          ? "branches"
          : args.action === "list_branches"
          ? "commits"
          : undefined,
      );
    },
  };
}
