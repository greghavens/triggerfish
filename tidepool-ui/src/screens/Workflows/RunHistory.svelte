<script lang="ts">
  import { SvelteSet } from "svelte/reactivity";
  import RunLog from "./RunLog.svelte";
  import {
    getRunHistory,
    getRunLog,
    requestRunLog,
  } from "../../lib/stores/workflows.svelte.js";

  let { embedded = false }: { embedded?: boolean } = $props();
  const history = $derived(getRunHistory());
  const opened = new SvelteSet<string>();

  function onToggle(event: Event, runId: string): void {
    const details = event.currentTarget as HTMLDetailsElement;
    if (!details.open || opened.has(runId)) return;
    opened.add(runId);
    requestRunLog(runId);
  }
</script>

<section aria-label="Run history" class="history">
  <svelte:element this={embedded ? "h2" : "h1"}>Run history</svelte:element>
  {#if history === null}
    <p>Loading run history…</p>
  {:else if history.length === 0}
    <p>No runs yet.</p>
  {:else}
    {#each history as run (run.runId)}
      <details class="run-history-item" ontoggle={(event) => onToggle(event, run.runId)}>
        <summary>
          <span class="run-label">{run.workflowName}</span>
          <span class="status" class:failed={run.status === "failed"}>{run.status}</span>
          <time datetime={run.startedAt}>{new Date(run.startedAt).toLocaleString()}</time>
        </summary>
        {#if opened.has(run.runId)}
          {@const log = getRunLog(run.runId)}
          {#if run.error}<p class="error">{run.error}</p>{/if}
          {#if log === undefined}
            <p class="log-state">Loading run log…</p>
          {:else if log === null}
            <p class="log-state">Run log unavailable.</p>
          {:else if log.length === 0}
            <p class="log-state">No step events were recorded for this run.</p>
          {:else}
            <RunLog entries={log} />
          {/if}
        {/if}
      </details>
    {/each}
  {/if}
</section>

<style>
  .history {
    padding: var(--space-4);
  }


  .history p {
    font-size: var(--text-control);
    color: var(--fg2);
  }

  .run-history-item {
    border-bottom: 1px solid var(--border);
    padding: var(--space-2) 0;
  }

  summary {
    cursor: pointer;
    font-size: var(--text-control);
  }

  .run-label {
    margin-left: 6px;
    font-weight: 500;
  }

  .status,
  time {
    color: var(--fg2);
    margin-left: 10px;
  }

  .status {
    text-transform: capitalize;
  }

  .status.failed,
  .history p.error {
    color: var(--status-red);
  }

  .error,
  .log-state {
    padding: var(--space-2) 0 0 var(--space-4);
  }
</style>
