<script lang="ts">
  import type { HealthCard } from "../../lib/types.js";
  import StatusDot from "../../lib/components/StatusDot.svelte";

  interface Props {
    card: HealthCard;
  }

  const statusLabels = { green: "Healthy", yellow: "Warning", red: "Critical", gray: "Unknown" };
  let { card }: Props = $props();
  const status = $derived(Object.hasOwn(statusLabels, card.status) ? card.status : "gray");

</script>

<div class="metric-card surface-panel">
  <div class="card-header">
    <StatusDot color={status} size={10} />
    <span class="card-label">{card.label}</span>
    {#if String(card.value).toLowerCase() !== statusLabels[status].toLowerCase()}
      <span class="row-meta">{statusLabels[status]}</span>
    {/if}
  </div>
  <div class="card-value">
    {card.value}
  </div>
  {#if card.detail}
    <div class="card-detail">{card.detail}</div>
  {/if}
</div>

<style>
  .metric-card {
    padding: var(--space-4);
    border-radius: var(--radius-lg);
    font-variant-numeric: tabular-nums;
  }

  .card-header {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    margin-bottom: var(--space-3);
  }

  .card-label {
    font-size: var(--text-control);
    font-weight: 600;
    color: var(--fg2);
    text-transform: capitalize;
  }

  .card-value {
    font-size: var(--text-metric);
    font-weight: 700;
    margin-bottom: var(--space-1);
  }

  .card-detail {
    font-size: var(--text-meta);
    color: var(--fg2);
  }
</style>
