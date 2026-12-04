<script lang="ts">
  import { onMount } from "svelte";
  import MemoryCard from "./MemoryCard.svelte";
  import MemoryDetail from "./MemoryDetail.svelte";
  import {
    getResults,
    getMemorySearchState,
    getAvailableTags,
    getHasRestricted,
    getSelectedEntry,
    getSearchQuery,
    getClassificationFilter,
    getTagFilter,
    searchMemories,
    requestTags,
    selectEntry,
    setSearchQuery,
    setClassificationFilter,
    setTagFilter,
  } from "../../lib/stores/memory.svelte.js";
  import type { ClassificationLevel } from "../../lib/types.js";

  let localQuery = $state(getSearchQuery());
  let localClassFilter = $state(getClassificationFilter() as string);
  let localTagFilter = $state(getTagFilter());

  function handleSearch(): void {
    setSearchQuery(localQuery);
    setClassificationFilter(localClassFilter as ClassificationLevel | "");
    setTagFilter(localTagFilter);
    searchMemories();
  }

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Enter") handleSearch();
  }

  onMount(() => {
    requestTags();
  });
</script>

<div class="memory-screen">
  <h1 class="screen-header">Memory</h1>
  {#if getSelectedEntry()}
    <MemoryDetail entry={getSelectedEntry()!} />
  {:else}
    <div class="memory-toolbar">
      <label class="labeled-field memory-search">Search memories
        <input type="search" bind:value={localQuery} onkeydown={handleKeydown} />
      </label>
      <label class="labeled-field">Classification
        <select bind:value={localClassFilter}>
          <option value="">All classifications</option>
          <option value="PUBLIC">PUBLIC</option>
          <option value="INTERNAL">INTERNAL</option>
          <option value="CONFIDENTIAL">CONFIDENTIAL</option>
          <option value="RESTRICTED">RESTRICTED</option>
        </select>
      </label>
      <label class="labeled-field">Tag
        <select bind:value={localTagFilter}>
          <option value="">All tags</option>
          {#each getAvailableTags() as tag}<option value={tag}>{tag}</option>{/each}
        </select>
      </label>
      <button class="search-btn" onclick={handleSearch}>Search</button>
    </div>

    {#if getHasRestricted()}
      <div class="visibility-note">
        Some memories are hidden due to classification restrictions.
      </div>
    {/if}

    <div class="memory-results">
      {#each getResults() as entry (entry.id)}
        <MemoryCard {entry} onclick={() => selectEntry(entry)} />
      {/each}
      {#if getMemorySearchState() === "error"}
        <p class="empty" role="alert">Memory search failed. Check the gateway connection and search again.</p>
      {:else if getResults().length === 0}
        <div class="empty" role="status">{getMemorySearchState() === "loading" ? "Searching memories…" : getMemorySearchState() === "ready" ? "No memories match this search." : "Search for memories above"}</div>
      {/if}
    </div>
  {/if}
</div>

<style>
  .memory-screen {
    height: 100%;
    display: flex;
    flex-direction: column;
  }

  .memory-toolbar {
    display: flex;
    align-items: end;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-4);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .memory-search { flex: 1 1 12rem; }

  select {
    min-width: 140px;
    font-size: var(--text-meta);
  }

  .search-btn {
    padding: var(--space-2) var(--space-4);
    border-radius: var(--radius);
    background: var(--accent);
    color: var(--bg);
    font-weight: 500;
    font-size: var(--text-control);
  }

  .search-btn:hover {
    opacity: 0.9;
  }

  .visibility-note {
    padding: var(--space-2) var(--space-4);
    background: var(--surface-warning);
    color: var(--taint-internal);
    font-size: var(--text-meta);
    border-bottom: 1px solid var(--border);
  }

  .memory-results {
    flex: 1;
    overflow-y: auto;
    padding: var(--space-4);
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .empty {
    padding: 32px;
    text-align: center;
    color: var(--fg2);
    font-size: var(--text-control);
  }
</style>
