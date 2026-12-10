/**
 * Defines and validates image and mesh generation connections.
 *
 * @module
 */

import { modelInventoryURL, validModelId } from "./model_connection_config.ts";
import {
  CLASSIFICATION_ORDER,
  type ClassificationLevel,
} from "./types/classification.ts";

interface GenerationConnection {
  readonly model: string;
  readonly apiKey?: string;
  readonly classification?: ClassificationLevel;
}

export interface ImageGenerationConnection extends GenerationConnection {
  /** OpenAI-compatible images/generations endpoint. */
  readonly endpoint?: string;
}

export type MeshGenerationConnection =
  & GenerationConnection
  & (
    | { readonly protocol?: "meshy"; readonly apiKey: string }
    | { readonly protocol: "glb"; readonly endpoint: string }
    | { readonly protocol: "hunyuan3d"; readonly endpoint: string }
    | {
      readonly protocol: "tencent-hunyuan";
      readonly secretId: string;
      readonly secretKey: string;
      readonly region?: string;
    }
  );

export interface GenerationConnections {
  readonly image_generation?: ImageGenerationConnection;
  readonly mesh_generation?: MeshGenerationConnection;
}

export const OPENAI_IMAGE_ENDPOINT =
  "https://api.openai.com/v1/images/generations";
export const MESHY_TASK_ENDPOINT = "https://api.meshy.ai/openapi/v2/text-to-3d";
export const HUNYUAN3D_DEFAULT_URL = "http://127.0.0.1:8092";
export const HUNYUAN3D_MODEL = "tencent/Hunyuan3D-2.1";
export const TENCENT_HUNYUAN_ENDPOINT =
  "https://hunyuan.intl.tencentcloudapi.com/";
export const TENCENT_HUNYUAN_MODELS = ["3.1", "3.0"] as const;
export const TENCENT_HUNYUAN_REGIONS = [
  { id: "ap-singapore", label: "Singapore" },
  { id: "eu-frankfurt", label: "Frankfurt" },
  { id: "na-siliconvalley", label: "Silicon Valley" },
] as const;

export function meshGenerationEndpoint(
  connection: MeshGenerationConnection,
): string {
  switch (connection.protocol) {
    case "hunyuan3d":
    case "glb":
      return connection.endpoint;
    case "tencent-hunyuan":
      return TENCENT_HUNYUAN_ENDPOINT;
    default:
      return MESHY_TASK_ENDPOINT;
  }
}

function validTencentCredential(value: unknown): value is string {
  return typeof value === "string" && (
    /^[a-zA-Z0-9]{1,256}$/.test(value) || /^secret:[!-~]{1,256}$/.test(value)
  );
}

/** Credentials belong in the credential field, never in an endpoint URL. */
export function generationEndpoint(value: unknown): URL | undefined {
  const url = modelInventoryURL(value);
  return url && !url.search ? url : undefined;
}

/** Keep image-to-mesh generation and its optional reference image on the gateway host. */
export function loopbackGenerationEndpoint(value: unknown): URL | undefined {
  const url = generationEndpoint(value);
  return url?.protocol === "http:" &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)
    ? url
    : undefined;
}

export function validateGenerationConnections(
  models: Record<string, unknown>,
): string | undefined {
  for (const name of ["image_generation", "mesh_generation"] as const) {
    const value = models[name];
    if (value === undefined) continue;
    const path = `models.${name}`;
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return `${path} must be a connection object`;
    }
    const entry = value as Record<string, unknown>;
    const fields = ["model", "apiKey", "classification", "endpoint"];
    if (name === "mesh_generation") fields.push("protocol");
    const tencent = name === "mesh_generation" &&
      entry.protocol === "tencent-hunyuan";
    if (tencent) fields.push("secretId", "secretKey", "region");
    if (Object.keys(entry).some((key) => !fields.includes(key))) {
      return `${path} contains an unknown setting`;
    }
    if (!validModelId(entry.model)) return `${path}.model must be a model ID`;
    if (
      entry.classification !== undefined &&
      (typeof entry.classification !== "string" ||
        !Object.hasOwn(CLASSIFICATION_ORDER, entry.classification))
    ) return `${path}.classification must be a classification level`;
    if (
      entry.apiKey !== undefined &&
      (typeof entry.apiKey !== "string" ||
        !/^[!-~]{1,4096}$/.test(entry.apiKey))
    ) return `${path}.apiKey must be a bearer credential or a secret reference`;
    if (name === "mesh_generation") {
      const protocol = entry.protocol === undefined ? "meshy" : entry.protocol;
      if (tencent) {
        if (entry.endpoint !== undefined || entry.apiKey !== undefined) {
          return `${path} uses Tencent Cloud credentials and its provider endpoint`;
        }
        if (
          !validTencentCredential(entry.secretId) ||
          !validTencentCredential(entry.secretKey)
        ) {
          return `${path} requires a valid Tencent Cloud SecretId and SecretKey`;
        }
        if (!TENCENT_HUNYUAN_MODELS.some((model) => model === entry.model)) {
          return `${path}.model must be a supported Tencent Cloud Hunyuan 3D model version`;
        }
        if (
          entry.region !== undefined &&
          !TENCENT_HUNYUAN_REGIONS.some(({ id }) => id === entry.region)
        ) {
          return `${path}.region must be a supported Tencent Cloud Hunyuan 3D region`;
        }
        continue;
      }
      if (protocol === "hunyuan3d") {
        if (entry.model !== HUNYUAN3D_MODEL) {
          return `${path}.model must be the local Hunyuan3D 2.1 model`;
        }
        const endpoint = loopbackGenerationEndpoint(entry.endpoint);
        if (!endpoint || endpoint.pathname !== "/generate") {
          return `${path}.endpoint must be a loopback HTTP URL ending in /generate`;
        }
        continue;
      }
      if (protocol !== "glb" && protocol !== "meshy") {
        return `${path}.protocol must be meshy, hunyuan3d, tencent-hunyuan, or glb`;
      }
      if (protocol === "meshy") {
        if (!entry.apiKey || entry.endpoint !== undefined) {
          return `${path} requires an apiKey for Meshy`;
        }
        continue;
      }
      if (entry.endpoint === undefined) return `${path}.endpoint is required`;
    } else if (entry.endpoint === undefined && !entry.apiKey) {
      return `${path} requires an apiKey or an explicit endpoint`;
    }
    if (entry.endpoint !== undefined && !generationEndpoint(entry.endpoint)) {
      return `${path}.endpoint must be an HTTPS or loopback HTTP URL`;
    }
  }
}
