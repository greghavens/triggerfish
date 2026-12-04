<script lang="ts">
  import type { TaintEvent } from "../../lib/types.js";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import { formatTime } from "../../lib/utils/formatTime.js";

  interface Props {
    events: TaintEvent[];
  }

  let { events }: Props = $props();
</script>

{#if events.length > 0}
  <div class="taint-timeline">
    <h4 class="timeline-title">Taint History</h4>
    {#each events as event}
      <div class="taint-event">
        <TaintBadge level={event.previous} small />
        <span class="taint-arrow">&rarr;</span>
        <TaintBadge level={event.current} small />
        <span class="taint-reason">{event.reason}</span>
        <span class="taint-time">{formatTime(event.timestamp)}</span>
      </div>
    {/each}
  </div>
{/if}

<style>
  .taint-timeline {
    padding: var(--space-3) 0;
  }

  .timeline-title {
    font-size: var(--text-meta);
    font-weight: 600;
    color: var(--fg2);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: var(--space-2);
  }

  .taint-event {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1) 0;
    font-size: var(--text-meta);
  }

  .taint-arrow {
    color: var(--fg2);
  }

  .taint-reason {
    color: var(--fg2);
    flex: 1;
  }

  .taint-time {
    color: var(--fg2);
    font-size: var(--text-meta);
  }
</style>
