<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import SessionList from "./SessionList.svelte";
  import SessionDetail from "./SessionDetail.svelte";
  import { requestSessionList, getSelectedSession } from "../../lib/stores/agents.svelte.js";

  onMount(() => {
    requestSessionList();
  });
</script>

<div class="agents-screen">
  <section class="session-index" aria-label="Agent sessions">
    <h1>Agent sessions</h1>
    <SessionList />
  </section>
  <div class="agents-detail">
    {#if getSelectedSession()}
      <SessionDetail session={getSelectedSession()!} />
    {:else}
      <div class="detail-placeholder">
        <p>Select a session to view details</p>
      </div>
    {/if}
  </div>
</div>

<style>
  .agents-screen {
    height: 100%;
    display: flex;
  }

  .session-index { width: min(40%, 300px); display: flex; flex-direction: column; border-right: 1px solid var(--border); }
  .session-index h1 { padding: var(--screen-inset); }
  .agents-detail {
    flex: 1;
    min-width: 0;
  }

  .detail-placeholder {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--fg2);
    font-size: var(--text-body);
  }
</style>
