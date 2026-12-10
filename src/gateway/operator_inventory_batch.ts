/**
 * Review and commit one exact, source-scoped inventory batch.
 * @module
 */

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { OperatorRunRef } from "../core/operator_runs.ts";
import { canFlowTo } from "../core/types/classification.ts";
import { openSentinelAssetDiscoveryStore } from "../sentinel/asset_discovery_store.ts";
import {
  readSentinelAssessment,
  readSentinelAssessmentRevision,
  refreshSentinelAssessment,
  withSentinelAssessmentWriteLock,
} from "../sentinel/assessment_store.ts";
import { resolveSentinelCasePath } from "../sentinel/cases.ts";
import {
  MAX_SNAPSHOT_BYTES,
  readSentinelChatSnapshot,
} from "../sentinel/chat_mode.ts";
import { loadSentinelGraph } from "../sentinel/graph.ts";
import {
  normalizeSentinelWithdrawalHost,
  proposeSentinelInventoryHostWithdrawal,
} from "../sentinel/inventory_host_withdrawal.ts";
import { openSentinelInventoryPublicationReceipts } from "../sentinel/inventory_publication_receipts.ts";
import { publishSentinelInput } from "../sentinel/published_input.ts";
import {
  digestSentinelSnapshot,
  retainSentinelSourceSnapshot,
} from "../sentinel/shared_inventory.ts";
import {
  assertOperatorSourceSnapshot,
  assertOperatorSourceSnapshotInfo,
  withSentinelSourceSnapshotLock,
} from "../sentinel/source_snapshot_lock.ts";
import { verifyPendingSentinelDiscovery } from "./sentinel_asset_discoveries.ts";
import {
  authorizeInventoryImpact,
  type BatchAssetRef,
  inventoryBatchImpact,
  inventoryImpactCases,
} from "./operator_inventory_batch_impact.ts";
import type { OperatorRunToolContext } from "./operator_run_tool.ts";

const unavailable =
  "Error: The exact inventory batch or authorized impact preview is unavailable.";
const sha = /^[a-f0-9]{64}$/;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
type Store = ReturnType<typeof openSentinelAssetDiscoveryStore>;
type Snapshot = ReturnType<ReturnType<typeof loadSentinelGraph>["snapshot"]>;
interface WithdrawalBinding {
  requestId: string;
  sourceCaseId: string;
  revision: number;
  previewDigest: string;
  hosts: string[];
  previousDigest: string;
  nextDigest: string;
  withdrawn: { host: string; assetId: string }[];
}
function canonicalSelection(args: Record<string, unknown>) {
  const publication = args.discoveryIds !== undefined;
  if (publication === (args.hosts !== undefined)) return;
  const raw = publication ? args.discoveryIds : args.hosts;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 8) return;
  const ids: string[] = [];
  for (const item of raw) {
    const id = publication
      ? typeof item === "string" &&
        /^asset-discovery:[a-f0-9]{64}$/.test(item) && item
      : normalizeSentinelWithdrawalHost(item);
    if (!id || ids.includes(id)) return;
    ids.push(id);
  }
  return { publication, ids: ids.sort() };
}

function planItems(
  original: Snapshot,
  input: NonNullable<ReturnType<typeof canonicalSelection>>,
  baseDir: string,
  caseId: string,
  revision: number,
  store: Store,
) {
  const refs: BatchAssetRef[] = [];
  if (input.publication) {
    const items = [];
    const graph = loadSentinelGraph(original);
    for (const id of input.ids) {
      const record = store.get(id);
      if (
        !record || record.sourceCaseId !== caseId ||
        record.evidenceRevision !== revision ||
        !verifyPendingSentinelDiscovery(baseDir, record, graph)
      ) return;
      const { version, claim, sourceDigest, taskId, graphFactSource } = record;
      refs.push({
        id,
        assetIds: claim.kind === "relationship"
          ? [claim.assetId, claim.to]
          : [claim.assetId],
      });
      items.push({
        id,
        version,
        taskId,
        sourceDigest,
        claim,
        ...(graphFactSource && { graphFactSource }),
      });
    }
    return { items, refs, snapshot: original, withdrawn: [] };
  }
  let snapshot = original;
  const items = [];
  const withdrawn = [];
  for (const host of input.ids) {
    const change = proposeSentinelInventoryHostWithdrawal(snapshot, host);
    if (!change) return;
    const { assetId, removedEdges, detachedChildIds } = change;
    // Moving from one reviewed snapshot to the next also rejects aliases that select the same asset twice.
    refs.push({ id: host, assetIds: [assetId, ...detachedChildIds] });
    items.push({ host, assetId, removedEdges, detachedChildIds });
    withdrawn.push({ host, assetId });
    snapshot = change.snapshot;
  }
  return { items, refs, snapshot, withdrawn };
}

export async function executeOperatorInventoryBatch(
  baseDir: string,
  ref: OperatorRunRef,
  args: Record<string, unknown>,
  context: OperatorRunToolContext,
  confirm: (message: string) => Promise<boolean>,
  webContainmentConfigured?: boolean,
) {
  const input = canonicalSelection(args);
  const applying = args.action === "apply_inventory_batch";
  const { id: caseId, revision } = ref;
  if (
    !input || ref.kind !== "sentinel" || !revision ||
    !Number.isSafeInteger(revision) || revision < 1
  ) return unavailable;
  if (
    !context.authenticatedOwnerSessionId || !context.authorizeOwnerRunCall ||
    !canFlowTo("INTERNAL", context.ceiling ?? "PUBLIC") ||
    !canFlowTo(context.inputClassification ?? "PUBLIC", "INTERNAL")
  ) return unavailable;
  const fields = [
    "action",
    "kind",
    "id",
    "revision",
    input.publication ? "discoveryIds" : "hosts",
  ];
  if (applying) {
    fields.push("requestId", "previewDigest");
    if (
      typeof args.requestId !== "string" ||
      !uuid.test(args.requestId) || typeof args.previewDigest !== "string" ||
      !sha.test(args.previewDigest)
    ) return unavailable;
  }
  if (Object.keys(args).some((key) => !fields.includes(key))) {
    return unavailable;
  }
  const selection = input;
  const selectedRevision = revision;
  const owner = context.authorizeOwnerRunCall;
  const path = resolveSentinelCasePath(baseDir, caseId);
  function revisionDigest() {
    try {
      const saved = readSentinelAssessmentRevision(path, selectedRevision);
      const snapshot = saved?.result?.sharedGraph.snapshot;
      return snapshot && digestSentinelSnapshot(snapshot);
    } catch {
      return undefined;
    }
  }
  if (!await owner(args)) return unavailable;
  const selectedDigest = revisionDigest();
  const sourceCurrent = () =>
    !!selectedDigest &&
    context.authorizeSentinelCaseRead?.(caseId, selectedRevision) !== false &&
    revisionDigest() === selectedDigest;
  if (!sourceCurrent()) return unavailable;
  const store = openSentinelAssetDiscoveryStore(baseDir);
  const read = async () => {
    await assertOperatorSourceSnapshot(path);
    return loadSentinelGraph(await readSentinelChatSnapshot(path)).snapshot();
  };
  async function proposal() {
    if (
      selection.publication &&
      !await owner({
        action: "discovery_proposals",
        kind: "sentinel",
        id: caseId,
        revision,
      })
    ) return;
    const scopes = inventoryImpactCases(baseDir);
    if (
      !scopes.some((s) => s.caseId === caseId && s.revision === revision) ||
      !await authorizeInventoryImpact(scopes, context)
    ) return;
    const state = readSentinelAssessment(path);
    if (
      !state?.result?.sharedGraph.snapshot ||
      (selection.publication && !state.active)
    ) return;
    const original = await read();
    const previousDigest = digestSentinelSnapshot(original);
    const change = planItems(
      original,
      selection,
      baseDir,
      caseId,
      selectedRevision,
      store,
    );
    if (!change) return;
    const impacts = () =>
      inventoryBatchImpact(
        baseDir,
        scopes,
        caseId,
        selectedRevision,
        original,
        change.refs,
        selection.publication,
      );
    const affected = impacts();
    if (!affected) return;
    const body = {
      sourceCaseId: caseId,
      revision,
      operation: selection.publication
        ? "publish_discoveries"
        : "withdraw_hosts",
      previousDigest,
      ...(selection.publication
        ? {}
        : { nextDigest: digestSentinelSnapshot(change.snapshot) }),
      items: change.items,
      references: affected,
    };
    const preview = {
      ...body,
      previewDigest: createHash("sha256").update(JSON.stringify(body)).digest(
        "hex",
      ),
    };
    if (
      JSON.stringify({ preview, _classification: "INTERNAL" }).length > 7900
    ) return;
    function current() {
      try {
        if (!sourceCurrent()) return false;
        const inaccessible = scopes.some(({ caseId, revision }) =>
          context.authorizeSentinelCaseRead?.(caseId, revision) === false
        );
        if (
          inaccessible ||
          !isDeepStrictEqual(scopes, inventoryImpactCases(baseDir))
        ) return false;
        if (!isDeepStrictEqual(affected, impacts())) return false;
        const file = Deno.lstatSync(path);
        assertOperatorSourceSnapshotInfo(file, path);
        if (file.size > MAX_SNAPSHOT_BYTES) return false;
        const graph = loadSentinelGraph(
          JSON.parse(Deno.readTextFileSync(path)),
        );
        if (digestSentinelSnapshot(graph.snapshot()) !== previousDigest) {
          return false;
        }
        if (!selection.publication) return true;
        if (!readSentinelAssessment(path)?.active) return false;
        // A cached preview can outlive the originating journal handle.
        const live = openSentinelAssetDiscoveryStore(baseDir);
        try {
          return selection.ids.every((id) => {
            const record = live.get(id);
            return record?.sourceCaseId === caseId &&
              record.evidenceRevision === revision &&
              verifyPendingSentinelDiscovery(baseDir, record, graph);
          });
        } finally {
          live.close();
        }
      } catch {
        return false;
      }
    }
    async function permits() {
      if (
        selection.publication &&
        !await owner({
          action: "discovery_proposals",
          kind: "sentinel",
          id: caseId,
          revision,
        })
      ) return false;
      if (
        !await owner(args) || !await authorizeInventoryImpact(scopes, context)
      ) return false;
      const output = JSON.stringify({ preview, _classification: "INTERNAL" });
      if (
        !await context.authorizeSavedResponse(
          "operator_runs",
          output,
          "INTERNAL",
        )
      ) return false;
      return current();
    }
    return { original, change, preview, current, permits };
  }
  const refresh = () => {
    try {
      refreshSentinelAssessment(path, webContainmentConfigured);
    } catch {
      /* The published snapshot remains available for coordinator refresh. */
    }
  };
  try {
    if (!applying) {
      const plan = await proposal();
      if (!plan || !await plan.permits()) return unavailable;
      context.bindResponseSource?.(plan.current, plan.permits);
      return { preview: plan.preview };
    }
    const authorizeReceipt = async () =>
      sourceCurrent() && await owner(args) && await owner({
        action: input.publication ? "discovery_proposals" : "inventory",
        kind: "sentinel",
        id: caseId,
        revision,
      }) && sourceCurrent();
    if (!await authorizeReceipt()) return unavailable;
    context.bindResponseSource?.(sourceCurrent, authorizeReceipt);
    const requestId = (args.requestId as string).toLowerCase();
    const binding = {
      requestId,
      sourceCaseId: caseId,
      revision,
      previewDigest: args.previewDigest as string,
    };
    const receipts = openSentinelInventoryPublicationReceipts<
      WithdrawalBinding
    >(baseDir, "batch", (receipt) => receipt);
    try {
      const replay = async () => {
        const publication = store.readPublication(requestId);
        const withdrawal = receipts.read(requestId);
        const prior = publication ?? withdrawal;
        if (!prior) return;
        if (
          !await authorizeReceipt() ||
          prior.sourceCaseId !== caseId || prior.revision !== revision ||
          prior.previewDigest !== args.previewDigest ||
          (selection.publication
            ? !isDeepStrictEqual(publication?.discoveryIds, selection.ids)
            : !isDeepStrictEqual(withdrawal?.hosts, selection.ids))
        ) return unavailable;
        if (!withdrawal || withdrawal.status !== "pending") {
          return { receipt: prior };
        }
        const currentDigest = digestSentinelSnapshot(await read());
        const observed = currentDigest === withdrawal.nextDigest
          ? "succeeded"
          : currentDigest === withdrawal.previousDigest
          ? "failed"
          : undefined;
        if (!observed) return { receipt: withdrawal };
        const {
          status: _status,
          createdAt: _created,
          updatedAt: _updated,
          ...saved
        } = withdrawal;
        const receipt = receipts.reconcilePublished(saved, observed);
        if (receipt?.status === "succeeded") refresh();
        return { receipt: receipt ?? withdrawal };
      };
      const prior = await withSentinelSourceSnapshotLock(baseDir, true, replay);
      if (prior !== undefined) return prior;
      const plan = await proposal();
      if (
        !plan || plan.preview.previewDigest !== args.previewDigest ||
        !await plan.permits()
      ) return unavailable;
      if (
        !await confirm(
          `Approve this exact Sentinel inventory batch?\n${
            JSON.stringify(plan.preview)
          }`,
        )
      ) return "Error: The operator declined the run action.";
      return await withSentinelSourceSnapshotLock(baseDir, true, async () => {
        const prior = await replay();
        if (prior !== undefined) return prior;
        const live = await proposal();
        if (
          !live || live.preview.previewDigest !== binding.previewDigest ||
          !await live.permits()
        ) return unavailable;
        if (input.publication) {
          const receipt = withSentinelAssessmentWriteLock(path, (state) => {
            if (!state?.active || state.revision !== revision) return;
            return store.publishPending({
              ...binding,
              discoveryIds: input.ids,
            });
          });
          return receipt && await authorizeReceipt()
            ? { receipt }
            : unavailable;
        }
        const request = {
          ...binding,
          hosts: input.ids,
          previousDigest: live.preview.previousDigest,
          nextDigest: digestSentinelSnapshot(live.change.snapshot),
          withdrawn: live.change.withdrawn,
        };
        await retainSentinelSourceSnapshot(
          baseDir,
          caseId,
          request.previousDigest,
          live.original,
        );
        if (!await live.permits()) return unavailable;
        const admitted = receipts.admit(request);
        if (!admitted?.admitted) return unavailable;
        let status: "succeeded" | "failed" = "failed";
        try {
          await publishSentinelInput(path, live.change.snapshot, live.permits);
          status = "succeeded";
        } catch {
          /* Retain the failed receipt, along with the prior source evidence. */
        }
        const receipt = receipts.complete(request, admitted.token, status);
        if (status === "succeeded") {
          refresh();
        }
        return receipt && await authorizeReceipt() ? { receipt } : unavailable;
      });
    } finally {
      receipts.close();
    }
  } catch {
    return unavailable;
  } finally {
    store.close();
  }
}
