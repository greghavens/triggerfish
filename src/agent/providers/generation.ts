/**
 * Discovers generation models and requests images or meshes.
 *
 * @module
 */

import {
  generationEndpoint,
  HUNYUAN3D_MODEL,
  loopbackGenerationEndpoint,
  type MeshGenerationConnection,
} from "../../core/generation_config.ts";
import {
  type GeneratedImage,
  isGeneratedImage,
} from "../../core/image/generated_image.ts";
import { validModelId } from "../../core/model_connection_config.ts";

import {
  type GeneratedMesh,
  inspectGlb,
  MAX_MESH_BYTES,
} from "./mesh_validation.ts";
import {
  asGenerationRecord,
  generationDeadline,
  MAX_TASK_BYTES,
  readGenerationBytes,
  readGenerationJson,
  sendGenerationRequest,
} from "./generation_http.ts";
import { meshyResult, tencentMeshResult } from "./mesh_providers.ts";

export { requestGeneratedImage } from "./image_generation.ts";

/** Identify the single model exposed by a running Hunyuan3D 2.1 API server. */
export async function discoverHunyuan3D(
  endpoint: URL,
  apiKey: string | undefined,
  signal: AbortSignal,
  current: () => boolean,
) {
  const discovery = generationDeadline(signal, 10_000);
  const status = asGenerationRecord(
    await readGenerationJson(
      await sendGenerationRequest(
        new URL("/health", endpoint),
        discovery,
        current,
        apiKey,
      ),
      MAX_TASK_BYTES,
    ),
  );
  if (status?.status !== "healthy") {
    throw new Error("The local Hunyuan3D server is unhealthy.");
  }
  const document = asGenerationRecord(
    await readGenerationJson(
      await sendGenerationRequest(
        new URL("/openapi.json", endpoint),
        discovery,
        current,
        apiKey,
      ),
      512 * 1024,
    ),
  );
  const info = asGenerationRecord(document?.info);
  const generate = asGenerationRecord(
    asGenerationRecord(asGenerationRecord(document?.paths)?.["/generate"])
      ?.post,
  );
  if (
    typeof info?.title !== "string" || !/^hunyuan3d\b/i.test(info.title) ||
    typeof info.version !== "string" || !/^2\.1(?:\.|$)/.test(info.version) ||
    !generate?.requestBody
  ) {
    throw new Error(
      "This URL does not serve the Hunyuan3D 2.1 generation API.",
    );
  }
  return [{ id: HUNYUAN3D_MODEL, label: "Hunyuan3D 2.1" }];
}

export async function requestGeneratedMesh(
  connection: MeshGenerationConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
  image?: GeneratedImage,
  texture = false,
): Promise<GeneratedMesh> {
  const lifetime = generationDeadline(signal, 10 * 60_000);
  let response: Response;
  if (connection.protocol === "glb") {
    const endpoint = generationEndpoint(connection.endpoint);
    if (!endpoint) throw new Error("Invalid mesh generation endpoint.");
    response = await sendGenerationRequest(
      endpoint,
      lifetime,
      current,
      connection.apiKey,
      {
        model: connection.model,
        prompt,
      },
    );
  } else if (connection.protocol === "hunyuan3d") {
    const endpoint = loopbackGenerationEndpoint(connection.endpoint);
    if (!endpoint || endpoint.pathname !== "/generate") {
      throw new Error("Invalid local Hunyuan3D generation endpoint.");
    }
    if (!isGeneratedImage(image)) {
      throw new Error("Hunyuan3D requires a supported input image.");
    }
    response = await sendGenerationRequest(
      endpoint,
      lifetime,
      current,
      connection.apiKey,
      {
        image: image.data,
        output_format: "glb",
        num_inference_steps: 20,
        ...(texture && { texture: true }),
      },
    );
  } else if (connection.protocol === "tencent-hunyuan") {
    response = await tencentMeshResult(connection, prompt, lifetime, current);
  } else response = await meshyResult(connection, prompt, lifetime, current);
  const data = await readGenerationBytes(response, MAX_MESH_BYTES);
  return { colorSources: inspectGlb(data), data: data.toBase64() };
}

/** Discover model IDs from an OpenAI-format inventory, including generation-only models. */
export async function listGenerationModels(
  endpoint: URL,
  kind: "image_generation" | "mesh_generation",
  apiKey: string | undefined,
  signal: AbortSignal,
  current: () => boolean,
): Promise<{ id: string; label: string }[]> {
  const response = await sendGenerationRequest(
    endpoint,
    generationDeadline(signal, 15_000),
    current,
    apiKey,
  );
  const entries = asGenerationRecord(
    await readGenerationJson(response, 512 * 1024),
  )?.data;
  if (!Array.isArray(entries)) {
    throw new Error("Invalid generation model inventory.");
  }
  const enabled = kind === "image_generation" ? ["image"] : ["mesh", "3d"];
  const models = new Map<string, { id: string; label: string }>();
  for (const item of entries) {
    const entry = asGenerationRecord(item);
    if (!validModelId(entry?.id)) continue;
    const modalities = entry.output_modalities ??
      asGenerationRecord(entry.architecture)?.output_modalities;
    if (
      Array.isArray(modalities) &&
      !enabled.some((value) => modalities.includes(value))
    ) continue;
    if (
      endpoint.origin === "https://api.openai.com" &&
      !entry.id.startsWith("gpt-image-")
    ) continue;
    models.set(entry.id, {
      id: entry.id,
      label: validModelId(entry.display_name) ? entry.display_name : entry.id,
    });
  }
  return [...models.values()].sort((a, b) => a.label.localeCompare(b.label));
}
