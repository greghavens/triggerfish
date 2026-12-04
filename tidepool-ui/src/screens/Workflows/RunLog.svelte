<script lang="ts">
  import type { WorkflowRunLogEntry } from "../../lib/types.js";
  import { formatTime } from "../../lib/utils/formatTime.js";

  let { entries }: { entries: WorkflowRunLogEntry[] } = $props();
</script>

<ol class="run-log" aria-label="Run log">
  {#each entries as entry}
    <li>
      <time datetime={entry.timestamp}>{formatTime(entry.timestamp)}</time>
      <span>{entry.label}</span>
      <span class="status" class:failed={entry.status === "failed"}>{entry.status}</span>
      {#if entry.duration !== undefined}
        <span class="duration">{entry.duration} ms</span>
      {/if}
    </li>
  {/each}
</ol>

<style>
  .run-log {
    list-style: none;
    margin: 8px 0 0;
    padding: 0 0 0 var(--space-4);
  }

  li {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-1) 0;
    font-size: var(--text-meta);
  }

  time,
  .duration,
  .status {
    color: var(--fg2);
  }

  .status {
    text-transform: capitalize;
  }

  .status.failed {
    color: var(--status-red);
  }
</style>
