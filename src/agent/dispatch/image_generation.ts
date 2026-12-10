/** @module agent/dispatch/image_generation */

import type { LlmProviderRegistry } from "../../core/types/llm.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../core/types/classification.ts";
import {
  type ImageGenerationConnection,
  loopbackGenerationEndpoint,
  type MeshGenerationConnection,
  meshGenerationEndpoint,
  OPENAI_IMAGE_ENDPOINT,
} from "../../core/generation_config.ts";
import {
  type GeneratedImage,
  isGeneratedImage,
} from "../../core/image/generated_image.ts";
import { fingerprintToolJson } from "../../core/mcp_tool_binding.ts";
import type { SessionState } from "../../core/types/session.ts";
import type { OrchestratorState } from "../orchestrator/orchestrator.ts";
import type { ToolExecutor } from "../orchestrator/orchestrator_types.ts";
import {
  requestGeneratedImage,
  requestGeneratedMesh,
} from "../providers/generation.ts";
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

export const generateMeshTool: ToolDefinition = {
  name: "generate_mesh",
  description:
    "Generate a 3D mesh from a text description and deliver a downloadable GLB in Canvas.",
  parameters: {
    prompt: {
      type: "string",
      required: true,
      description:
        "Describe the object and its geometry in up to 800 characters.",
    },
  },
};

export const generateHunyuanMeshTool: ToolDefinition = {
  ...generateMeshTool,
  description:
    "Generate a 3D mesh with local Hunyuan3D and deliver a downloadable GLB in Canvas. Uses an image attached to the current message, or creates a reference image with the local image generator from a text description.",
  parameters: {
    prompt: {
      type: "string",
      required: false,
      description:
        "Describe the object in up to 800 characters when no image is attached.",
    },
    texture: {
      type: "boolean",
      required: false,
      description:
        "Set true when the user requests color, textures, or materials. The local Hunyuan server needs a texture model enabled.",
    },
  },
};

const MESH_REFERENCE_GUIDANCE =
  "Reference image for single-image 3D reconstruction. Show one complete, unoccluded object " +
  "from a slightly elevated three-quarter view. Center the object with clear margins on a plain " +
  "contrasting background. Use soft, even lighting without cast shadows. Omit unrelated objects, " +
  "pedestals, labels, and extra views.";

export function maySendGenerationPrompt(
  connection: { readonly classification?: ClassificationLevel },
  level: ClassificationLevel,
): boolean {
  return canFlowTo(level, connection.classification ?? "PUBLIC");
}

/** Apply the chat's outbound policy to the dedicated generation recipient. */
async function authorizeGeneration(
  scope: GenerationScope,
  connection: ImageGenerationConnection | MeshGenerationConnection,
  operation: string,
  endpoint: string,
  prompt: string,
  level: ClassificationLevel,
  current: () => boolean,
): Promise<boolean> {
  if (!maySendGenerationPrompt(connection, level) || !current()) return false;
  const metadata = {
    operation,
    destination: new URL(endpoint).origin,
    model: connection.model,
    target_classification: connection.classification ?? "PUBLIC",
    content_digest: fingerprintToolJson(prompt),
  };
  const verdict = await scope.state.config.hookRunner.evaluateHook(
    "PRE_OUTPUT",
    {
      session: { ...scope.session, taint: level },
      input: { ...metadata, content: prompt },
      auditInput: metadata,
    },
  );
  return verdict.allowed && verdict.action === "ALLOW" && current();
}

interface GenerationScope {
  readonly state: OrchestratorState;
  readonly session: SessionState;
  readonly sessionKey: string;
}

export function imageGenerationHandler(
  scope: GenerationScope,
  generation: NonNullable<OrchestratorState["imageGeneration"]>,
): ToolExecutor {
  const { config } = scope.state;
  const taint = () => config.getSessionTaint?.() ?? scope.session.taint;
  const route = () => imageGenerationProvider(config.providerRegistry, taint());
  return async (_tool, args, context) => {
    const prompt = args.prompt;
    if (typeof prompt !== "string" || !prompt.trim() || prompt.length > 4000) {
      return "Error: Image generation needs a description up to 4000 characters.";
    }
    if (
      generation.busy || generation.requested || generation.pending ||
      generation.accepted
    ) {
      return "An image was already requested this turn.";
    }
    const dedicated = () => {
      const image = config.getGenerationConnections?.().image_generation;
      return image && config.isOwnerSession?.() && maySendGenerationPrompt(image, taint())
        ? image : undefined;
    };
    const connection = dedicated();
    const provider = connection ? undefined : route();
    const level = taint();
    const current = () =>
      !context?.signal?.aborted && context?.isDispatchCurrent?.() !== false &&
      taint() === level && dedicated() === connection &&
      (connection !== undefined || provider === route());
    generation.busy = true;
    try {
      let image;
      if (connection) {
        if (
          !context?.signal || !await authorizeGeneration(
            scope,
            connection,
            generateImageTool.name,
            connection.endpoint ?? OPENAI_IMAGE_ENDPOINT,
            prompt,
            level,
            current,
          )
        ) {
          return "Error: Image generation is unavailable at this classification.";
        }
        generation.requested = true;
        image = await requestGeneratedImage(
          connection,
          prompt,
          context.signal,
          current,
        );
      } else {
        if (!provider?.generateImage) {
          return "Image generation is unavailable on the current model route.";
        }
        image = await provider.generateImage(
          prompt,
          scope.sessionKey,
          context?.signal,
        );
      }
      if (!current() || !isGeneratedImage(image)) {
        return "Error: The generated image is unavailable.";
      }
      generation.pending = image;
      return "Image generated for inline delivery.";
    } finally {
      generation.busy = false;
    }
  };
}

export function meshGenerationHandler(
  scope: GenerationScope,
  generation: NonNullable<OrchestratorState["meshGeneration"]>,
): ToolExecutor {
  const { config } = scope.state;
  const taint = () => config.getSessionTaint?.() ?? scope.session.taint;
  return async (_tool, args, context) => {
    if (generation.requested) return "A mesh was already requested this turn.";
    const connection = config.getGenerationConnections?.().mesh_generation;
    const publish = config.publishGeneratedMesh;
    if (
      !connection || !publish || !context?.signal ||
      !context.afterApprovedResponse
    ) {
      return "Error: Mesh generation is unavailable in this chat.";
    }
    const hunyuan = connection.protocol === "hunyuan3d";
    if (
      hunyuan && args.texture !== undefined && typeof args.texture !== "boolean"
    ) {
      return "Error: Texture must be true or false.";
    }
    const texture = hunyuan && args.texture === true;
    const referenceImages = hunyuan ? generation.referenceImages ?? [] : [];
    if (referenceImages.length > 1) {
      return "Error: Attach a single reference image for the Hunyuan3D mesh.";
    }
    const attached = referenceImages[0];
    if (attached && !isGeneratedImage(attached)) {
      return "Error: Attach a PNG, JPEG, or WebP reference image for Hunyuan3D.";
    }
    const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
    if (!attached && (!prompt || prompt.length > 800)) {
      return "Error: Mesh generation needs a description up to 800 characters.";
    }
    const level = taint();
    const { signal } = context;
    const current = () =>
      !signal.aborted && context.isDispatchCurrent?.() === true &&
      config.isOwnerSession?.() === true && taint() === level &&
      config.getGenerationConnections?.().mesh_generation === connection;
    // Reserve the slot before policy evaluation so parallel tools cannot
    // submit duplicate generation requests.
    generation.requested = true;
    let image: GeneratedImage | undefined = attached;
    if (hunyuan && !image) {
      const imageConnection = config.getGenerationConnections?.()
        .image_generation;
      const imageEndpoint = loopbackGenerationEndpoint(
        imageConnection?.endpoint,
      );
      if (!imageConnection || !imageEndpoint) {
        return "Error: Attach a reference image or connect a local image generator to create a mesh from text.";
      }
      const imageCurrent = () =>
        current() &&
        config.getGenerationConnections?.().image_generation ===
          imageConnection;
      const referencePrompt = prompt + "\n\n" + MESH_REFERENCE_GUIDANCE;
      if (
        !await authorizeGeneration(
          scope,
          imageConnection,
          generateMeshTool.name,
          imageEndpoint.href,
          referencePrompt,
          level,
          imageCurrent,
        )
      ) {
        return "Error: The local image generator is unavailable at this classification.";
      }
      image = await requestGeneratedImage(
        imageConnection,
        referencePrompt,
        signal,
        imageCurrent,
      );
      if (!imageCurrent()) {
        return "Error: The mesh reference image is unavailable.";
      }
    }
    if (
      !await authorizeGeneration(
        scope,
        connection,
        generateMeshTool.name,
        meshGenerationEndpoint(connection),
        image?.data ?? prompt,
        level,
        current,
      )
    ) return "Error: Mesh generation is unavailable at this classification.";
    const mesh = await requestGeneratedMesh(
      connection,
      prompt,
      context.signal,
      current,
      image,
      texture,
    );
    if (!current()) return "Error: The generated mesh is unavailable.";
    context.afterApprovedResponse(async () => {
      if (!current()) throw new Error("Mesh output is no longer authorized.");
      await publish(mesh.data, current);
    });
    const appearance = mesh.colorSources.length
      ? `The file declares ${mesh.colorSources.join(", ")}.`
      : texture
      ? "The texture request returned a file with no recorded surface colors."
      : "The file contains no recorded surface colors.";
    return `Generated a GLB mesh for download in Canvas. ${appearance} Its visual appearance is unverified.`;
  };
}
