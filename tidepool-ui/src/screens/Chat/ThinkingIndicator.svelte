<script lang="ts">
  import HexLoader from "../../lib/components/HexLoader.svelte";
  let { waiting = false }: { waiting?: boolean } = $props();
</script>

<div class="thinking" role="status">
  <HexLoader size={8} />
  <span class="thinking-text">{waiting ? "Waiting for the model…" : "Working…"}</span>
</div>

<style>
  .thinking {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    color: var(--fg2);
    font-size: var(--text-control);
  }


</style>
