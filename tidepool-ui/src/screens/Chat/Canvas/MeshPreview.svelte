<script lang="ts">
  import { meshBytes, showMesh, type MeshFormat } from "./mesh_viewer.js";
  import { CANVAS_STL_PATH } from "../../../../../src/tools/tidepool/canvas_protocol.ts";
  import { tidepoolSessionKey } from "../../../lib/stores/websocket.svelte.js";

  let { data, fileId, filename, format, onloaded }: {
    data?: string;
    fileId?: string;
    filename: string;
    format: MeshFormat;
    onloaded: () => void;
  } = $props();

  let element = $state<HTMLCanvasElement>();
  let status = $state<"loading" | "ready" | "unavailable">("loading");
  let download = $state("");
  const controlsId = $props.id();

  $effect(() => {
    const canvas = element;
    if (!canvas) return;
    const inlineData = data;
    const reference = fileId;
    const meshType = format;
    const loaded = onloaded;
    status = "loading";
    download = "";
    const controller = new AbortController();
    let url: string | undefined;
    let dispose: (() => void) | undefined;

    async function meshBuffer() {
      if (!reference) {
        loaded();
        return meshBytes(inlineData ?? "").buffer;
      }
      const key = tidepoolSessionKey();
      const response = await fetch(CANVAS_STL_PATH + encodeURIComponent(reference), {
        headers: key ? { Authorization: "Bearer " + key } : {},
        signal: controller.signal,
        redirect: "error",
      });
      if (!response.ok) throw new Error("Could not load the workspace STL.");
      return response.arrayBuffer();
    }

    void meshBuffer().then((buffer) => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(new Blob([buffer], { type: meshType === "stl" ? "model/stl" : "model/gltf-binary" }));
      download = url;
      dispose = showMesh(canvas, buffer, controller.signal,
        () => {
          status = "ready";
          if (reference) loaded();
        },
        () => { status = "unavailable"; }, { format: meshType }).dispose;
    }).catch(() => {
      if (!controller.signal.aborted) status = "unavailable";
    });

    return () => {
      controller.abort();
      dispose?.();
      if (url) URL.revokeObjectURL(url);
    };
  });
</script>

<div class="mesh-preview" data-preview={status}>
  <div class="viewport">
    <canvas
      bind:this={element}
      aria-label="3D mesh preview"
      aria-describedby={status === "ready" ? controlsId : undefined}
      tabindex={status === "ready" ? 0 : -1}
    ></canvas>
    {#if status !== "ready"}
      <p role="status">{status === "loading" ? "Loading 3D preview…" : "3D preview unavailable."}</p>
    {/if}
  </div>
  <div class="controls">
    {#if download}<a href={download} download={filename}>Download {filename}</a>{/if}
    {#if status === "ready"}
      <p id={controlsId}>Drag or use arrow keys to rotate. Scroll, pinch, or use + and − to zoom. Home resets the view.</p>
    {/if}
  </div>
</div>

<style>
  .mesh-preview {
    display: flex;
    flex-direction: column;
    height: 100%;
    min-width: 0;
    background: var(--bg2);
  }
  .viewport { flex: 1; min-height: 0; position: relative; }
  canvas { display: block; width: 100%; height: 100%; }
  [data-preview="ready"] canvas { cursor: grab; }
  [data-preview="ready"] canvas:active { cursor: grabbing; }
  canvas:focus-visible { outline-offset: calc(-1 * var(--space-1)); }
  .viewport p {
    position: absolute;
    inset: 0;
    display: grid;
    place-content: center;
    padding: var(--space-4);
    color: var(--fg2);
    pointer-events: none;
  }
  .controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2) var(--space-4);
    padding: var(--space-3) var(--space-4);
    border-top: 1px solid var(--border);
  }
  .controls p { margin: 0; color: var(--fg2); font-size: var(--text-control); }
  a { color: var(--accent); overflow-wrap: anywhere; }
</style>
