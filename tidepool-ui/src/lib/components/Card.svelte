<script lang="ts">
  import type { Snippet } from "svelte";

  interface Props {
    borderColor?: string;
    hover?: boolean;
    children: Snippet;
  }

  let { borderColor, hover = false, children }: Props = $props();
</script>

<div
  class="card surface-panel"
  class:hover
  style:border-left-color={borderColor}
  style:border-left-width={borderColor ? "3px" : undefined}
>
  {@render children()}
</div>

<style>
  .card {
    padding: var(--space-4);
  }

  .hover:hover { background: var(--bg3); }
</style>
