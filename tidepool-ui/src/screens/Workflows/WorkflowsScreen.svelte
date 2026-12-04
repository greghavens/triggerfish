<script lang="ts">
  import { onMount } from "svelte";
  import WorkflowList from "./WorkflowList.svelte";
  import WorkflowDetail from "./WorkflowDetail.svelte";
  import RunCard from "./RunCard.svelte";
  import RunHistory from "./RunHistory.svelte";
  import ScheduleDialog from "./ScheduleDialog.svelte";
  import {
    getWorkflows,
    getActiveRuns,
    getSelectedWorkflow,
    requestWorkflowDetail,
    getWorkflowView,
    subscribeLive,
    unsubscribeLive,
  } from "../../lib/stores/workflows.svelte.js";
  import { isConnected, offTopic, onTopic } from "../../lib/stores/websocket.svelte.js";

  const selectedName = $derived(getSelectedWorkflow());
  let schedulingName: string | null = $state(null);

  onMount(() => {
    const reconnect = (message: Record<string, unknown>) => {
      if (message.type === "ws_connected") subscribeLive();
    };
    onTopic("shell", reconnect);
    if (isConnected()) subscribeLive();
    return () => {
      offTopic("shell", reconnect);
      unsubscribeLive();
    };
  });

  function handleSchedule(name: string): void {
    schedulingName = name;
  }
</script>

<div class="workflows-screen">
  <div class="wf-main">
    {#if getActiveRuns().length > 0}
      <div class="runs-section">
        <h3 class="section-title">Active Runs</h3>
        <div class="runs-list">
          {#each getActiveRuns() as run (run.runId)}
            <RunCard {run} />
          {/each}
        </div>
      </div>
    {/if}

    <div class="detail-section">
      {#if selectedName}
        <WorkflowDetail name={selectedName} onschedule={handleSchedule} />
      {:else if getWorkflowView() === "saved"}
        <section aria-label="Saved workflows">
          <h2>Saved workflows</h2>
          <WorkflowList workflows={getWorkflows()} {selectedName}
            onselect={requestWorkflowDetail} onschedule={handleSchedule} />
        </section>
      {:else}
        <RunHistory />
      {/if}
    </div>
  </div>
</div>

{#if schedulingName}
  <ScheduleDialog
    workflowName={schedulingName}
    onclose={() => schedulingName = null}
  />
{/if}

<style>
  .workflows-screen {
    height: 100%;
    display: flex;
  }

  h2 { margin: 0; padding: 16px; font-size: 16px; }
  .wf-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
    overflow: hidden;
  }

  .runs-section {
    border-bottom: 1px solid var(--border);
    padding: 16px;
    max-height: 250px;
    overflow-y: auto;
  }

  .section-title {
    font-size: 12px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--fg3);
    margin-bottom: 8px;
  }

  .runs-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .detail-section {
    flex: 1;
    overflow: auto;
  }

</style>
