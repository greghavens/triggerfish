<script lang="ts">
  import { meshBytes, showMesh, type MeshFormat } from "./mesh_viewer.js";

  let { data, filename, format, onloaded }: {
    data: string;
    filename: string;
    format: MeshFormat;
    onloaded: () => void;
  } = $props();

  let element = $state<HTMLCanvasElement>();
  let status = $state<"loading" | "ready" | "unavailable">("loading");
  let download = $state("");
  const controlsId = $props.id();

  $effect(() => {
    if (!element) return;
    status = "loading";
    download = "";
    onloaded();
    const controller = new AbortController();
    let url: string | undefined;
    let dispose: (() => void) | undefined;
    try {
      const bytes = meshBytes(data);
      url = URL.createObjectURL(new Blob([bytes], { type: format === "stl" ? "model/stl" : "model/gltf-binary" }));
      download = url;
      dispose = showMesh(element, bytes.buffer, controller.signal,
        () => { status = "ready"; },
        () => { status = "unavailable"; }, format).dispose;
    } catch {
      status = "unavailable";
    }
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
