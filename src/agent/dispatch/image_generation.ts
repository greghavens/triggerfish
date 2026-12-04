import type { LlmProviderRegistry } from "../../core/types/llm.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import type { ToolDefinition } from "../../core/types/tool.ts";

export const generateImageTool: ToolDefinition = {
  name: "generate_image",
  description:
    "Generate a raster image from a description and show it inline in this chat.",
  parameters: {
    prompt: {
      type: "string",
      required: true,
      description:
        "Describe the requested image, including relevant visual details from this conversation.",
    },
  },
};

export function imageGenerationProvider(
  registry: LlmProviderRegistry,
  level: ClassificationLevel,
) {
  return registry.getForClassification(level) ??
    (registry.requireExactClassification ? undefined : registry.getDefault());
}
