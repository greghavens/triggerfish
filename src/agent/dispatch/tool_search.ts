/** Read the schemas a chat session can currently use. */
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
    tools: matches.slice(0, 8).map(({ name, description, parameters }) => ({
      name,
      description,
      parameters,
    })),
    total: matches.length,
  });
}
