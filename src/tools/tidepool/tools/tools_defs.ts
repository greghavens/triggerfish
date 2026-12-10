/**
 * Tidepool tool definitions and system prompt.
 *
 * Defines the A2UI canvas tool schemas (tidepool_render_component,
 * tidepool_render_html, tidepool_render_file, tidepool_update,
 * tidepool_clear) and the LLM system prompt section.
 *
 * Separated from the tools (`tools_canvas.ts`, `tools_legacy.ts`) and
 * executor (`tools_executor.ts`) for lighter type-only imports.
 *
 * @module
 */

import type { ToolDefinition } from "../../../core/types/tool.ts";

const canvasHtmlEnvironment =
  "Canvas HTML runs in a sandboxed iframe with an opaque origin. Use inline JavaScript and keep interaction state in memory for the lifetime of the page. The frame cannot use sessionStorage, localStorage, IndexedDB, cookies, or the parent page's DOM. Update the DOM in place to start a new round or reset an app.";

function buildRenderComponentDef(): ToolDefinition {
  return {
    name: "tidepool_render_component",
    description: "Render a visual component tree in the Tidepool canvas. " +
      "The tree is broadcast to all connected Tidepool clients and displayed in the canvas panel.",
    parameters: {
      label: {
        type: "string",
        description:
          "Short label shown in the chat timeline (e.g. 'Dashboard', 'Results')",
        required: true,
      },
      tree: {
        type: "object",
        description:
          "Component tree object: { root: { type, id, props, children? }, version }",
        required: true,
      },
    },
  };
}

function buildRenderHtmlDef(): ToolDefinition {
  return {
    name: "tidepool_render_html",
    description: "Create a new saved HTML or SVG output in the Tidepool Canvas when the user requests a new deliverable. " +
      "Use tidepool_output to revise an existing item. " + canvasHtmlEnvironment +
      " A frame-load receipt confirms only the iframe load event. It does not verify scripts or interactions.",
    parameters: {
      label: {
        type: "string",
        description: "Short label shown in the chat timeline",
        required: true,
      },
      html: {
        type: "string",
        description: "Raw HTML or SVG string to render",
        required: true,
      },
    },
  };
}

/** Build parameter definitions for the tidepool_render_file tool. */
function buildRenderFileParams(): ToolDefinition["parameters"] {
  return {
    label: {
      type: "string",
      description: "Short label shown in the chat timeline. Defaults to the filename for a workspace STL.",
    },
    filename: {
      type: "string",
      description: "Workspace path for an STL (e.g. 'scratch/part.stl'), or the original filename for an inline file.",
      required: true,
    },
    mime: {
      type: "string",
      description:
        "MIME type for inline files (e.g. 'image/png', 'application/pdf', 'text/plain'). Inferred for a workspace STL.",
    },
    files:{type:"array",description:"Supply this only for a downloadable ZIP. Use relative filenames to retain project directories.",items:{type:"object",required:["path"],properties:{path:{type:"string"},text:{type:"string"},base64:{type:"string"}}}},
    data: {
      type: "string",
      description: "Base64-encoded data for an inline file. Omit for a workspace STL. Use files to create a ZIP.",
    },
  };
}

function buildRenderFileDef(): ToolDefinition {
  return {
    name: "tidepool_render_file",
    description:
      "Render a file with preview and download in the Tidepool canvas. " +
      "Supply only the workspace filename to show an STL. Also supports inline images, PDFs, GLB meshes, text/code files, and archives.",
    parameters: buildRenderFileParams(),
  };
}

function buildUpdateDef(): ToolDefinition {
  return {
    name: "tidepool_update",
    description:
      "Update a single component's props by ID in the current Tidepool canvas tree.",
    parameters: {
      component_id: {
        type: "string",
        description: "The unique ID of the component to update",
        required: true,
      },
      props: {
        type: "object",
        description: "New props to merge into the component",
        required: true,
      },
    },
  };
}

function buildClearDef(): ToolDefinition {
  return {
    name: "tidepool_clear",
    description: "Clear the Tidepool canvas, removing all rendered content.",
    parameters: {},
  };
}

/** Get Tidepool A2UI tool definitions for the agent orchestrator. */
export function buildTidepoolToolDefinitions(): readonly ToolDefinition[] {
  return [
    {
      name: "tidepool_output",
      description: "Update, delete, or restore an exact saved Canvas output when the current request calls for that action. Use the ID and source already supplied in Saved results. Preserve everything outside a requested edit. An update receipt confirms the edit is saved. Use list for version history or to find a deleted output. " +
        "For HTML edits, keep interaction state in memory because Canvas uses an opaque-origin sandbox.",
      parameters: {
        action: { type: "string", enum: ["list","update","delete","restore"], description: "Operation", required: true },
        id: { type:"string", description:"Output ID for update, delete or restore" },
        old_text: {type:"string",description:"Exact, unique HTML passage to replace"},
        new_text: {type:"string",description:"Replacement for old_text"},
        html: {type:"string",description:"Entire replacement HTML if a targeted edit is unsuitable"},
        tree: {type:"object",description:"Replacement component tree"},
        data: {type:"string",description:"Replacement file bytes in base64"},
        version: {type:"number",description:"Version to restore, defaulting to the most recent saved version"},
      },
    },
    buildRenderComponentDef(),
    buildRenderHtmlDef(),
    buildRenderFileDef(),
    {
      name: "tidepool_resize",
      description:
        "Resize the current Canvas without replacing its contents. Use 0 to collapse the panel.",
      parameters: {
        width_percent: {
          type: "number",
          description:
            "Canvas share of the chat width, as a whole percentage from 0 to 100.",
          required: true,
        },
      },
    },
    buildUpdateDef(),
    buildClearDef(),
  ];
}

/** System prompt section explaining Tidepool canvas tools to the LLM. */
export const TIDEPOOL_SYSTEM_PROMPT = `## Tidepool Canvas

For image generation, call generate_image to return an image inline. If it is unavailable or fails, say so. Use SVG or HTML illustrations only when the user asks for that format.\n\nUse the Canvas for playable games, interactive apps, and simulations the owner asks to see or use here. Render a working self-contained HTML app with inline JavaScript for interactions. Use the render result to report whether the chat window loaded it.

For requests to generate a 3D mesh, default to the configured generate_mesh tool. It delivers a GLB to Canvas. If the generator is unavailable or returns an error, report that and ask before switching to code. Use code to construct geometry when the user requests a script or procedural model. To show an existing or assistant-created STL in the active workspace, call tidepool_render_file with its workspace-relative filename and omit data.

${canvasHtmlEnvironment}

### Tools
- **tidepool_render_component** — Structured UI (cards, tables, charts, forms, images, markdown, layouts)
- **tidepool_render_html** — Raw HTML/SVG
- **tidepool_render_file** — File preview + download (workspace filename for STL)
- **tidepool_resize** — Change the share of chat width used by the current Canvas. Zero collapses it and a positive percentage reopens it with its live contents intact.
- **tidepool_update** — Patch a component's props by ID
- **tidepool_clear** — Clear the canvas

### Component props
- card: { title, content } | table: { headers: string[], rows: string[][] }
- chart: { type: "bar"|"line"|"pie", labels, values } or { svg } | form: { fields: [{ name, type, label }] }
- image: { src, alt? } | markdown: { content } | layout: { direction: "row"|"column" } + children

### Rules
- Treat Saved results as the existing Canvas contents, including the source. Answer questions about what an output says, why it contains something, or which sources were used directly in chat. A question or criticism is a request for an explanation. Preserve the output the question refers to.
- Use a Canvas write tool when the current request calls for creating, changing, removing, or restoring an output. For revisions, use tidepool_output with the existing ID. For a targeted HTML fix use old_text and new_text. Use a render tool for a separate deliverable the user requested.
- Call an offered Canvas function directly. If the needed function is missing, use search_tools and then call the returned function. Use the current source and IDs already in Saved results. Read a saved page only when the needed source is missing from context, and use list for versions or deleted outputs.
- A load acknowledgment confirms the iframe load event. Say when the frame load is unconfirmed. Report scripts or interactions as verified only when you have observed them working. Once the requested work is complete, answer in chat. Carry out requested testing or revisions against the existing output.
- Raw HTML owns its full Canvas viewport. Set foreground and background together for readable contrast. Start at the available edge and use the available width unless the requested design calls for a narrower layout.
- If Tidepool is not connected, fall back to text output.`;

/** @deprecated Use buildTidepoolToolDefinitions instead */
export const getTidepoolToolDefinitions = buildTidepoolToolDefinitions;
