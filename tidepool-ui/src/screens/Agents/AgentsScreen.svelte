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
    <h2>Agent sessions</h2>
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
  .session-index h2 { margin: 0; padding: 12px 16px; font-size: 16px; }
  .agents-detail {
    flex: 1;
    min-width: 0;
  }

  .detail-placeholder {
    height: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--fg3);
    font-size: 14px;
  }
</style>
