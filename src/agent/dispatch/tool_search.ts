/**
 * Read the schemas a chat session can currently use.
 * @module
 */

import type { ToolDefinition } from "../../core/types/tool.ts";

export const searchToolsDefinition: ToolDefinition = {
  name: "search_tools",
  description:
    "Find available tool schemas by keywords or select:name1,name2. Call a matching tool by its returned name.",
  parameters: {
    query: {
      type: "string",
      description: "Keywords or exact tool names prefixed with select:",
      required: true,
    },
  },
};

export function searchToolDefinitions(
  definitions: readonly ToolDefinition[],
  query: unknown,
  namesOnly = false,
): string {
  if (typeof query !== "string" || !query.trim() || query.length > 256) {
    return "Error: Supply a tool query of 1 to 256 characters.";
  }
  const text = query.trim().toLowerCase();
  const exact = text.startsWith("select:")
    ? new Set(text.slice(7).split(",").map((name) => name.trim()))
    : undefined;
  const words = text.split(/\s+/);
  const matches = definitions.filter((tool) => {
    if (exact) return exact.has(tool.name.toLowerCase());
    const searchable = (tool.name + " " + tool.description).toLowerCase();
    return words.every((word) => searchable.includes(word));
  });
  return JSON.stringify({
    tools: matches.slice(0, 8).map(({ name, description, parameters }) =>
      namesOnly ? { name } : { name, description, parameters }
    ),
    total: matches.length,
  });
}

const commonChatTools = new Set([
  "search_tools",
  "read_file",
  "read_attachment",
  "write_file",
  "edit_file",
  "list_directory",
  "search_files",
  "glob_files",
  "run_command",
  "shell_open",
  "shell_read",
  "read_more",
  "web_search",
  "web_fetch",
  "ask_user_question",
  "tidepool_render_html",
  "tidepool_render_file",
  "tidepool_output",
  "read_canvas_output",
  "inspect_canvas_mesh",
  "generate_image",
  "generate_mesh",
  "background_agent",
]);

/** Include the tools explicitly named in the request and common feature-specific operations. */
export function requestedChatTools(text: string): Set<string> {
  const names = new Set(text.match(/[A-Za-z0-9_-]+_[A-Za-z0-9_-]+/g) ?? []);
  if (/\b(canvas|wider|narrower|resize|collapse|expand)\b/i.test(text)) {
    names.add("tidepool_resize");
  }
  if (/\bworkflows?\b/i.test(text)) {
    for (
      const name of [
        "workflow_get",
        "workflow_list",
        "workflow_save",
        "workflow_run",
        "workflow_history",
        "workflow_control",
      ]
    ) names.add(name);
  }
  if (/\btriggers?\b/i.test(text)) {
    names.add("trigger_manage");
  }
  if (/\bmemor(?:y|ies)\b/i.test(text)) {
    for (
      const name of [
        "memory_get",
        "memory_save",
        "memory_search",
        "memory_list",
      ]
    ) names.add(name);
  }
  return names;
}

/** Send common tools directly and load specialized schemas through search_tools. */
export function selectChatToolSchemas(
  catalog: readonly ToolDefinition[],
  selected: ReadonlySet<string>,
): readonly ToolDefinition[] {
  if (
    catalog.length <= commonChatTools.size ||
    !catalog.some((tool) => tool.name === "search_tools")
  ) return catalog;
  return catalog.filter((tool) =>
    commonChatTools.has(tool.name) || selected.has(tool.name)
  );
}
