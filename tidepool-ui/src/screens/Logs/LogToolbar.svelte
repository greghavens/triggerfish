<script lang="ts">
  import Icon from "../../lib/components/Icon.svelte";
  import Badge from "../../lib/components/Badge.svelte";
  import {
    getActiveLevels,
    getKnownSources,
    getPaused,
    toggleLevel,
    togglePause,
    clearLogs,
    setSourceFilter,
    setSearchText,
  } from "../../lib/stores/logs.svelte.js";
  import type { LogLevel } from "../../lib/types.js";

  const LEVELS: LogLevel[] = ["DEBUG", "INFO", "WARN", "ERROR"];

  const levelColors: Record<LogLevel, string> = {
    DEBUG: "var(--fg2)",
    INFO: "var(--status-green)",
    WARN: "var(--status-yellow)",
    ERROR: "var(--status-red)",
  };

  let searchInput = $state("");
  let searchTimer: ReturnType<typeof setTimeout>;

  function handleSearchInput(): void {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => setSearchText(searchInput), 150);
  }
</script>

<div class="logs-toolbar">
  <div class="level-filters">
    {#each LEVELS as level}
      <button
        class="level-btn"
        aria-pressed={getActiveLevels()[level]}
        class:active={getActiveLevels()[level]}
        style:--level-color={levelColors[level]}
        onclick={() => toggleLevel(level)}
      >
        {level}
      </button>
    {/each}
  </div>

  <label class="labeled-field">Source
  <select class="source-filter" onchange={(e) => setSourceFilter((e.target as HTMLSelectElement).value)}>
    <option value="">All sources</option>
    {#each getKnownSources() as source}
      <option value={source}>{source}</option>
    {/each}
  </select></label>

  <label class="labeled-field log-search">Search logs
  <input
    type="text"
    class="search-input"
    bind:value={searchInput}
    oninput={handleSearchInput}
  /></label>

  <button class="toolbar-btn" onclick={togglePause} title={getPaused() ? "Resume" : "Pause"}>
    <Icon name={getPaused() ? "play" : "pause"} size={14} />
  </button>

  <button class="toolbar-btn" onclick={clearLogs} title="Clear">
    <Icon name="trash" size={14} />
  </button>
</div>

<style>
  .log-search { flex: 1; }
  .logs-toolbar {
    flex-wrap: wrap;
    display: flex;
    align-items: end;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }

  .level-filters {
    display: flex;
    gap: var(--space-1);
  }

  .level-btn {
    padding: 3px var(--space-2);
    border-radius: var(--radius);
    font-size: var(--text-control);
    font-weight: 600;
    letter-spacing: 0.5px;
    color: var(--fg2);
    background: var(--bg3);
    transition:
      color var(--transition-fast),
      background var(--transition-fast);
  }

  .level-btn.active {
    color: var(--bg);
    background: var(--level-color);
  }

  .source-filter {
    font-size: var(--text-body);
    min-width: 120px;
  }

  .search-input {
    flex: 1;
    min-width: 100px;
    font-size: var(--text-body);
  }

  .toolbar-btn {
    padding: var(--space-1);
    border-radius: var(--radius-sm);
    color: var(--fg2);
  }

  .toolbar-btn:hover {
    color: var(--fg);
    background: var(--bg3);
  }
</style>
