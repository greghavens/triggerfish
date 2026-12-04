<script lang="ts">
  import CanvasRenderer from "./CanvasRenderer.svelte";
  import type { ChatCanvas } from "../../../lib/stores/canvas.svelte.js";
  let { canvas, chatId }: { canvas: ChatCanvas; chatId: string } = $props();
</script>

<div class="canvas-panel">
  <CanvasRenderer {chatId} payload={canvas.current} />
</div>

<style>
  .canvas-panel { height: 100%; min-width: 0; overflow: hidden; border-left: 1px solid var(--border); }
</style>
