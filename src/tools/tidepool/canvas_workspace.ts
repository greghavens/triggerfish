/**
 * Loads saved canvas outputs and records changes to the workspace.
 *
 * @module
 */

import type { CanvasMessage, CanvasOutput } from "./canvas_protocol.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  maxClassification,
} from "../../core/types/classification.ts";

export interface SavedOutput {
  readonly message: CanvasOutput;
  readonly version?: number;
  readonly taint?: ClassificationLevel;
  readonly createdAt?: number;
  readonly removedAt?: number;
}

export interface CanvasWorkspace {
  active: SavedOutput[];
  history: SavedOutput[];
}

// Keep version numbers stable after older payloads are evicted.
const encodedSizes = new WeakMap<SavedOutput, number>();
function trimHistory(history: SavedOutput[]) {
  let bytes = 0;
  for (let index = history.length - 1; index >= 0; index--) {
    const item = history[index];
    let size = encodedSizes.get(item);
    if (size === undefined) {
      size = new TextEncoder().encode(JSON.stringify(item)).byteLength;
      encodedSizes.set(item, size);
    }
    bytes += size;
    if (bytes > 16 * 1024 * 1024 || history.length - index > 100) {
      history.splice(0, index + 1);
      return;
    }
  }
}

export function loadCanvasWorkspace(saved: string | null): CanvasWorkspace {
  const data = saved ? JSON.parse(saved) : [];
  // The original named-chat format was an array of active renders.
  const workspace: CanvasWorkspace = Array.isArray(data)
    ? { active: data.map((message) => ({ message })), history: [] }
    : data;
  const versions = new Map<string, number>();
  for (const rows of [workspace.history, workspace.active]) {
    rows.forEach((row, index) => {
      const id = row.message.id;
      const version = row.version ?? (versions.get(id) ?? 0) + 1;
      if (!row.version) rows[index] = { ...row, version };
      versions.set(id, version);
    });
  }
  trimHistory(workspace.history);
  return workspace;
}

export function changeCanvasOutput(
  workspace: CanvasWorkspace,
  input: Record<string, unknown>,
  taint: ClassificationLevel,
): { result: string; event?: CanvasMessage } {
  const visible = (item: SavedOutput) =>
    canFlowTo(item.taint ?? "PUBLIC", taint);
  const { action, id, version } = input;
  const { active, history } = workspace;
  const now = Date.now();
  if (action === "list") {
    const ids = new Set(
      [...active, ...history].filter(visible).map((item) => item.message.id),
    );
    return {
      result: JSON.stringify(Array.from(ids, (id) => {
        const versions = history.filter((item) => item.message.id === id);
        const live = active.find((item) =>
          item.message.id === id && visible(item)
        );
        const previous = versions.findLast(visible);
        return {
          id,
          label: (live ?? previous)!.message.label,
          active: !!live,
          versions: versions.flatMap((item, index) =>
            visible(item) ? [item.version ?? index + 1] : []
          ),
          currentVersion: live ? live.version ?? versions.length + 1 : undefined,
        };
      })),
    };
  }
  if (typeof id !== "string") throw Error("Choose a Canvas output ID.");
  const index = active.findIndex((item) => item.message.id === id);
  const current = active[index];
  if (current && !visible(current)) throw Error("Canvas output unavailable.");
  const versions = history.filter((item) => item.message.id === id);
  let next: CanvasOutput;
  if (action === "restore") {
    const previous = version === undefined ? versions.at(-1)
      : versions.find((item, i) => (item.version ?? i + 1) === version);
    if (!previous || !visible(previous)) {
      throw Error("Canvas version unavailable.");
    }
    next = previous.message;
  } else {
    if (!current) throw Error("Canvas output unavailable.");
    if (action === "delete") {
      history.push({ ...current, removedAt: now });
      active.splice(index, 1);
      trimHistory(history);
      return {
        event: { type: "canvas_remove", outputId: id },
        result: "Deleted Canvas output " + id,
      };
    }
    if (action !== "update") throw Error("Unknown Canvas action.");
    const output = current.message;
    if (output.type === "canvas_render_html") {
      if (typeof input.old_text === "string" && input.old_text.length) {
        const old = input.old_text;
        if (
          typeof input.new_text !== "string" ||
          !output.html.includes(old) ||
          output.html.indexOf(old) !== output.html.lastIndexOf(old)
        ) throw Error("Expected exactly one matching passage in this output.");
        next = {
          ...output,
          html: output.html.replace(old, () => input.new_text as string),
        };
      } else if (typeof input.html === "string" && input.html.length) {
        next = { ...output, html: input.html };
      } else throw Error("Supply old_text and new_text, or html.");
    } else if (
      output.type === "canvas_render_component" && input.tree &&
      typeof input.tree === "object" && "root" in input.tree && input.tree.root
    ) {
      next = { ...output, tree: input.tree as typeof output.tree };
    } else if (
      output.type === "canvas_render_file" && typeof input.data === "string" &&
      input.data.length
    ) {
      Uint8Array.fromBase64(input.data);
      next = { ...output, fileId: undefined, data: input.data };
    } else {throw Error(
        "Supply the updated component tree or base64 file data.",
      );}
  }
  if (
    action === "update" && current &&
    JSON.stringify(next) === JSON.stringify(current.message)
  ) {
    return { result: "Canvas output " + id + " already contains this change." };
  }
  const nextVersion = (current?.version ?? versions.at(-1)?.version ?? versions.length + (current ? 1 : 0)) + 1;
  if (current) {
    history.push({ ...current, removedAt: now });
    active[index] = { message: next, version: nextVersion, taint, createdAt: now };
  } else active.push({ message: next, version: nextVersion, taint, createdAt: now });
  trimHistory(history);
  return {
    event: current ? { type: "canvas_replace", output: next } : next,
    result:
      (action === "restore"
        ? "Restored Canvas output "
        : "Updated Canvas output ") + id,
  };
}

export function applyCanvasMessage(
  workspace: CanvasWorkspace,
  event: CanvasMessage,
  taint?: ClassificationLevel,
) {
  const { active, history } = workspace;
  const now = Date.now();
  if ("id" in event) {
    active.push({ message: event, version: 1, taint, createdAt: now });
    if (active.length > 50) {
      history.push({ ...active.shift()!, removedAt: now });
    }
  } else if (event.type === "canvas_clear") {
    history.push(...active.map((item) => ({ ...item, removedAt: now })));
    active.length = 0;
  } else if (event.type === "canvas_resize") {
    const item = active.at(-1);
    if (item) {
      active[active.length - 1] = {
        ...item,
        message: { ...item.message, widthPercent: event.widthPercent },
      };
    }
  } else if (event.type === "canvas_update") {
    const index = active.findLastIndex((item) =>
      item.message.type === "canvas_render_component"
    );
    const item = active[index];
    if (item?.message.type === "canvas_render_component") {
      history.push({ ...item, removedAt: now });
      active[index] = {
        createdAt: now,
        version: (item.version ?? 1) + 1,
        message: { ...item.message, tree: event.tree },
        taint: maxClassification(taint ?? "PUBLIC", item.taint ?? "PUBLIC"),
      };
    }
  }
  trimHistory(history);
}
