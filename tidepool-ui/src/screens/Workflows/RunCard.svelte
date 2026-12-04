<script lang="ts">
  import type { WorkflowActiveRun } from "../../lib/types.js";
  import StatusDot from "../../lib/components/StatusDot.svelte";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import ContextMenu from "../../lib/components/ContextMenu.svelte";
  import { controlRun, getRunLog } from "../../lib/stores/workflows.svelte.js";
  import { formatAgo } from "../../lib/utils/formatTime.js";
  import RunLog from "./RunLog.svelte";

  interface Props {
    run: WorkflowActiveRun;
  }

  let { run }: Props = $props();

  let ctxMenu: { x: number; y: number } | null = $state(null);
  const log = $derived(getRunLog(run.runId, true));

  const statusColor = $derived(
    run.status === "running" ? "green" as const
    : run.status === "paused" ? "yellow" as const
    : "red" as const,
  );

  const ctxItems = $derived(() => {
    const items: Array<{ label: string; action: () => void; danger?: boolean }> = [];
    if (run.status === "running") {
      items.push({ label: "Pause", action: () => controlRun(run.runId, "pause") });
    } else if (run.status === "paused") {
      items.push({ label: "Resume", action: () => controlRun(run.runId, "unpause") });
    }
    items.push({ label: "Stop", action: () => controlRun(run.runId, "stop"), danger: true });
    return items;
  });

  function handleContextMenu(e: MouseEvent): void {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY };
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="run-card list-row" oncontextmenu={handleContextMenu}>
  <div class="row-heading">
    <span class="run-name">{run.workflowName}</span>
    <StatusDot color={statusColor} />
    <span class="row-meta">{run.status}</span>
    {#if run.taint}
      <TaintBadge level={run.taint} small />
    {/if}
  </div>
  <div class="run-info">
    <span class="run-task">
      {#if run.currentTaskName}
        Task {run.currentTaskIndex + 1}: {run.currentTaskName}
      {:else}
        Starting…
      {/if}
    </span>
    <span class="row-meta">{formatAgo(run.startedAt)}</span>
  </div>
  <div class="run-actions">
    {#if run.status === "running"}
      <button class="action-btn" onclick={() => controlRun(run.runId, "pause")}>Pause</button>
    {:else if run.status === "paused"}
      <button class="action-btn" onclick={() => controlRun(run.runId, "unpause")}>Resume</button>
    {/if}
    <button class="action-btn danger" onclick={() => controlRun(run.runId, "stop")}>Stop</button>
  </div>
  {#if log?.length}
    <details class="live-log">
      <summary>Run log</summary>
      <RunLog entries={log} />
    </details>
  {/if}
</div>

{#if ctxMenu}
  <ContextMenu items={ctxItems()} x={ctxMenu.x} y={ctxMenu.y} onclose={() => ctxMenu = null} />
{/if}

<style>
  .run-name {
    font-weight: 500;
  }

  .run-info {
    display: flex;
    justify-content: space-between;
    font-size: var(--text-meta);
    color: var(--fg2);
    margin-bottom: var(--space-2);
  }

  .run-task {
    font-family: var(--font-mono);
    font-size: var(--text-meta);
  }

  .run-actions {
    display: flex;
    gap: var(--space-1);
  }

  .live-log {
    margin-top: var(--space-2);
    font-size: var(--text-meta);
  }

  .live-log summary {
    cursor: pointer;
  }

  .action-btn {
    padding: var(--space-1) var(--space-2);
    border-radius: var(--radius-sm);
    font-size: var(--text-control);
    font-weight: 500;
    background: var(--bg4);
    color: var(--fg2);
  }

  .action-btn:hover {
    color: var(--fg);
    background: var(--accent-dim);
  }

  .danger:hover {
    background: var(--surface-danger);
    color: var(--status-red);
  }
</style>
