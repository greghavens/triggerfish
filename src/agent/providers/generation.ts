import { createHash, createHmac } from "node:crypto";
import {
  generationEndpoint,
  HUNYUAN3D_MODEL,
  type ImageGenerationConnection,
  loopbackGenerationEndpoint,
  type MeshGenerationConnection,
  MESHY_TASK_ENDPOINT,
  OPENAI_IMAGE_ENDPOINT,
  TENCENT_HUNYUAN_ENDPOINT,
  TENCENT_HUNYUAN_REGIONS,
} from "../../core/generation_config.ts";
import {
  type GeneratedImage,
  isGeneratedImage,
} from "../../core/image/generated_image.ts";
import { isEmbeddedGlbRaster } from "../../core/image/embedded_glb_raster.ts";
import { validModelId } from "../../core/model_connection_config.ts";
import { MAX_IMAGE_BYTES } from "../../core/image/content.ts";
import { safeFetchWithRedirects } from "../../core/security/safe_fetch.ts";

const MAX_MESH_BYTES = 20 * 1024 * 1024;
const MAX_TASK_BYTES = 64 * 1024;
const MAX_IMAGE_RESPONSE = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 + MAX_TASK_BYTES;

function request(
  endpoint: URL,
  signal: AbortSignal,
  current: () => boolean,
  apiKey?: string,
  body?: Record<string, unknown>,
): Promise<Response> {
  const headers = new Headers();
  if (apiKey) headers.set("Authorization", `Bearer ${apiKey}`);
  if (body) headers.set("Content-Type", "application/json");
  return fetchGeneration(endpoint, current, {
    method: body ? "POST" : "GET",
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
}

async function fetchGeneration(
  endpoint: URL,
  current: () => boolean,
  options: RequestInit,
): Promise<Response> {
  if (!current()) throw new Error("The generation connection changed.");
  options.signal?.throwIfAborted();
  let response: Response;
  if (endpoint.protocol === "http:") {
    // Local generation servers are explicitly configured by the operator.
    // Pin localhost to loopback and decline redirects to any other service.
    const local = generationEndpoint(endpoint.href);
    if (!local) throw new Error("Invalid local generation endpoint.");
    if (local.hostname === "localhost") local.hostname = "127.0.0.1";
    response = await fetch(local, { ...options, redirect: "error" });
  } else {
    const result = await safeFetchWithRedirects(endpoint, options, undefined, {
      maxRedirects: 0,
      isUrlAllowed: current,
    });
    if (!result.ok) throw new Error("Could not reach the generation endpoint.");
    response = result.value;
  }
  if (response.ok) return response;
  await response.body?.cancel();
  throw new Error(`Generation endpoint returned HTTP ${response.status}.`);
}

async function readBytes(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!response.body) {
    throw new Error("The generation endpoint returned no data.");
  }
  if (Number(response.headers.get("Content-Length")) > maxBytes) {
    await response.body.cancel();
    throw new Error("The generated file exceeds the size limit.");
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("The generated file exceeds the size limit.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const data = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    data.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return data;
}

async function readJson(
  response: Response,
  maxBytes: number,
): Promise<unknown> {
  const buffer = await readBytes(response, maxBytes);
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(buffer));
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function deadline(signal: AbortSignal, milliseconds: number): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);
}

export async function requestGeneratedImage(
  connection: ImageGenerationConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<GeneratedImage> {
  const endpoint = generationEndpoint(
    connection.endpoint ?? OPENAI_IMAGE_ENDPOINT,
  );
  if (!endpoint) throw new Error("Invalid image generation endpoint.");
  const response = await request(
    endpoint,
    deadline(signal, 180_000),
    current,
    connection.apiKey,
    { model: connection.model, prompt, n: 1 },
  );
  const items = record(await readJson(response, MAX_IMAGE_RESPONSE))?.data;
  const data = Array.isArray(items) ? record(items[0])?.b64_json : undefined;
  for (const media_type of ["image/png", "image/jpeg", "image/webp"] as const) {
    const image = { media_type, data };
    if (isGeneratedImage(image)) return image;
  }
  throw new Error(
    "The image endpoint did not return a supported raster image.",
  );
}

function waitForMesh(signal: AbortSignal, delay: number): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function meshyResult(
  connection: Extract<MeshGenerationConnection, { protocol?: "meshy" }>,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Response> {
  let response = await request(
    new URL(MESHY_TASK_ENDPOINT),
    signal,
    current,
    connection.apiKey,
    {
      ai_model: connection.model,
      prompt,
      should_texture: false,
      target_formats: ["glb"],
    },
  );
  let task = record(await readJson(response, MAX_TASK_BYTES));
  const id = task?.id;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)
  ) throw new Error("Meshy did not return a valid task ID.");
  const statusEndpoint = new URL(`https://api.meshy.ai/openapi/v2/tasks/${id}`);
  while (task?.status === "PENDING" || task?.status === "IN_PROGRESS") {
    const hint = Number(response.headers.get("Retry-After"));
    const delay = Number.isFinite(hint) && hint > 0
      ? Math.min(Math.max(hint, 1), 30) * 1000
      : 5_000;
    await waitForMesh(signal, delay);
    response = await request(
      statusEndpoint,
      signal,
      current,
      connection.apiKey,
    );
    task = record(await readJson(response, MAX_TASK_BYTES));
    if (task?.id !== id) throw new Error("Meshy returned a different task.");
  }
  if (task?.status !== "SUCCEEDED") throw new Error("Meshy generation failed.");
  const url = record(record(task.output)?.model_urls)?.glb;
  const asset = typeof url === "string" && url.length <= 8192
    ? URL.parse(url)
    : null;
  if (
    !asset || asset.origin !== "https://assets.meshy.ai" ||
    asset.username || asset.password || asset.hash
  ) throw new Error("Meshy did not return a valid GLB download.");
  return await request(asset, signal, current);
}

type TencentMeshConnection = Extract<
  MeshGenerationConnection,
  { protocol: "tencent-hunyuan" }
>;

async function tencentRequest(
  connection: TencentMeshConnection,
  action: "SubmitHunyuanTo3DProJob" | "QueryHunyuanTo3DProJob",
  payload: Record<string, string>,
  signal: AbortSignal,
  current: () => boolean,
) {
  const endpoint = new URL(TENCENT_HUNYUAN_ENDPOINT);
  const body = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = "application/json; charset=utf-8";
  const signedHeaders = "content-type;host";
  const scope = `${date}/hunyuan/tc3_request`;
  const algorithm = "TC3-HMAC-SHA256";
  const sha256 = (value: string) =>
    createHash("sha256").update(value).digest("hex");
  const canonical = [
    "POST",
    "/",
    "",
    `content-type:${contentType}`,
    `host:${endpoint.host}`,
    "",
    signedHeaders,
    sha256(body),
  ].join("\n");
  const stringToSign = [algorithm, timestamp, scope, sha256(canonical)].join(
    "\n",
  );
  const dateKey = createHmac("sha256", `TC3${connection.secretKey}`).update(
    date,
  ).digest();
  const serviceKey = createHmac("sha256", dateKey).update("hunyuan").digest();
  const signingKey = createHmac("sha256", serviceKey).update("tc3_request")
    .digest();
  const signature = createHmac("sha256", signingKey).update(stringToSign)
    .digest("hex");
  const response = await fetchGeneration(endpoint, current, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "X-TC-Action": action,
      "X-TC-Region": connection.region ?? TENCENT_HUNYUAN_REGIONS[0].id,
      "X-TC-Timestamp": String(timestamp),
      "X-TC-Version": "2023-09-01",
      Authorization:
        `${algorithm} Credential=${connection.secretId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
    body,
    signal,
  });
  const result = record(
    record(await readJson(response, MAX_TASK_BYTES))?.Response,
  );
  if (!result) throw new Error("Tencent returned an invalid mesh response.");
  const code = record(result.Error)?.Code;
  if (result.Error !== undefined) {
    const suffix =
      typeof code === "string" && /^[A-Za-z][A-Za-z0-9.]{0,80}$/.test(code)
        ? ` (${code})`
        : "";
    throw new Error(`Tencent rejected the mesh request${suffix}.`);
  }
  return result;
}

async function tencentMeshResult(
  connection: TencentMeshConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
): Promise<Response> {
  const submitted = await tencentRequest(
    connection,
    "SubmitHunyuanTo3DProJob",
    {
      Model: connection.model,
      Prompt: prompt,
      GenerateType: "Geometry",
    },
    signal,
    current,
  );
  const jobId = submitted.JobId;
  if (typeof jobId !== "string" || !/^\d{1,32}$/.test(jobId)) {
    throw new Error("Tencent did not return a valid mesh job ID.");
  }
  while (true) {
    const result = await tencentRequest(
      connection,
      "QueryHunyuanTo3DProJob",
      {
        JobId: jobId,
      },
      signal,
      current,
    );
    if (result.Status === "DONE") {
      const file = Array.isArray(result.ResultFile3Ds)
        ? result.ResultFile3Ds.map(record).find((entry) =>
          entry?.Type === "GLB"
        )
        : undefined;
      const asset = typeof file?.Url === "string" && file.Url.length <= 8192
        ? URL.parse(file.Url)
        : null;
      if (
        asset?.protocol !== "https:" || asset.port || asset.username ||
        asset.password || asset.hash ||
        !/^(?:[a-z0-9-]+\.)?cos\.[a-z0-9-]+\.(?:tencentcos\.(?:cn|com)|myqcloud\.com)$/
          .test(asset.hostname)
      ) throw new Error("Tencent did not return a valid GLB download.");
      return await request(asset, signal, current);
    }
    if (result.Status !== "WAIT" && result.Status !== "RUN") {
      throw new Error("Tencent mesh generation failed.");
    }
    await waitForMesh(signal, 5_000);
  }
}

/** Identify the single model exposed by a running Hunyuan3D 2.1 API server. */
export async function discoverHunyuan3D(
  endpoint: URL,
  apiKey: string | undefined,
  signal: AbortSignal,
  current: () => boolean,
) {
  const discovery = deadline(signal, 10_000);
  const status = record(
    await readJson(
      await request(new URL("/health", endpoint), discovery, current, apiKey),
      MAX_TASK_BYTES,
    ),
  );
  if (status?.status !== "healthy") {
    throw new Error("The local Hunyuan3D server is unhealthy.");
  }
  const document = record(
    await readJson(
      await request(
        new URL("/openapi.json", endpoint),
        discovery,
        current,
        apiKey,
      ),
      512 * 1024,
    ),
  );
  const info = record(document?.info);
  const generate = record(record(record(document?.paths)?.["/generate"])?.post);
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

interface GeneratedMesh {
  readonly data: string;
  readonly colorSources: readonly string[];
}

/** Inspect the GLB container and report color data declared by its mesh primitives. */
function inspectGlb(data: Uint8Array<ArrayBuffer>): readonly string[] {
  if (data.byteLength < 24) throw new Error("The mesh is not a complete GLB.");
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (
    view.getUint32(0, true) !== 0x46546c67 || view.getUint32(4, true) !== 2 ||
    view.getUint32(8, true) !== data.length
  ) throw new Error("The mesh is not a valid GLB 2.0 file.");

  let offset = 12;
  let hasBinary = false;
  let document: Record<string, unknown> | undefined;
  while (offset + 8 <= data.length) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const end = offset + 8 + length;
    if (!length || length % 4 || end > data.length) break;
    if (offset === 12) {
      if (type !== 0x4e4f534a) break;
      document = record(JSON.parse(new TextDecoder("utf-8", { fatal: true })
        .decode(data.subarray(offset + 8, end))));
    } else if (type === 0x4e4f534a) break;
    else if (type === 0x004e4942) {
      if (hasBinary) break;
      hasBinary = true;
    }
    offset = end;
  }
  const meshes = document?.meshes;
  const primitives = Array.isArray(meshes)
    ? meshes.flatMap((item) => {
      const entries = record(item)?.primitives;
      return Array.isArray(entries) ? entries.map(record) : [];
    })
    : [];
  if (
    offset !== data.length || record(document?.asset)?.version !== "2.0" ||
    !hasBinary || !primitives.some((primitive) => primitive !== undefined)
  ) throw new Error("The GLB does not contain valid mesh geometry.");
  if (
    (Array.isArray(document?.buffers) &&
      document.buffers.some((item) => record(item)?.uri !== undefined)) ||
    (Array.isArray(document?.images) && document.images.some((item) => {
      const uri = record(item)?.uri;
      return uri !== undefined && !isEmbeddedGlbRaster(uri);
    }))
  ) {
    throw new Error(
      "The GLB requires embedded binary geometry and raster textures.",
    );
  }
  const materials = Array.isArray(document?.materials)
    ? document.materials
    : [];
  const textures = Array.isArray(document?.textures) ? document.textures : [];
  const colorMaterials = primitives.map((primitive) => {
    const index = primitive?.material;
    return typeof index === "number"
      ? record(record(materials[index])?.pbrMetallicRoughness)
      : undefined;
  });
  const colorSources: string[] = [];
  if (
    primitives.some((primitive) =>
      typeof record(primitive?.attributes)?.COLOR_0 === "number"
    )
  ) {
    colorSources.push("vertex colors");
  }
  if (
    colorMaterials.some((material) =>
      Array.isArray(material?.baseColorFactor) &&
      material.baseColorFactor.slice(0, 3).some((value) =>
        typeof value === "number" && value !== 1
      )
    )
  ) colorSources.push("material base colors");
  if (
    colorMaterials.some((material) => {
      const index = record(material?.baseColorTexture)?.index;
      return typeof index === "number" && record(textures[index]) !== undefined;
    })
  ) colorSources.push("base-color textures");
  return colorSources;
}

export async function requestGeneratedMesh(
  connection: MeshGenerationConnection,
  prompt: string,
  signal: AbortSignal,
  current: () => boolean,
  image?: GeneratedImage,
  texture = false,
): Promise<GeneratedMesh> {
  const lifetime = deadline(signal, 10 * 60_000);
  let response: Response;
  if (connection.protocol === "glb") {
    const endpoint = generationEndpoint(connection.endpoint);
    if (!endpoint) throw new Error("Invalid mesh generation endpoint.");
    response = await request(endpoint, lifetime, current, connection.apiKey, {
      model: connection.model,
      prompt,
    });
  } else if (connection.protocol === "hunyuan3d") {
    const endpoint = loopbackGenerationEndpoint(connection.endpoint);
    if (!endpoint || endpoint.pathname !== "/generate") {
      throw new Error("Invalid local Hunyuan3D generation endpoint.");
    }
    if (!isGeneratedImage(image)) {
      throw new Error("Hunyuan3D requires a supported input image.");
    }
    response = await request(endpoint, lifetime, current, connection.apiKey, {
      image: image.data,
      output_format: "glb",
      num_inference_steps: 20,
      ...(texture && { texture: true }),
    });
  } else if (connection.protocol === "tencent-hunyuan") {
    response = await tencentMeshResult(connection, prompt, lifetime, current);
  } else response = await meshyResult(connection, prompt, lifetime, current);
  const data = await readBytes(response, MAX_MESH_BYTES);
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
  const response = await request(
    endpoint,
    deadline(signal, 15_000),
    current,
    apiKey,
  );
  const entries = record(await readJson(response, 512 * 1024))?.data;
  if (!Array.isArray(entries)) {
    throw new Error("Invalid generation model inventory.");
  }
  const enabled = kind === "image_generation" ? ["image"] : ["mesh", "3d"];
  const models = new Map<string, { id: string; label: string }>();
  for (const item of entries) {
    const entry = record(item);
    if (!validModelId(entry?.id)) continue;
    const modalities = entry.output_modalities ??
      record(entry.architecture)?.output_modalities;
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
