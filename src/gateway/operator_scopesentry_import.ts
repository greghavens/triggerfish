/**
 * Review and publish a bounded selection from an existing classified inventory connector.
 * @module
 */

import type { OperatorRunRef } from "../core/operator_runs.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../core/types/classification.ts";
import { assetText } from "../sentinel/asset_properties.ts";
import {
  readSentinelAssessment,
  readSentinelOperatingConstraints,
  readSentinelOperatingConstraintVersion,
  readSentinelRunIdForRevision,
  refreshSentinelAssessment,
} from "../sentinel/assessment_store.ts";
import { resolveSentinelCasePath } from "../sentinel/cases.ts";
import { readSentinelChatSnapshot } from "../sentinel/chat_mode.ts";
import { loadSentinelGraph } from "../sentinel/graph.ts";
import { openSentinelInventoryPublicationReceipts } from "../sentinel/inventory_publication_receipts.ts";
import { publishSentinelInput } from "../sentinel/published_input.ts";
import {
  belongsToCompletedTask,
  completedScopeSentryKinds,
  completedScopeSentryTask,
  scopeSentryId,
  scopeSentryKinds,
  stageScopeSentryInventory,
} from "../sentinel/scopesentry_inventory.ts";
import { sentinelScopeMatcher } from "../sentinel/scope_rules.ts";
import { resolveSentinelCaseMembership } from "../sentinel/case_membership.ts";
import { digestSentinelOperatingConstraints } from "../sentinel/operating_constraints.ts";
import {
  digestSentinelSnapshot,
  retainSentinelSourceSnapshot,
} from "../sentinel/shared_inventory.ts";
import {
  assertOperatorSourceSnapshot,
  withSentinelSourceSnapshotLock,
} from "../sentinel/source_snapshot_lock.ts";
import type { OperatorRunToolContext } from "./operator_run_tool.ts";
import { fingerprintToolJson } from "../core/mcp_tool_binding.ts";

const tool = "mcp_scopesentry_list_assets";
const projectTool = "mcp_scopesentry_list_projects_data";
const taskTool = "mcp_scopesentry_list_tasks";
const taskDetailTool = "mcp_scopesentry_get_task";
export const inventoryConnectorTools = [
  tool,
  projectTool,
  taskTool,
  taskDetailTool,
] as const;
const unavailable =
  "Error: The selected inventory source or current case scope is unavailable.";
const declined = "Error: The operator declined the run action.";

export interface ScopeSentryConnector {
  readonly lookup: () => {
    readonly connectionId?: string;
    readonly inventorySourceDigest?: string;
    readonly classification?: ClassificationLevel;
    readonly tools: readonly string[];
  } | undefined;
  readonly execute: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<string | null>;
}

export async function listOperatorScopeSentrySources(
  baseDir: string,
  ref: OperatorRunRef,
  args: Record<string, unknown>,
  connector: ScopeSentryConnector | undefined,
  context: OperatorRunToolContext | undefined,
) {
  const { sourceDimension, sourceProjectId, page = 1, query } = args;
  const completed = sourceDimension === "completed_task";
  const authorize = context?.authorizeOwnerRunCall;
  const name = sourceDimension === "project" ? projectTool : taskTool;
  const search = assetText(query, 120);
  const revision = ref.revision;
  if (
    !connector || !context?.authenticatedOwnerSessionId || !authorize ||
    !context.authorizeInventoryConnectorCall ||
    ref.kind !== "sentinel" || revision === undefined ||
    (sourceDimension !== "project" && sourceDimension !== "task" &&
      !completed) ||
    (completed
      ? !scopeSentryId(sourceProjectId)
      : sourceProjectId !== undefined) ||
    (query !== undefined && !search) ||
    typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 ||
    page > 1000 ||
    Object.keys(args).some((key) =>
      ![
        "action",
        "kind",
        "id",
        "revision",
        "sourceDimension",
        "sourceProjectId",
        "page",
        "query",
      ]
        .includes(key)
    ) ||
    !canFlowTo("INTERNAL", context.ceiling ?? "PUBLIC")
  ) return unavailable;
  const path = resolveSentinelCasePath(baseDir, ref.id);
  const runId = readSentinelRunIdForRevision(path, revision);
  const initial = connector.lookup();
  const classification = initial?.classification;
  if (
    !runId || (completed && !initial?.connectionId) ||
    (classification !== "INTERNAL" && classification !== "PUBLIC") ||
    !canFlowTo(context.inputClassification ?? "PUBLIC", classification)
  ) return unavailable;
  const sourceCurrent = () => {
    const live = connector.lookup();
    return context.isOwnerSourceCurrent?.() !== false &&
      live?.classification === classification &&
      live.connectionId === initial?.connectionId &&
      live.tools.includes(name) &&
      readSentinelAssessment(path)?.revision === revision &&
      readSentinelRunIdForRevision(path, revision) === runId;
  };
  const current = async () => await authorize(args) && sourceCurrent();
  const call = { pageIndex: page, pageSize: 50, ...(search && { search }) };
  try {
    if (
      !await current() ||
      !await context.authorizeInventoryConnectorCall({ name, args: call }) ||
      !await current()
    ) return unavailable;
    const text = await connector.execute(name, call);
    if (
      !text || text.length > 500_000 || !await current() ||
      !await context.authorizeSavedResponse(name, text, classification) ||
      !await current()
    ) return unavailable;
    const data = JSON.parse(text);
    const rows = sourceDimension === "project" ? data?.result?.All : data?.list;
    if (!Array.isArray(rows) || rows.length > 50) return unavailable;
    const sources = new Map<string, { id: string; name: string }>();
    for (const row of rows) {
      if (completed && typeof sourceProjectId === "string") {
        const id = row?.id ?? row?._id;
        const task = scopeSentryId(id) &&
          completedScopeSentryTask(row, sourceProjectId, id);
        if (task) sources.set(id, { id, name: task.name });
        continue;
      }
      const name = assetText(row?.name, 160);
      const id = sourceDimension === "project" ? row?.id : name;
      if (
        !name || typeof id !== "string" ||
        (sourceDimension === "project" && !/^[a-f\d]{24}$/i.test(id))
      ) continue;
      sources.set(id, { id, name });
    }
    if (completed) {
      context.bindResponseSource?.(sourceCurrent, async () =>
        await current() &&
        await context.authorizeInventoryConnectorCall!({ name, args: call }) &&
        await context.authorizeSavedResponse(name, text, classification) &&
        await current());
    }
    return { sources: [...sources.values()], page };
  } catch {
    return unavailable;
  }
}

export async function executeOperatorScopeSentryImport(
  baseDir: string,
  ref: OperatorRunRef,
  args: Record<string, unknown>,
  connector: ScopeSentryConnector | undefined,
  context: OperatorRunToolContext | undefined,
  confirm: (message: string) => Promise<boolean>,
  webContainment?: boolean,
) {
  const dimension = args.sourceDimension;
  const completed = dimension === "completed_task";
  const sourceProjectId = args.sourceProjectId;
  const sourceId = assetText(args.sourceSelection, 160);
  const page = args.page ?? 1;
  const pageCount = args.pageCount === undefined ? 1 : args.pageCount;
  const { requestId } = args;
  const revision = ref.revision;
  if (
    !context?.authenticatedOwnerSessionId || !context.authorizeOwnerRunCall ||
    !connector || ref.kind !== "sentinel" || revision === undefined ||
    (dimension !== "project" && dimension !== "task" && !completed) ||
    !sourceId ||
    ((dimension === "project" || completed) && !scopeSentryId(sourceId)) ||
    (completed
      ? !scopeSentryId(sourceProjectId)
      : sourceProjectId !== undefined) ||
    typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 ||
    page > 1000 ||
    typeof pageCount !== "number" || !Number.isSafeInteger(pageCount) ||
    pageCount < 1 || pageCount > 10 || page + pageCount - 1 > 1000 ||
    typeof requestId !== "string" ||
    !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/.test(requestId) ||
    Object.keys(args).some((key) =>
      ![
        "action",
        "kind",
        "id",
        "revision",
        "sourceDimension",
        "sourceSelection",
        "sourceProjectId",
        "page",
        "pageCount",
        "requestId",
      ].includes(key)
    ) ||
    !canFlowTo(context.inputClassification ?? "PUBLIC", "INTERNAL") ||
    !canFlowTo("INTERNAL", context.ceiling ?? "PUBLIC")
  ) return unavailable;
  const path = resolveSentinelCasePath(baseDir, ref.id);
  const runId = readSentinelRunIdForRevision(path, revision);
  if (!runId) return unavailable;
  const policy = readSentinelOperatingConstraints(path, runId);
  const selector = policy?.membership?.selector;
  if (
    !policy || selector?.kind !== "rules" || selector.organizationId ||
    !selector.rules.length
  ) {
    return unavailable;
  }
  const source = {
    dimension,
    sourceId,
    ...(typeof sourceProjectId === "string" && { sourceProjectId }),
    page,
    ...(pageCount > 1 && { pageCount }),
    caseId: ref.id,
    runId,
    revision,
    requestId,
  };
  const read = async () => {
    await assertOperatorSourceSnapshot(path);
    return loadSentinelGraph(await readSentinelChatSnapshot(path)).snapshot();
  };
  const original = connector.lookup();
  const connectionId = original?.connectionId;
  const connectionDigest = connectionId && fingerprintToolJson(connectionId);
  const connectorDigest = original?.inventorySourceDigest ?? connectionDigest;
  const exposed = () => {
    const live = connector.lookup();
    return live?.tools.includes(tool) &&
        live.connectionId === connectionId &&
        (!completed || (connectionId && live.tools.includes(taskDetailTool))) &&
        (live.classification === "PUBLIC" || live.classification === "INTERNAL")
      ? live.classification
      : undefined;
  };
  const classification = exposed();
  const current = async () => {
    if (
      !classification ||
      !canFlowTo(context.inputClassification ?? "PUBLIC", classification) ||
      !await context.authorizeOwnerRunCall?.(args)
    ) {
      return false;
    }
    const current = readSentinelOperatingConstraints(path, runId);
    return exposed() === classification &&
      readSentinelAssessment(path)?.revision === revision &&
      readSentinelRunIdForRevision(path, revision) === runId &&
      current?.version === policy.version && current.digest === policy.digest;
  };
  const fetchApproved = async (
    name: string,
    query: Record<string, unknown>,
  ) => {
    if (
      !classification || !await current() ||
      !await context.authorizeInventoryConnectorCall?.({ name, args: query }) ||
      !await current()
    ) return;
    const text = await connector.execute(name, query);
    return text && text.length <= 500_000 && await current() &&
        await context.authorizeSavedResponse(name, text, classification) &&
        await current()
      ? text
      : undefined;
  };
  const readCompletion = async () => {
    if (!completed || typeof sourceProjectId !== "string") return;
    const text = await fetchApproved(taskDetailTool, { id: sourceId });
    return text
      ? completedScopeSentryTask(JSON.parse(text), sourceProjectId, sourceId)
      : undefined;
  };
  const receipts = openSentinelInventoryPublicationReceipts<
    typeof source & {
      readonly previousDigest: string;
      readonly nextDigest: string;
      readonly completionDigest?: string;
      readonly sourcePagesDigest?: string;
      readonly sourceRecords?: number;
      readonly newEvidenceRecords?: number;
      readonly connectorDigest?: string;
      readonly policyDigest?: string;
      readonly policyVersion?: number;
      readonly publishedPolicyDigest?: string;
      readonly selectorDigest?: string;
      readonly classification?: ClassificationLevel;
    }
  >(baseDir, "scopesentry", (value) => value);
  const replay = () => {
    const saved = receipts.read(requestId);
    if (!saved) return;
    return Object.entries(source).every(([key, value]) =>
        saved[key as keyof typeof source] === value
      ) && saved.pageCount === source.pageCount && (!completed || (
        saved.classification === classification &&
        !!connectorDigest && saved.connectorDigest === connectorDigest &&
        saved.selectorDigest === fingerprintToolJson(selector)
      ))
      ? saved
      : unavailable;
  };
  const refresh = () => {
    try {
      refreshSentinelAssessment(path, webContainment);
    } catch {
      // Gateway refresh can ingest the already-published inventory.
    }
  };
  const bindReceipt = (receipt: {
    readonly policyDigest?: string;
    readonly policyVersion?: number;
    readonly publishedPolicyDigest?: string;
    readonly selectorDigest?: string;
  }) => {
    const sourceCurrent = () => {
      if (
        !classification || exposed() !== classification ||
        context.isOwnerSourceCurrent?.() === false ||
        !canFlowTo(context.inputClassification ?? "PUBLIC", classification)
      ) return false;
      if (!completed) return true;
      if (readSentinelAssessment(path)?.plan.runId !== runId) return false;
      const live = readSentinelOperatingConstraints(path, runId);
      if (
        !live ||
        fingerprintToolJson(live.membership?.selector ?? null) !==
          receipt.selectorDigest
      ) return false;
      if (
        live.digest === receipt.publishedPolicyDigest ||
        (live.digest === receipt.policyDigest &&
          live.version === receipt.policyVersion)
      ) return true;
      // A later publication may add assets under the same rules. Keep access
      // only if every originally reviewed member still has the same permissions.
      if (!receipt.policyVersion || !live.constraints.allowedAssetIds) {
        return false;
      }
      const published = readSentinelOperatingConstraintVersion(
        path,
        runId,
        receipt.policyVersion + 1,
      );
      if (
        !published?.constraints.allowedAssetIds ||
        published.digest !== receipt.publishedPolicyDigest
      ) return false;
      return digestSentinelOperatingConstraints({
            ...live.constraints,
            allowedAssetIds: published.constraints.allowedAssetIds,
          }) === published.digest &&
        published.constraints.allowedAssetIds.every((id) =>
          live.constraints.allowedAssetIds!.includes(id)
        );
    };
    const authorize = async () =>
      !!await context.authorizeOwnerRunCall?.(args) && sourceCurrent();
    if (completed) context.bindResponseSource?.(sourceCurrent, authorize);
    return authorize;
  };
  try {
    const prior = replay();
    if (prior !== undefined) {
      if (typeof prior === "string") return unavailable;
      const receiptAllowed = bindReceipt(prior);
      if (!await receiptAllowed()) return unavailable;
      // The HTTPS transport resolves the credential for every request. It may
      // rotate even on the original connection.
      if (completed && original?.inventorySourceDigest) {
        const query = { id: sourceId };
        if (
          !classification || !await context.authorizeInventoryConnectorCall?.({
            name: taskDetailTool,
            args: query,
          }) || !await receiptAllowed()
        ) return unavailable;
        const text = await connector.execute(taskDetailTool, query);
        if (
          !text || text.length > 500_000 || !await receiptAllowed() ||
          !await context.authorizeSavedResponse(
            taskDetailTool,
            text,
            classification,
          ) ||
          !await receiptAllowed()
        ) return unavailable;
        const task = completedScopeSentryTask(
          JSON.parse(text),
          sourceProjectId as string,
          sourceId,
        );
        if (!task || fingerprintToolJson(task) !== prior.completionDigest) {
          return unavailable;
        }
      }
      if (prior.status !== "pending") return { receipt: prior };
      return await withSentinelSourceSnapshotLock(baseDir, true, async () => {
        if (!await receiptAllowed()) return unavailable;
        if (digestSentinelSnapshot(await read()) !== prior.nextDigest) {
          return { receipt: prior };
        }
        if (!await receiptAllowed()) return unavailable;
        const {
          status: _status,
          createdAt: _created,
          updatedAt: _updated,
          ...binding
        } = prior;
        const receipt = receipts.reconcilePublished(binding);
        if (receipt) refresh();
        return { receipt: receipt ?? prior };
      });
    }
    if (!classification || !await current()) return unavailable;
    const previous = await read();
    const previousDigest = digestSentinelSnapshot(previous);
    if (
      !await confirm(
        `Allow this exact retained inventory query?\n${JSON.stringify(source)}`,
      )
    ) return declined;
    const completion = await readCompletion();
    if (completed && !completion) return unavailable;
    const pages = [];
    for (
      const kind of completed ? completedScopeSentryKinds : scopeSentryKinds
    ) {
      for (let pageIndex = page; pageIndex < page + pageCount; pageIndex++) {
        const query = {
          asset_type: kind,
          filter: completion
            ? { project: [completion.projectId], task: [completion.name] }
            : { [dimension]: [sourceId] },
          pageIndex,
          pageSize: 100,
        };
        const text = await fetchApproved(tool, query);
        if (!text) return unavailable;
        const data = JSON.parse(text);
        if (!Array.isArray(data?.list) || data.list.length > query.pageSize) {
          return unavailable;
        }
        if (
          completion &&
          !data.list.every((row: unknown) =>
            belongsToCompletedTask(row, completion.projectId, completion.taskId)
          )
        ) return unavailable;
        pages.push({ kind, page: pageIndex, text });
        if (data.list.length < query.pageSize) break;
      }
    }
    const completionDigest = completion && fingerprintToolJson(completion);
    const staged = stageScopeSentryInventory(
      previous,
      pages,
      { ...source, completionDigest },
      sentinelScopeMatcher(selector.rules),
    );
    if (!staged || !await current()) return unavailable;
    if (!staged.imported && !completed) return { imported: 0 };
    const nextDigest = digestSentinelSnapshot(staged.snapshot);
    // Publication refreshes the dynamic rule membership. Bind that one
    // expected policy transition as well as the pre-publication policy.
    const publishedMembership = completion && resolveSentinelCaseMembership(
      staged.snapshot,
      { caseId: ref.id, evidenceRevision: revision, selector },
    );
    if (completion && !publishedMembership) return unavailable;
    const binding = {
      ...source,
      previousDigest,
      nextDigest,
      ...(completion &&
        {
          completionDigest,
          connectorDigest,
          sourceRecords: staged.inScopeRecords,
          newEvidenceRecords: staged.imported,
          sourcePagesDigest: fingerprintToolJson(
            pages.map(({ kind, page, text }) => ({
              kind,
              page,
              digest: fingerprintToolJson(JSON.parse(text).list),
            })),
          ),
          policyDigest: policy.digest,
          policyVersion: policy.version,
          publishedPolicyDigest: digestSentinelOperatingConstraints({
            ...policy.constraints,
            allowedAssetIds: publishedMembership!.assetIds,
          }),
          selectorDigest: fingerprintToolJson(selector),
          classification,
        }),
    };
    if (
      !await confirm(
        `Approve this exact in-scope inventory update?\n${
          JSON.stringify({
            ...binding,
            sourceRecords: completion ? staged.inScopeRecords : staged.imported,
          })
        }`,
      )
    ) return declined;
    if (completion) {
      const rechecked = await readCompletion();
      if (
        !rechecked ||
        fingerprintToolJson(rechecked) !== binding.completionDigest
      ) return unavailable;
    }
    return await withSentinelSourceSnapshotLock(baseDir, true, async () => {
      if (!await current()) return unavailable;
      const saved = replay();
      if (saved !== undefined) {
        if (
          typeof saved === "string" ||
          (completed && saved.completionDigest !== binding.completionDigest) ||
          !await bindReceipt(saved)()
        ) {
          return unavailable;
        }
        return { receipt: saved };
      }
      if (digestSentinelSnapshot(await read()) !== previousDigest) {
        return unavailable;
      }
      await retainSentinelSourceSnapshot(
        baseDir,
        ref.id,
        previousDigest,
        previous,
      );
      if (
        digestSentinelSnapshot(await read()) !== previousDigest ||
        !await current()
      ) return unavailable;
      const admitted = receipts.admit(binding);
      if (!admitted) return unavailable;
      if (!admitted.admitted) {
        return await bindReceipt(admitted.receipt)()
          ? { receipt: admitted.receipt }
          : unavailable;
      }
      if (previousDigest !== nextDigest) {
        try {
          await publishSentinelInput(path, staged.snapshot, current);
        } catch {
          receipts.complete(binding, admitted.token, "failed");
          return unavailable;
        }
      }
      const receipt = receipts.complete(binding, admitted.token, "succeeded");
      if (receipt) refresh();
      return receipt && await bindReceipt(receipt)()
        ? { receipt, imported: staged.imported }
        : unavailable;
    });
  } catch {
    return unavailable;
  } finally {
    receipts.close();
  }
}
