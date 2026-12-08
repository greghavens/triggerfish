import {
  Box3,
  DirectionalLight,
  Group,
  HemisphereLight,
  LoadingManager,
  MathUtils,
  Mesh,
  MeshStandardMaterial,
  PerspectiveCamera,
  Scene,
  Spherical,
  Texture,
  Vector3,
  WebGLRenderer,
  type Object3D,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { isEmbeddedGlbRaster } from "../../../../../src/core/image/embedded_glb_raster.ts";
import { MAX_CANVAS_MESH_BYTES } from "../../../../../src/tools/tidepool/canvas_protocol.ts";

export type MeshFormat = "glb" | "stl";
const PREVIEW_BUFFER_SIZE = 1024;

export function meshFormat(mime: string, filename: string): MeshFormat | undefined {
  const type = mime.toLowerCase().split(";")[0].trim();
  if (type === "model/gltf-binary") return "glb";
  if (["model/stl", "application/sla", "application/stl", "application/x-stl"].includes(type) ||
    filename.toLowerCase().endsWith(".stl")) return "stl";
}

export function meshBytes(data: string): Uint8Array<ArrayBuffer> {
  if (data.length > Math.ceil(MAX_CANVAS_MESH_BYTES / 3) * 4) {
    throw new Error("The mesh exceeds the size limit.");
  }
  const binary = atob(data);
  if (binary.length > MAX_CANVAS_MESH_BYTES) throw new Error("The mesh exceeds the size limit.");
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function checkGlb(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  if (
    view.byteLength < 20 || view.getUint32(0, true) !== 0x46546c67 ||
    view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== view.byteLength ||
    view.getUint32(16, true) !== 0x4e4f534a
  ) throw new Error("Invalid GLB header.");
  const json = new Uint8Array(buffer, 20, view.getUint32(12, true));
  const model = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(json));
  if (
    model.buffers?.some((buffer: { uri?: unknown }) => buffer.uri !== undefined) ||
    model.images?.some((image: { uri?: unknown; mimeType?: unknown }) =>
      image.uri !== undefined
        ? !isEmbeddedGlbRaster(image.uri)
        : !["image/png", "image/jpeg", "image/webp"].includes(String(image.mimeType))
    )
  ) throw new Error("A mesh preview requires embedded geometry and raster textures.");
  return Array.isArray(model.materials) && model.materials.length > 0;
}

function disposeModel(root: Object3D) {
  const geometries = new Set<Mesh["geometry"]>();
  const materials = new Set<Exclude<Mesh["material"], unknown[]>>();
  const textures = new Set<Texture>();
  root.traverse((object) => {
    const mesh = object as Mesh;
    if (!mesh.geometry || !mesh.material) return;
    geometries.add(mesh.geometry);
    for (const material of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      materials.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof Texture) textures.add(value);
      }
    }
  });
  const bitmaps = new Set<ImageBitmap>();
  for (const texture of textures) {
    if (typeof ImageBitmap !== "undefined" && texture.image instanceof ImageBitmap) {
      bitmaps.add(texture.image);
    }
    texture.dispose();
  }
  for (const bitmap of bitmaps) bitmap.close();
  for (const material of materials) material.dispose();
  for (const geometry of geometries) geometry.dispose();
}

function loadStl(data: ArrayBuffer): Mesh {
  const view = new DataView(data);
  // Require an exact triangle count before the loader allocates buffers.
  const binary = view.byteLength >= 84 &&
    84 + view.getUint32(80, true) * 50 === view.byteLength;
  const input = binary ? data : new TextDecoder("utf-8", { fatal: true }).decode(data).trim();
  if (typeof input === "string" &&
    (input.length < 84 || !/^solid(?:\s|$)/.test(input) || !/\bendsolid\b/.test(input))) {
    throw new Error("Invalid STL file.");
  }
  const geometry = new STLLoader().parse(input);
  if (!geometry.getAttribute("position").count) {
    geometry.dispose();
    throw new Error("STL file contains no triangles.");
  }
  const vertexColors = geometry.hasAttribute("color");
  const material = new MeshStandardMaterial({ color: vertexColors ? 0xffffff : 0xc4c4c4, vertexColors });
  const mesh = new Mesh(geometry, material);
  mesh.rotation.x = -Math.PI / 2;
  return mesh;
}

/** Mount the active mesh on the Canvas surface. The caller owns its lifetime. */
export function showMesh(
  element: HTMLCanvasElement,
  data: ArrayBuffer,
  signal: AbortSignal,
  onReady: () => void,
  onError: () => void,
  { format = "glb", bufferSize = PREVIEW_BUFFER_SIZE }: {
    format?: MeshFormat;
    bufferSize?: number;
  } = {},
) {
  const hasMaterials = format === "stl" || checkGlb(data);
  element.width = bufferSize;
  element.height = bufferSize;
  const context = element.getContext("2d");
  if (!context) throw new Error("The mesh display could not be created.");
  const display = context;
  // Keep the WebGL surface out of the window compositor and at a fixed size.
  // Dragging the window edge then changes only CSS layout and projection.
  const surface = element.ownerDocument.createElement("canvas");
  surface.width = bufferSize;
  surface.height = bufferSize;
  const renderer = new WebGLRenderer({ canvas: surface, antialias: true, alpha: true });
  const scene = new Scene();
  const camera = new PerspectiveCamera(42, 1, 0.05, 40);
  const initialPosition = new Vector3(3, 2, 4).normalize().multiplyScalar(3.6);
  camera.position.copy(initialPosition);
  const controls = new OrbitControls(camera, element);
  controls.enablePan = false;
  controls.minDistance = 1.25;
  controls.maxDistance = 12;
  controls.update();
  const keyLight = new DirectionalLight(0xffffff, 2.5);
  keyLight.position.set(3, 4, 5);
  scene.add(keyLight, new HemisphereLight(0xffffff, 0x868d9e, 2));
  let model: Object3D | undefined;
  let disposed = false;
  let frame = 0;

  function render() {
    const { clientWidth, clientHeight } = element;
    if (!model || disposed || !clientWidth || !clientHeight) return;
    camera.aspect = clientWidth / clientHeight;
    camera.fov = MathUtils.radToDeg(2 * Math.atan(Math.tan(MathUtils.degToRad(21)) / Math.min(1, camera.aspect)));
    camera.updateProjectionMatrix();
    renderer.render(scene, camera);
    display.clearRect(0, 0, bufferSize, bufferSize);
    display.drawImage(surface, 0, 0);
  }

  function scheduleRender() {
    if (disposed || frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      try {
        render();
      } catch {
        fail();
      }
    });
  }

  function keyboard(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || !model) return;
    const orbit = new Spherical().setFromVector3(camera.position);
    switch (event.key) {
      case "ArrowLeft": orbit.theta -= 0.16; break;
      case "ArrowRight": orbit.theta += 0.16; break;
      case "ArrowUp": orbit.phi -= 0.16; break;
      case "ArrowDown": orbit.phi += 0.16; break;
      case "+":
      case "=": orbit.radius /= 1.15; break;
      case "-": orbit.radius *= 1.15; break;
      case "Home": orbit.setFromVector3(initialPosition); break;
      default: return;
    }
    event.preventDefault();
    orbit.radius = MathUtils.clamp(orbit.radius, controls.minDistance, controls.maxDistance);
    camera.position.setFromSpherical(orbit.makeSafe());
    controls.update();
    scheduleRender();
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelAnimationFrame(frame);
    observer.disconnect();
    element.removeEventListener("keydown", keyboard);
    surface.removeEventListener("webglcontextlost", fail);
    controls.dispose();
    if (model) disposeModel(model);
    renderer.dispose();
    renderer.forceContextLoss();
  }

  function fail() {
    if (disposed) return;
    onError();
    dispose();
  }

  element.addEventListener("keydown", keyboard);
  surface.addEventListener("webglcontextlost", fail);
  controls.addEventListener("change", scheduleRender);
  const observer = new ResizeObserver(scheduleRender);
  observer.observe(element);

  // The loader creates blob URLs for raster textures embedded in the GLB.
  // Block all other resource loads, including URL-bearing extensions.
  const manager = new LoadingManager().setURLModifier((url) => {
    if (url.startsWith("blob:") || isEmbeddedGlbRaster(url)) return url;
    throw new Error("Mesh preview resources must be embedded.");
  });
  const load = format === "stl"
    ? Promise.resolve().then(() => loadStl(data))
    : new GLTFLoader(manager).parseAsync(data, "").then(({ scene }) => scene);
  void load.then((loaded) => {
    if (disposed || signal.aborted) {
      disposeModel(loaded);
      return;
    }
    model = loaded;
    if (!hasMaterials) {
      model.traverse((object) => {
        const mesh = object as Mesh;
        if (!mesh.isMesh) return;
        const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const material of materials) {
          if (material instanceof MeshStandardMaterial) {
            material.metalness = 0;
            material.color.setScalar(0.55);
          }
        }
      });
    }
    const bounds = new Box3().setFromObject(model, true);
    const radius = bounds.getSize(new Vector3()).length() / 2;
    if (!Number.isFinite(radius) || radius <= 0) throw new Error("Invalid mesh dimensions.");
    const fitted = new Group();
    fitted.scale.setScalar(1 / radius);
    fitted.position.copy(bounds.getCenter(new Vector3())).multiplyScalar(-1 / radius);
    fitted.add(model);
    scene.add(fitted);
    render();
    onReady();
  }).catch(fail);

  return {
    dispose,
    setView(azimuth: number) {
      camera.position.copy(initialPosition).applyAxisAngle(new Vector3(0, 1, 0), azimuth);
      controls.update();
      render();
    },
  };
}
