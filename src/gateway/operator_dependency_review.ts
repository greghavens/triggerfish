/**
 * Synchronous GitHub dependency assessment for a configured active Sentinel case asset.
 * @module
 */

import type { TriggerFishConfig } from "../core/config_types.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import type { SsrfChecker } from "../core/security/safe_fetch.ts";
import { visibilityToClassification } from "../integrations/github/client.ts";
import {
  isSentinelCaseId,
  resolveSentinelCasePath,
} from "../sentinel/cases.ts";
import { readSentinelAssessment } from "../sentinel/assessment_store.ts";
import {
  dependencyReviewUrl,
  readGitHubDependencyReview,
  readSentinelGitHubRepositoryVisibility,
  sentinelGitHubRepositoryUrl,
  type SentinelGitHubWorkflowOptions,
} from "../sentinel/github_workflow_runs.ts";
import type { OperatorRunToolContext } from "./operator_run_tool.ts";
import { readSentinelFindingReceiptScope } from "./sentinel_worker_findings.ts";

export interface DependencyReviewSource {
  readonly scopes: NonNullable<
    NonNullable<
      TriggerFishConfig["sentinel"]
    >["github_repository_visibility_reads"]
  >;
  readonly resolveToken: () => Promise<string | undefined>;
  readonly ssrfChecker: SsrfChecker;
  readonly overrides?: Readonly<Record<string, ClassificationLevel>>;
  readonly request?: SentinelGitHubWorkflowOptions["request"];
}

const unavailable =
  "Error: The selected Sentinel dependency assessment is unavailable.";

export async function assessDependencyChanges(
  baseDir: string,
  args: Record<string, unknown>,
  context?: OperatorRunToolContext,
  source?: DependencyReviewSource,
): Promise<string> {
  const { id, revision, assetId } = args;
  if (
    args.kind !== "sentinel" || !isSentinelCaseId(id) ||
    typeof revision !== "number" || !Number.isSafeInteger(revision) ||
    revision < 1 ||
    typeof assetId !== "string" ||
    Object.keys(args).some((key) =>
      !["action", "kind", "id", "revision", "assetId"].includes(key)
    ) ||
    !context?.sourceSignal || !context.authenticatedOwnerSessionId ||
    !context.isOwnerSourceCurrent || !context.authorizeSentinelCaseRead ||
    !context.bindResponseSource || !context.authorizeOwnerRunCall ||
    !context.authorizeRepositoryVisibilityDestination || !source ||
    !canFlowTo("INTERNAL", context.ceiling ?? "PUBLIC") ||
    !canFlowTo(context.inputClassification ?? "RESTRICTED", "INTERNAL")
  ) return unavailable;
  const locate = () =>
    source.scopes.find((entry) => entry.case === id && entry.asset === assetId);
  const scope = locate();
  const pair = scope?.dependency_review && { ...scope.dependency_review };
  if (!scope || !pair) return unavailable;
  const { owner, repo, repository_id: repositoryId } = scope;
  const repository = owner + "/" + repo;
  const path = resolveSentinelCasePath(baseDir, id);
  const runId = readSentinelAssessment(path)?.plan.runId;
  if (!runId) return unavailable;
  const current = () => {
    try {
      const mapping = locate();
      if (
        !mapping || mapping.owner !== owner || mapping.repo !== repo ||
        mapping.repository_id !== repositoryId ||
        mapping.dependency_review?.base !== pair.base ||
        mapping.dependency_review?.head !== pair.head ||
        context.sourceSignal!.aborted || !context.isOwnerSourceCurrent!() ||
        !context.authorizeSentinelCaseRead!(id, revision)
      ) return false;
      const state = readSentinelAssessment(path);
      return !!state?.active && !state.paused && state.revision === revision &&
        state.plan.runId === runId &&
        state.result?.sharedGraph.snapshot?.nodes.some((node) =>
            node.kind === "asset" && node.id === assetId
          ) === true &&
        readSentinelFindingReceiptScope(path, revision)?.allows(assetId) ===
          true;
    } catch {
      return false;
    }
  };
  try {
    if (
      !current() || !await context.authorizeOwnerRunCall(args) || !current()
    ) return unavailable;
    const token = await source.resolveToken();
    if (!token || !current()) return unavailable;
    const read = async (replay: boolean) => {
      const http = {
        token,
        ssrfChecker: source.ssrfChecker,
        signal: context.sourceSignal,
        request: source.request,
      };
      const check = async (url: string) => {
        if (
          !current() || !await context.authorizeOwnerRunCall!(args) ||
          !current() ||
          !await context.authorizeRepositoryVisibilityDestination!(
            {
              url,
              caseId: id,
              repository,
              repositoryId,
              dependencyReview: pair,
            },
            revision,
            assetId,
            replay,
          ) || !current()
        ) return false;
        return await source.resolveToken() === token && current();
      };
      const repositoryUrl = sentinelGitHubRepositoryUrl(owner, repo);
      const identity = async () => {
        if (!await check(repositoryUrl)) return;
        const visibility = await readSentinelGitHubRepositoryVisibility({
          owner,
          repo,
          repositoryId,
        }, http);
        const classification = visibilityToClassification(
          visibility,
          repository,
          { overrides: source.overrides },
        );
        // The Sentinel console is INTERNAL. Both the selected query and its result must be allowed.
        if (classification === "INTERNAL" && current()) return visibility;
      };
      const initial = await identity();
      if (!initial || !await check(dependencyReviewUrl(owner, repo, pair))) {
        return;
      }
      const result = await readGitHubDependencyReview(owner, repo, pair, http);
      if (!current() || await identity() !== initial || !current()) return;
      const text = JSON.stringify({
        caseId: id,
        revision,
        assetId,
        repositoryId,
        ...pair,
        ...result,
      });
      if (
        !await context.authorizeSavedResponse(
          "sentinel_dependency_review",
          text,
          "INTERNAL",
        ) || !current()
      ) return;
      return await source.resolveToken() === token && current()
        ? text
        : undefined;
    };
    const result = await read(false);
    if (!result || !current()) return unavailable;
    context.bindResponseSource(current, async () => {
      try {
        return current() && await read(true) === result && current();
      } catch {
        return false;
      }
    });
    return result;
  } catch {
    return unavailable;
  }
}
