<script lang="ts">
  import HexLoader from "../../lib/components/HexLoader.svelte";
  let { waiting = false }: { waiting?: boolean } = $props();
</script>

<div class="thinking">
  <HexLoader size={8} />
  <span class="thinking-text">{waiting ? "Waiting for the model…" : "Working…"}</span>
</div>

<style>
  .thinking {
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 12px 16px;
    color: var(--fg3);
    font-size: 13px;
  }

  .thinking-text {
    opacity: 0.7;
  }
</style>
