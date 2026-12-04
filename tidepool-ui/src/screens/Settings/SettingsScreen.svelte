<script lang="ts">
  import { onMount } from "svelte";
  import SectionContent from "./SectionContent.svelte";
  import HexLoader from "../../lib/components/HexLoader.svelte";
  import {
    settingsLabels,
    getActiveSection,
    getSectionData,
    getLoading,
    requestSection,
  } from "../../lib/stores/settings.svelte.js";
  onMount(() => {
    requestSection(getActiveSection());
  });
</script>

<div class="settings-screen">

  <div class="settings-main">
    <div class="settings-header">
      <h2>{settingsLabels[getActiveSection()]}</h2>
      <span class="readonly-badge">Read Only</span>
    </div>
    <div class="settings-body">
      {#if getLoading()}
        <div class="loading">
          <HexLoader />
        </div>
      {:else if getSectionData()}
        <SectionContent section={getActiveSection()} data={getSectionData()!} />
      {/if}
    </div>
  </div>
</div>

<style>
  .settings-screen {
    height: 100%;
    display: flex;
  }

  .settings-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .settings-header {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 16px 20px;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .settings-header h2 {
    font-size: 16px;
    font-weight: 600;
  }

  .readonly-badge {
    font-size: 10px;
    padding: 2px 6px;
    border-radius: 8px;
    background: var(--bg3);
    color: var(--fg3);
    text-transform: uppercase;
    letter-spacing: 0.5px;
  }

  .settings-body {
    flex: 1;
    overflow-y: auto;
  }

  .loading {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px;
  }
</style>
