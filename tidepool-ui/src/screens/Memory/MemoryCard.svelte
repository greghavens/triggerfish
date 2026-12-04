<script lang="ts">
  import type { MemoryEntry } from "../../lib/types.js";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import { formatAgo } from "../../lib/utils/formatTime.js";

  interface Props {
    entry: MemoryEntry;
    onclick: () => void;
  }

  let { entry, onclick }: Props = $props();

  const preview = $derived(
    entry.content.length > 150 ? entry.content.slice(0, 150) + "..." : entry.content,
  );
</script>

<button type="button" class="memory-card list-row" {onclick}>
  <span class="card-content">{preview}</span>
  <span class="row-heading">
    <TaintBadge level={entry.classification} small />
    <span class="row-meta">{formatAgo(entry.updatedAt)}</span>
  </span>
  {#if entry.tags.length > 0}
    <span class="card-tags">
      {#each entry.tags as tag}
        <span class="tag">{tag}</span>
      {/each}
    </span>
  {/if}
</button>

<style>
  .card-content {
    display: block;
    font-size: var(--text-control);
    color: var(--fg);
    line-height: 1.5;
    margin-bottom: var(--space-2);
    word-break: break-word;
  }

  .card-tags {
    display: flex;
    gap: var(--space-1);
    flex-wrap: wrap;
  }

  .tag {
    padding: 1px var(--space-1);
    border-radius: var(--radius);
    font-size: var(--text-meta);
    background: var(--bg4);
    color: var(--fg2);
  }
</style>
