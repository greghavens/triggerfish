<script lang="ts">
  import type { Snippet } from "svelte";
  import { SvelteSet } from "svelte/reactivity";
  import CanvasRenderer from "./CanvasRenderer.svelte";
  import type { ChatCanvas } from "../../../lib/stores/canvas.svelte.js";

  let { id, active = true, visible, widthPercent = 50, toggle, canvas, chatId, children }: {
    id: string; active?: boolean; visible: boolean; widthPercent?: number; toggle: () => void;
    canvas?: ChatCanvas; chatId?: string; children?: Snippet;
  } = $props();
  const opened = new SvelteSet<string>();
  $effect(() => {
    if (!canvas) return;
    if (canvas.activeId) opened.add(canvas.activeId);
    for (const id of opened) {
      if (!canvas.renders.some(output => output.id === id)) opened.delete(id);
    }
  });
</script>

{#if active}
  <button type="button" class="canvas-handle" class:closed={!visible}
    aria-expanded={visible} aria-controls={id} aria-label={visible ? "Collapse Canvas" : "Expand Canvas"}
    onclick={toggle}><span aria-hidden="true"></span></button>
{/if}
<div class="canvas-slot" {id} style:--canvas-width={`${widthPercent}%`} hidden={!active || !visible}>
  <div class="canvas-panel">
    {#if canvas && chatId}
      {#each canvas.renders as output (output.id)}
        {#if opened.has(output.id)}
          <div class="document" hidden={canvas.activeId !== output.id}>
            <CanvasRenderer {chatId} payload={output.payload} active={active && visible && canvas.activeId === output.id} />
          </div>
        {/if}
      {/each}
    {:else}
      {@render children?.()}
    {/if}
  </div>
</div>

<style>
  .canvas-slot { flex: 0 0 min(var(--canvas-width), calc(100% - min(15rem, 40%))); min-width: 0; }
  .canvas-slot[hidden] { display: none; }
  .canvas-handle {
    flex: 0 0 16px; align-self: center; height: 48px; display: grid; place-items: center;
    border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg2); color: var(--fg2);
  }
  .canvas-handle:hover, .canvas-handle:focus-visible { color: var(--accent); border-color: currentColor; }
  .canvas-handle span { width: 0; height: 0; border-block: 5px solid transparent; border-left: 5px solid currentColor; }
  .canvas-handle.closed span { transform: rotate(180deg); }
  .canvas-panel { height: 100%; min-width: 0; overflow: hidden; border-left: 1px solid var(--border); }
  .document { height: 100%; }
  .document[hidden] { display: none; }
</style>
