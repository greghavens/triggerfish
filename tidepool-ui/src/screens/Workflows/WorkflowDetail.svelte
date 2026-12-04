<script lang="ts">
  import Icon from "../../lib/components/Icon.svelte";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import HexLoader from "../../lib/components/HexLoader.svelte";
  import RunHistory from "./RunHistory.svelte";
  import {
    getWorkflowDetail,
    getWorkflowStart,
    getActiveRuns,
    startWorkflow,
    deleteWorkflow,
  } from "../../lib/stores/workflows.svelte.js";
  import type { ClassificationLevel } from "../../lib/types.js";

  interface Props {
    name: string;
    onschedule?: (name: string) => void;
  }

  let { name, onschedule }: Props = $props();

  const detail = $derived(getWorkflowDetail());
  const start = $derived(getWorkflowStart(name));
  const active = $derived(getActiveRuns().some((run) => run.workflowName === name));
  const isLoaded = $derived(detail?.name === name && detail?.found !== false);
  const notFound = $derived(detail?.name === name && detail?.found === false);
  const description = $derived((detail?.description as string) ?? "");
  const classification = $derived(
    (detail?.classification as string) ?? "PUBLIC",
  );
  const yaml = $derived((detail?.yaml as string) ?? "");
  const tasks = $derived(
    (detail?.tasks as Array<{ name: string; tool: string }>) ?? [],
  );
</script>

<div class="workflow-detail">
  <div class="detail-header">
    <h1>{name}</h1>
    {#if isLoaded}
      <TaintBadge level={classification as ClassificationLevel} />
    {/if}
  </div>

  {#if notFound}
    <div class="not-found">Workflow not found</div>
    <RunHistory embedded />
  {:else if isLoaded}
    {#if description}
      <p class="detail-desc">{description}</p>
    {/if}
    <div class="detail-actions">
      <button class="run-btn" disabled={start?.pending} onclick={() => startWorkflow(name)}>
        <Icon name="play" size={14} />
        {#if start?.pending}
          {active ? "Run in progress" : "Starting run…"}
        {:else}
          Run Workflow
        {/if}
      </button>
      <button
        class="schedule-btn"
        onclick={() => { if (onschedule) onschedule(name); }}
      >
        <Icon name="refresh" size={14} /> Schedule
      </button>
      <button class="delete-btn" onclick={() => deleteWorkflow(name)}>
        <Icon name="trash" size={14} /> Delete
      </button>
    </div>
    {#if start?.error}
      <p class="run-error" role="alert">{start.error}</p>
    {/if}
    <RunHistory embedded />
    {#if tasks.length > 0}
      <div class="tasks-section">
        <h4>Tasks ({tasks.length})</h4>
        {#each tasks as task, i}
          <div class="task-item">
            <span class="task-num">{i + 1}</span>
            <span class="task-name">{task.name}</span>
            {#if task.tool}
              <code class="task-tool">{task.tool}</code>
            {/if}
          </div>
        {/each}
      </div>
    {/if}
    {#if yaml}
      <div class="yaml-section">
        <h4>Definition</h4>
        <pre class="yaml-block"><code>{yaml}</code></pre>
      </div>
    {/if}
  {:else}
    <div class="loading">
      <HexLoader />
    </div>
  {/if}
</div>

<style>
  .workflow-detail {
    padding: var(--space-4);
  }

  .not-found {
    padding: 32px;
    text-align: center;
    color: var(--fg2);
  }

  .loading {
    padding: 32px;
    display: flex;
    justify-content: center;
  }

  .detail-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--space-3);
  }


  .detail-desc {
    color: var(--fg2);
    margin-bottom: var(--space-4);
    line-height: 1.6;
  }

  .tasks-section {
    margin-bottom: var(--space-4);
  }

  .tasks-section h4,
  .yaml-section h4 {
    font-size: var(--text-section);
    font-weight: 600;
    color: var(--fg2);
    text-transform: uppercase;
    letter-spacing: 0.5px;
    margin-bottom: var(--space-2);
  }

  .task-item {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-1) 0;
    border-bottom: 1px solid var(--border);
    font-size: var(--text-control);
  }

  .task-num {
    width: 20px;
    text-align: center;
    color: var(--fg2);
    font-size: var(--text-meta);
  }

  .task-name {
    flex: 1;
  }

  .task-tool {
    font-size: var(--text-meta);
    color: var(--accent);
    background: var(--accent-dim);
    padding: 1px var(--space-1);
    border-radius: var(--radius-sm);
  }

  .yaml-section {
    margin-bottom: var(--space-4);
  }

  .yaml-block {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-3);
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: var(--text-meta);
    line-height: 1.5;
    color: var(--fg);
    white-space: pre;
  }

  .detail-actions {
    margin-bottom: var(--space-4);
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }

  .run-btn,
  .schedule-btn,
  .delete-btn {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius);
    font-weight: 600;
    font-size: var(--text-control);
  }

  .run-btn {
    background: var(--accent);
    color: var(--bg);
  }

  .run-btn:hover {
    opacity: 0.9;
  }

  .run-btn:disabled {
    opacity: 0.6;
  }

  .run-error {
    color: var(--status-red);
    margin-bottom: var(--space-4);
  }

  .schedule-btn {
    background: var(--bg4);
    color: var(--fg);
  }

  .schedule-btn:hover {
    background: var(--accent-dim);
    color: var(--accent);
  }

  .delete-btn {
    background: var(--bg4);
    color: var(--fg2);
  }

  .delete-btn:hover {
    background: var(--surface-danger);
    color: var(--status-red);
  }
</style>
