import { zipSync } from "npm:fflate@0.8.3";
import { basename } from "@std/path";
import {safeMember} from "../../../core/image/structured_attachment.ts";
/**
 * Tidepool tool executor for orchestrator wiring.
 *
 * Dispatches tidepool_* tool calls to the appropriate TidePoolTools
 * method, validating inputs and formatting response strings.
 *
 * @module
 */

import type { TidePoolTools } from "./tools_canvas.ts";
import type { ComponentTree } from "../components.ts";

// ---------------------------------------------------------------------------
// Individual tool executors
// ---------------------------------------------------------------------------

async function renderStatus(
  tools: TidePoolTools,
  id: string,
  { description, scripted }: { description: string; scripted?: boolean },
) {
  const receipt = await tools.confirmDisplay?.(id)
    ? `The Tidepool window loaded ${description} in the chat Canvas. Iframe load acknowledged.`
    : `Submitted ${description} to Canvas. Iframe load is unconfirmed.`;
  const runtimeStatus = scripted ? " Script execution and interactions are unverified." : "";
  return receipt + runtimeStatus + " Output ID " + id + ".";
}

function executeTidepoolRenderComponent(
  tools: TidePoolTools,
  input: Record<string, unknown>,
): string | Promise<string> {
  const label = input.label;
  const tree = input.tree;
  if (typeof label !== "string" || label.length === 0) {
    return "Error: tidepool_render_component requires a non-empty 'label' argument.";
  }
  if (!tree || typeof tree !== "object") {
    return "Error: tidepool_render_component requires a 'tree' argument (object).";
  }
  const result = tools.renderComponent(label, tree as ComponentTree);
  if (!result.ok) return `Render error: ${result.error}`;
  const treeJson = JSON.stringify(tree);
  return renderStatus(tools, result.value, {
    description: `component tree "${label}" (${treeJson.length} chars)`,
  });
}

function executeTidepoolRenderHtml(
  tools: TidePoolTools,
  input: Record<string, unknown>,
): string | Promise<string> {
  const label = input.label;
  const html = input.html;
  if (typeof label !== "string" || label.length === 0) {
    return "Error: tidepool_render_html requires a non-empty 'label' argument.";
  }
  if (typeof html !== "string" || html.length === 0) {
    return "Error: tidepool_render_html requires a non-empty 'html' argument.";
  }
  const result = tools.renderHtml(label, html);
  if (!result.ok) return `Render error: ${result.error}`;
  return renderStatus(tools, result.value, {
    description: `HTML "${label}" (${html.length} chars)`,
    scripted: true,
  });
}

async function executeTidepoolRenderFile(
  tools: TidePoolTools,
  input: Record<string, unknown>,
): Promise<string> {
  const label = input.label;
  const filename = input.filename;
  const mime = input.mime;
  const files = input.files;
  let data = input.data;
  if (files != null && (!Array.isArray(files) || files.length > 0)) {
    if (data != null && data !== "" || mime !== "application/zip" ||
      typeof filename !== "string" || !filename.toLowerCase().endsWith(".zip") ||
      !Array.isArray(files) || files.length > 512) return "Choose a ZIP filename and up to 512 files.";
    const entries:Record<string,Uint8Array>=Object.create(null);
    let bytes=0;
    for(const item of files){
      if(!item || typeof item.path!=="string" || !safeMember(item.path) || Object.hasOwn(entries,item.path) || (typeof item.text==="string")===(typeof item.base64==="string")) return "Invalid or duplicate ZIP entry.";
      const value=typeof item.text==="string"?new TextEncoder().encode(item.text):Uint8Array.fromBase64(item.base64);
      bytes+=value.length;if(bytes>10*1024*1024)return "ZIP contents exceed 10 MB.";entries[item.path]=value;
    }
    data=zipSync(entries).toBase64();
  }
  if (typeof filename !== "string" || filename.length === 0) {
    return "Error: tidepool_render_file requires a non-empty 'filename' argument.";
  }
  if ((data == null || data === "") && filename.toLowerCase().endsWith(".stl")) {
    const name = basename(filename);
    const title = typeof label === "string" && label.length > 0 ? label : name;
    const saved = await tools.saveStl?.(filename);
    if (!saved?.ok) {
      return "Render error: " + (saved?.error ?? "Workspace STL rendering is unavailable.");
    }
    const result = tools.renderFile(title, { filename: name, mime: "model/stl", fileId: saved.value });
    if (!result.ok) return `Render error: ${result.error}`;
    return renderStatus(tools, result.value, { description: `file "${name}" (model/stl) as "${title}"` });
  }
  if (typeof label !== "string" || label.length === 0) {
    return "Error: tidepool_render_file requires a non-empty 'label' argument.";
  }
  if (typeof mime !== "string" || mime.length === 0) {
    return "Error: tidepool_render_file requires a non-empty 'mime' argument.";
  }
  if (typeof data !== "string" || data.length === 0) {
    return "Error: tidepool_render_file requires a non-empty 'data' argument.";
  }
  const result = tools.renderFile(label, { filename, mime, data });
  if (!result.ok) return `Render error: ${result.error}`;
  return renderStatus(tools, result.value, {
    description: `file "${filename}" (${mime}) as "${label}"`,
  });
}

function executeTidepoolUpdate(
  tools: TidePoolTools,
  input: Record<string, unknown>,
): string {
  const componentId = input.component_id;
  const props = input.props;
  if (typeof componentId !== "string" || componentId.length === 0) {
    return "Error: tidepool_update requires a non-empty 'component_id' argument.";
  }
  if (!props || typeof props !== "object") {
    return "Error: tidepool_update requires a 'props' argument (object).";
  }
  const result = tools.update(componentId, props as Record<string, unknown>);
  if (!result.ok) return `Update error: ${result.error}`;
  return `Component ${componentId} updated.`;
}

// ---------------------------------------------------------------------------
// Tool executor factory
// ---------------------------------------------------------------------------

/**
 * Create a tool executor for Tidepool canvas tools.
 *
 * Returns null for non-tidepool tool names (allowing chaining).
 * Returns an error string if Tidepool is not connected.
 *
 * @param getTools - Lazy getter returning TidePoolTools or undefined if not connected
 * @returns An executor function: (name, input) => Promise<string | null>
 */
export function createTidepoolToolExecutor(
  getTools: () => TidePoolTools | undefined,
): (name: string, input: Record<string, unknown>) => Promise<string | null> {
  // deno-lint-ignore require-await
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    if (!name.startsWith("tidepool_")) return null;

    const tools = getTools();
    if (!tools) {
      return "Tidepool is not connected. Visual workspace is unavailable.";
    }

    switch (name) {
      case "tidepool_output":
        try {
          return await tools.manageCanvasOutput?.(input) ?? "Canvas output unavailable.";
        } catch (error) {
          return "Error: " + (error instanceof Error ? error.message : "Canvas change failed.");
        }
      case "tidepool_render_component":
        return executeTidepoolRenderComponent(tools, input);
      case "tidepool_render_html":
        return executeTidepoolRenderHtml(tools, input);
      case "tidepool_render_file":
        return executeTidepoolRenderFile(tools, input);
      case "tidepool_resize": {
        const width = input.width_percent;
        if (
          typeof width !== "number" || !Number.isInteger(width) || width < 0 ||
          width > 100
        ) {
          return "Error: width_percent must be a whole percentage from 0 to 100.";
        }
        tools.resize(width);
        return width
          ? `Requested a Canvas width of ${width}%.`
          : "Requested Canvas collapse.";
      }
      case "tidepool_update":
        return executeTidepoolUpdate(tools, input);
      case "tidepool_clear": {
        const result = tools.clear();
        if (!result.ok) return `Clear error: ${result.error}`;
        return "Tidepool canvas cleared.";
      }
      default:
        return null;
    }
  };
}
