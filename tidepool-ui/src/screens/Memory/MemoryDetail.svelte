<script lang="ts">
  import type { MemoryEntry } from "../../lib/types.js";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import { deselectEntry, deleteEntry } from "../../lib/stores/memory.svelte.js";
  import { formatTime, formatAgo } from "../../lib/utils/formatTime.js";

  interface Props {
    entry: MemoryEntry;
  }

  let { entry }: Props = $props();
</script>

<div class="memory-detail">
  <div class="detail-header">
    <button class="back-btn" aria-label="Back to memory search" onclick={deselectEntry}>
      <Icon name="back" size={16} />
      Back
    </button>
    <TaintBadge level={entry.classification} />
  </div>

  <div class="detail-content">
    <pre>{entry.content}</pre>
  </div>

  <div class="detail-meta">
    <div class="meta-item">
      <span class="meta-label">Created</span>
      <span>{formatTime(entry.createdAt)} ({formatAgo(entry.createdAt)})</span>
    </div>
    <div class="meta-item">
      <span class="meta-label">Updated</span>
      <span>{formatTime(entry.updatedAt)} ({formatAgo(entry.updatedAt)})</span>
    </div>
    {#if entry.sessionId}
      <div class="meta-item">
        <span class="meta-label">Session</span>
        <code>{entry.sessionId}</code>
      </div>
    {/if}
    {#if entry.tags.length > 0}
      <div class="meta-item">
        <span class="meta-label">Tags</span>
        <div class="tags">
          {#each entry.tags as tag}
            <span class="tag">{tag}</span>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <div class="detail-actions">
    <button class="delete-btn" onclick={() => deleteEntry(entry.id)}>
      <Icon name="trash" size={14} />
      Delete
    </button>
  </div>
</div>

<style>
  .memory-detail {
    height: 100%;
    display: flex;
    flex-direction: column;
    overflow-y: auto;
  }

  .detail-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-3) var(--space-4);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .back-btn {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    color: var(--fg2);
    font-size: var(--text-control);
  }

  .back-btn:hover {
    color: var(--accent);
  }

  .detail-content {
    padding: var(--space-4);
    flex: 1;
  }

  .detail-content pre {
    white-space: pre-wrap;
    word-break: break-word;
    font-size: var(--text-control);
    line-height: 1.6;
    background: none;
    border: none;
    padding: 0;
  }

  .detail-meta {
    padding: var(--space-3) var(--space-4);
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .meta-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-meta);
  }

  .meta-label {
    font-weight: 600;
    color: var(--fg2);
    min-width: 60px;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    font-size: var(--text-meta);
  }

  .tags {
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

  .detail-actions {
    padding: var(--space-3) var(--space-4);
    border-top: 1px solid var(--border);
    flex-shrink: 0;
  }

  .delete-btn {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) var(--space-3);
    border-radius: var(--radius);
    color: var(--status-red);
    background: var(--surface-danger);
    font-size: var(--text-control);
  }

  .delete-btn:hover {
    background: var(--surface-danger);
  }
</style>
