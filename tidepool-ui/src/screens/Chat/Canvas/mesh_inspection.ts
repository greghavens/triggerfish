import { meshBytes, showMesh } from "./mesh_viewer.js";

const VIEW_SIZE = 400;

/** Start the private renderer on a blank context without the normal app or WebSocket. */
export function startMeshInspectionRenderer() {
  const scope = globalThis as typeof globalThis & {
    captureMeshInspection?: (data: string) => Promise<string>;
  };
  scope.captureMeshInspection = async (data) => {
    const source = document.createElement("canvas");
    source.style.width = `${VIEW_SIZE}px`;
    source.style.height = `${VIEW_SIZE}px`;
    document.body.append(source);
    const composite = document.createElement("canvas");
    composite.width = VIEW_SIZE * 2;
    composite.height = VIEW_SIZE;
    const context = composite.getContext("2d");
    const abort = new AbortController();
    let preview: ReturnType<typeof showMesh> | undefined;
    try {
      if (!context) throw new Error("The inspection canvas could not be created.");
      await new Promise<void>((resolve, reject) => {
        preview = showMesh(source, meshBytes(data).buffer, abort.signal, resolve,
          () => reject(new Error("This GLB could not be rendered.")),
          { bufferSize: VIEW_SIZE });
      });
      context.fillStyle = getComputedStyle(document.documentElement).getPropertyValue("--bg2").trim();
      context.fillRect(0, 0, composite.width, composite.height);
      for (const [index, angle] of [0, Math.PI].entries()) {
        preview!.setView(angle);
        context.drawImage(source, index * VIEW_SIZE, 0, VIEW_SIZE, VIEW_SIZE);
      }
      return composite.toDataURL("image/jpeg", 0.9).slice("data:image/jpeg;base64,".length);
    } finally {
      abort.abort();
      preview?.dispose();
      source.remove();
    }
  };
}
