<script lang="ts">
  import { onMount } from "svelte";
  import ClassificationSources from "./ClassificationSources.svelte";
  import type { ClassificationEditor } from "../../../../src/core/types/classification_settings.ts";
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
      <h1>{settingsLabels[getActiveSection()]}</h1>
      {#if getActiveSection()!=="classification"}<span class="readonly-badge">Read Only</span>{/if}
    </div>
    <div class="settings-body">
      {#if getLoading()}
        <div class="loading" role="status" aria-label="Loading settings">
          <HexLoader />
        </div>
      {:else if getSectionData()}
        {#if getActiveSection()==="classification" && getSectionData()?.editor}
          <ClassificationSources editor={getSectionData()!.editor as ClassificationEditor}/>
        {:else}<SectionContent section={getActiveSection()} data={getSectionData()!} />{/if}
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
    gap: var(--space-3);
    padding: var(--screen-inset);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .readonly-badge {
    font-size: var(--text-meta);
    padding: 2px var(--space-1);
    border-radius: var(--radius);
    background: var(--bg3);
    color: var(--fg2);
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
