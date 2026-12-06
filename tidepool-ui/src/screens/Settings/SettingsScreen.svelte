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
    getHonestyReviewError,
    getHonestyReviewPending,
    requestSection,
    setHonestyReview,
  } from "../../lib/stores/settings.svelte.js";
  import { isConnected } from "../../lib/stores/websocket.svelte.js";

  const reviewSetting = $derived(
    getActiveSection() === "general" ? getSectionData()?.honestyReviewEnabled : undefined,
  );
  const reviewUnavailable = $derived(getHonestyReviewPending() || !isConnected());

  function changeHonestyReview(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const enabled = input.checked;
    input.checked = reviewSetting === true;
    if (!reviewUnavailable) setHonestyReview(enabled);
  }

  onMount(() => {
    requestSection(getActiveSection());
  });
</script>

<div class="settings-screen">

  <div class="settings-main">
    <div class="settings-header">
      <h1>{settingsLabels[getActiveSection()]}</h1>
      {#if getActiveSection()!=="classification" && typeof reviewSetting !== "boolean"}
        <span class="readonly-badge">Read Only</span>
      {/if}
    </div>
    <div class="settings-body">
      {#if getLoading()}
        <div class="loading" role="status" aria-label="Loading settings">
          <HexLoader />
        </div>
      {:else if getSectionData()}
        {#if getActiveSection()==="classification" && getSectionData()?.editor}
          <ClassificationSources editor={getSectionData()!.editor as ClassificationEditor}/>
        {:else}
          {#if typeof reviewSetting === "boolean"}
            <div class="review-setting" aria-busy={getHonestyReviewPending()}>
              <label>
                <input type="checkbox" role="switch" checked={reviewSetting}
                  aria-disabled={reviewUnavailable} onchange={changeHonestyReview} />
                Honesty review
              </label>
              {#if getHonestyReviewError()}<p role="alert">{getHonestyReviewError()}</p>{/if}
            </div>
          {/if}
          <SectionContent section={getActiveSection()} data={getSectionData()!} />
        {/if}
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

  .review-setting {
    margin-inline: var(--space-4);
    padding-block: var(--space-2);
    border-bottom: 1px solid var(--border);
  }

  .review-setting label {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-block-size: var(--control-height);
    font-size: var(--text-control);
  }

  .review-setting input {
    inline-size: var(--target-min);
    block-size: var(--target-min);
    accent-color: var(--accent);
  }

  .review-setting p {
    color: var(--status-red);
    font-size: var(--text-meta);
  }

  .loading {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 40px;
  }
</style>
