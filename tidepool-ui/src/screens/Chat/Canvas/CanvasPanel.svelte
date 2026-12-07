<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import CanvasRenderer from "./CanvasRenderer.svelte";
  import type { ChatCanvas } from "../../../lib/stores/canvas.svelte.js";

  let { canvas, chatId, visible }: { canvas: ChatCanvas; chatId: string; visible: boolean } = $props();
  const opened = new SvelteSet<string>();
  $effect(() => {
    if (canvas.activeId) opened.add(canvas.activeId);
    for (const id of opened) {
      if (!canvas.renders.some(output => output.id === id)) opened.delete(id);
    }
  });
</script>

<div class="canvas-panel">
  {#each canvas.renders as output (output.id)}
    {#if opened.has(output.id)}
      <div class="document" hidden={canvas.activeId !== output.id}>
        <CanvasRenderer {chatId} payload={output.payload} active={visible && canvas.activeId === output.id} />
      </div>
    {/if}
  {/each}
</div>

<style>
  .canvas-panel { height: 100%; min-width: 0; overflow: hidden; border-left: 1px solid var(--border); }
  .document { height: 100%; }
  .document[hidden] { display: none; }
</style>
