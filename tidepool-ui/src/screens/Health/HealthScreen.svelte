<script lang="ts">
  import { onMount, onDestroy } from "svelte";
  import MetricCard from "./MetricCard.svelte";
  import SparkChart from "./SparkChart.svelte";
  import TorControl from "./TorControl.svelte";
  import StatusDot from "../../lib/components/StatusDot.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import {
    getOverallStatus,
    getCards,
    hasHealthSnapshot,
    getTimeSeries,
    requestSnapshot,
    subscribeLive,
    unsubscribeLive,
  } from "../../lib/stores/health.svelte.js";
  import type {
    HealthCard,
    HealthStatus,
    StatusColor,
    TimeSeries,
  } from "../../lib/types.js";

  let overallStatus: HealthStatus = $state("HEALTHY");
  let cards: HealthCard[] = $state([]);
  let timeSeries: TimeSeries[] = $state([]);
  let spinning = $state(false);
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  $effect(() => {
    overallStatus = getOverallStatus();
  });

  $effect(() => {
    cards = getCards();
  });

  // The server still reports a read-only Tor card for health aggregation, but
  // the interactive control replaces it on screen to avoid a duplicate.
  const visibleCards = $derived(cards.filter((card) => card.cardId !== "tor"));

  $effect(() => {
    timeSeries = getTimeSeries();
  });

  const overallColor: StatusColor = $derived(
    overallStatus === "HEALTHY"
      ? "green"
      : overallStatus === "WARNING"
        ? "yellow"
        : "red",
  );

  const CHART_COLORS: Record<string, string> = {
    agents: "var(--accent)",
    cron_jobs: "var(--taint-internal)",
    heap_mb: "var(--taint-confidential)",
  };

  function handleRefresh(): void {
    spinning = true;
    requestSnapshot();
    setTimeout(() => (spinning = false), 600);
  }

  onMount(() => {
    requestSnapshot();
    subscribeLive();
    pollTimer = setInterval(() => requestSnapshot(), 60_000);
  });

  onDestroy(() => {
    unsubscribeLive();
    if (pollTimer) clearInterval(pollTimer);
  });
</script>

<div class="health-screen">
  <div class="health-status-bar">
    <div class="status-left">
      <h1>Health</h1>
      <StatusDot color={overallColor} size={12} />
      <span class="overall-label">{overallStatus}</span>
    </div>
    <button
      class="refresh-btn"
      class:spinning
      onclick={handleRefresh}
      title="Refresh"
    >
      <Icon name="refresh" size={16} />
    </button>
  </div>

  <div class="health-body">
    <TorControl />
    <div class="health-cards">
      {#each visibleCards as card (card.cardId)}
        <MetricCard {card} />
      {/each}
      {#if cards.length === 0}
        <div class="empty" role="status">{hasHealthSnapshot() ? "No health metrics available." : "Loading health data..."}</div>
      {/if}
    </div>

    {#if timeSeries.length > 0}
      <div class="charts-section">
        <h3 class="section-title">Activity</h3>
        <div class="charts-grid">
          {#each timeSeries as series (series.id)}
            <SparkChart
              label={series.label}
              points={series.points}
              color={CHART_COLORS[series.id] ?? "var(--accent)"}
            />
          {/each}
        </div>
      </div>
    {/if}
  </div>
</div>

<style>
  .health-screen {
    height: 100%;
    display: flex;
    flex-direction: column;
  }

  .health-status-bar {
    background: var(--bg2);
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--screen-inset);
    border-bottom: 1px solid var(--border);
    border-radius: 0;
    flex-shrink: 0;
  }

  .status-left {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .overall-label {
    font-weight: 600;
    font-size: var(--text-section);
  }

  .refresh-btn {
    color: var(--fg2);
    padding: var(--space-1);
    border-radius: var(--radius);
    transition: transform 0.6s ease;
  }

  .refresh-btn:hover {
    color: var(--accent);
    background: var(--accent-dim);
  }

  .spinning {
    transform: rotate(360deg);
  }

  .health-body {
    flex: 1;
    overflow-y: auto;
    padding: var(--screen-inset);
    display: flex;
    flex-direction: column;
    gap: var(--space-6);
  }

  .health-cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 12rem), 1fr));
    gap: var(--space-4);
    align-content: start;
  }

  .section-title {
    font-size: var(--text-section);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.8px;
    color: var(--fg2);
    margin-bottom: var(--space-3);
    padding-bottom: var(--space-2);
    border-bottom: 1px solid var(--border);
  }

  .charts-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr));
    max-width: calc(320px * 3 + 16px * 2 + 40px);
    gap: var(--space-4);
  }

  .empty {
    grid-column: 1 / -1;
    text-align: center;
    color: var(--fg2);
    padding: 32px;
  }
</style>
