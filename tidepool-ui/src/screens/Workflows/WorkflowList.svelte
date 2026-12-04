<script lang="ts">
  import type { WorkflowListEntry } from "../../lib/types.js";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import ContextMenu from "../../lib/components/ContextMenu.svelte";
  import {
    startWorkflow,
    deleteWorkflow,
  } from "../../lib/stores/workflows.svelte.js";
  import { formatAgo } from "../../lib/utils/formatTime.js";

  interface Props {
    workflows: WorkflowListEntry[];
    selectedName: string | null;
    onselect: (name: string) => void;
    onschedule?: (name: string) => void;
  }

  let { workflows, selectedName, onselect, onschedule }: Props = $props();

  let ctxMenu: { x: number; y: number; name: string } | null = $state(null);

  function handleContextMenu(e: MouseEvent, name: string): void {
    e.preventDefault();
    ctxMenu = { x: e.clientX, y: e.clientY, name };
  }

  const ctxItems = $derived(() => {
    if (!ctxMenu) return [];
    const wfName = ctxMenu.name;
    return [
      {
        label: "Run Now",
        action: () => {
          onselect(wfName);
          startWorkflow(wfName);
        },
      },
      {
        label: "Schedule\u2026",
        action: () => { if (onschedule) onschedule(wfName); },
      },
      {
        label: "View Definition",
        action: () => onselect(wfName),
      },
      { label: "Delete", action: () => deleteWorkflow(wfName), danger: true },
    ];
  });
</script>

<div class="workflow-list">
  {#each workflows as wf (wf.name)}
    <button
      type="button"
      class="wf-item list-row"
      title={wf.name}
      class:selected={selectedName === wf.name}
      aria-pressed={selectedName === wf.name}
      onclick={() => onselect(wf.name)}
      oncontextmenu={(e) => handleContextMenu(e, wf.name)}
    >
      <span class="row-heading">
        <span class="wf-name">{wf.name}</span>
        <TaintBadge level={wf.classification} small />
      </span>
      {#if wf.description}
        <span class="wf-desc">{wf.description}</span>
      {/if}
      <span class="row-meta">Saved {formatAgo(wf.savedAt)}</span>
    </button>
  {/each}
  {#if workflows.length === 0}
    <div class="empty">No saved workflows</div>
  {/if}
</div>

{#if ctxMenu}
  <ContextMenu items={ctxItems()} x={ctxMenu.x} y={ctxMenu.y} onclose={() => ctxMenu = null} />
{/if}

<style>
  .workflow-list {
    overflow-y: auto;
    flex: 1;
  }

  .wf-name {
    font-weight: 500;
    font-size: var(--text-control);
  }

  .wf-desc {
    display: block;
    font-size: var(--text-meta);
    color: var(--fg2);
    margin-bottom: var(--space-1);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .empty {
    padding: 32px var(--space-4);
    text-align: center;
    color: var(--fg2);
  }
</style>
