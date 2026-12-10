/**
 * Copies canvas state for a conversation branch.
 *
 * @module
 */

import type { ConversationRecord } from "../../../core/conversation/mod.ts";
import {
  type CanvasWorkspace,
  loadCanvasWorkspace,
  type SavedOutput,
} from "../../../tools/tidepool/canvas_workspace.ts";

/** Older workspaces kept version bytes but did not date them. Pair the
 * successful tool receipts with those versions, in execution order. */
function legacyCanvasTimes(
  records: readonly ConversationRecord[],
  versions: readonly SavedOutput[],
  boundary: ConversationRecord,
) {
  const starts = new Map<string, number[]>();
  const levels = new Map<string, ConversationRecord["classification"][]>();
  const ends = new Map<string, number[]>();
  const live = new Map<string, SavedOutput>();
  const first = new Map<string, SavedOutput>();
  for (const item of versions) {
    if (!first.has(item.message.id)) first.set(item.message.id, item);
  }
  function mark(map: Map<string, number[]>, id: string, at: number) {
    const dates = map.get(id) ?? [];
    dates.push(at);
    map.set(id, dates);
  }
  for (const row of records) {
    if (row.role !== "tool_call" || !row.tool_name?.startsWith("tidepool_")) {
      continue;
    }
    const timestamp = Date.parse(row.timestamp);
    const at = row.sequence > boundary.sequence
      ? Math.max(timestamp, Date.parse(boundary.timestamp) + 1)
      : timestamp;
    const end = (id: string) => {
      if (live.delete(id)) mark(ends, id, at);
    };
    const start = (id: string) => {
      const item = first.get(id);
      if (!item) return;
      mark(starts, id, at);
      const classifications = levels.get(id) ?? [];
      classifications.push(row.classification);
      levels.set(id, classifications);
      live.set(id, item);
      if (live.size > 50) end(live.keys().next().value!);
    };
    if (row.tool_name.startsWith("tidepool_render_")) {
      const id = / Output ID ([\w-]+)\.$/.exec(row.content)?.[1];
      if (id) start(id);
      else if (/^(The Tidepool window loaded |Submitted )/.test(row.content)) {
        const item = versions.find(({ message }) =>
          !starts.has(message.id) &&
          message.type === row.tool_name!.replace("tidepool_", "canvas_") &&
          (message.label === row.tool_args?.label ||
            row.content.includes('"' + message.label + '"'))
        );
        if (item) start(item.message.id);
      }
    } else if (
      row.tool_name === "tidepool_clear" &&
      row.content === "Tidepool canvas cleared."
    ) {
      for (const id of live.keys()) end(id);
    } else if (row.tool_name === "tidepool_output") {
      const match = /^(Updated|Restored|Deleted) Canvas output ([\w-]+)$/.exec(
        row.content,
      );
      if (!match) continue;
      end(match[2]);
      if (match[1] !== "Deleted") start(match[2]);
    } else if (
      row.tool_name === "tidepool_update" &&
      /^Component .+ updated\.$/.test(row.content)
    ) {
      const component = [...live.values()].findLast((item) =>
        item.message.type === "canvas_render_component"
      );
      if (component) {
        end(component.message.id);
        start(component.message.id);
      }
    }
  }
  return { starts, ends, levels };
}

/** Take an independent copy of the versions available at the selected message. */
export function branchCanvas(
  saved: string | null,
  records: readonly ConversationRecord[],
  boundary: ConversationRecord,
): CanvasWorkspace {
  const workspace = loadCanvasWorkspace(saved);
  const versions = [...workspace.history, ...workspace.active];
  const cutoff = Date.parse(boundary.timestamp);
  const times = legacyCanvasTimes(records, versions, boundary);
  const index = new Map<string, number>();
  const stillPresent = new Set(workspace.active.map((item) => item.message.id));
  const active = new Map<string, SavedOutput>();
  const result: CanvasWorkspace = { active: [], history: [] };
  for (const [i, item] of versions.entries()) {
    const id = item.message.id;
    const n = index.get(id) ?? 0;
    index.set(id, n + 1);
    const start = times.starts.get(id)?.[n];
    const createdAt = item.createdAt === cutoff
      ? (start ?? cutoff)
      : item.createdAt ?? start;
    if (createdAt === undefined || createdAt > cutoff) continue;
    const end = i < workspace.history.length
      ? times.ends.get(id)?.[n]
      : undefined;
    const removedAt = item.removedAt === cutoff
      ? (end ?? cutoff)
      : item.removedAt ?? end;
    // An older workspace can retain a replacement without a date or a tool
    // receipt. The most recent evidenced revision was live at the boundary.
    const previous = active.get(id);
    if (previous) {
      result.history.push({ ...previous, removedAt: createdAt });
      active.delete(id);
    }
    const copy = {
      message: item.message,
      taint: item.taint ?? times.levels.get(id)?.[n],
      createdAt,
    };
    if (removedAt !== undefined && removedAt <= cutoff) {
      result.history.push({ ...copy, removedAt });
    } else if (stillPresent.has(id) || removedAt !== undefined) {
      active.set(id, copy);
    } else result.history.push(copy); // Undated historical deletion in an older workspace.
  }
  result.active = [...active.values()].sort((a, b) =>
    a.createdAt! - b.createdAt!
  );
  return result;
}
