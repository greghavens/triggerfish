/**
 * Inspects GLB chunks and identifies supported mesh color sources.
 *
 * @module
 */

import { isEmbeddedGlbImage } from "../../core/image/embedded_glb_raster.ts";

import { asGenerationRecord } from "./generation_http.ts";

export const MAX_MESH_BYTES = 20 * 1024 * 1024;

export interface GeneratedMesh {
  readonly data: string;
  readonly colorSources: readonly string[];
}

/** Inspect the GLB container and report color data declared by its mesh primitives. */
export function inspectGlb(data: Uint8Array<ArrayBuffer>): readonly string[] {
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
      document = asGenerationRecord(
        JSON.parse(new TextDecoder("utf-8", { fatal: true })
          .decode(data.subarray(offset + 8, end))),
      );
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
      const entries = asGenerationRecord(item)?.primitives;
      return Array.isArray(entries) ? entries.map(asGenerationRecord) : [];
    })
    : [];
  if (
    offset !== data.length ||
    asGenerationRecord(document?.asset)?.version !== "2.0" ||
    !hasBinary || !primitives.some((primitive) => primitive !== undefined)
  ) throw new Error("The GLB does not contain valid mesh geometry.");
  if (
    (Array.isArray(document?.buffers) &&
      document.buffers.some((item) =>
        asGenerationRecord(item)?.uri !== undefined
      )) ||
    (Array.isArray(document?.images) &&
      document.images.some((item) => !isEmbeddedGlbImage(item)))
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
      ? asGenerationRecord(
        asGenerationRecord(materials[index])?.pbrMetallicRoughness,
      )
      : undefined;
  });
  const colorSources: string[] = [];
  if (
    primitives.some((primitive) =>
      typeof asGenerationRecord(primitive?.attributes)?.COLOR_0 === "number"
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
      const index = asGenerationRecord(material?.baseColorTexture)?.index;
      return typeof index === "number" &&
        asGenerationRecord(textures[index]) !== undefined;
    })
  ) colorSources.push("base-color textures");
  return colorSources;
}
