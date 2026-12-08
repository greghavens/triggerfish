<script lang="ts">
  import { onMount } from "svelte";
  import StatusDot from "../../lib/components/StatusDot.svelte";
  import {
    getTorEnabled,
    getTorState,
    getTorFailClosed,
    getTorError,
    getTorIndicator,
    requestTorStatus,
    setTorMode,
    rotateTorCircuit,
  } from "../../lib/stores/tor.svelte.js";

  const enabled = $derived(getTorEnabled());
  const state = $derived(getTorState());
  const indicator = $derived(getTorIndicator());

  const detail = $derived.by(() => {
    if (!enabled) return "Outbound traffic goes direct";
    if ((state === "degraded" || state === "failed") && getTorError()) {
      return getTorError() as string;
    }
    return getTorFailClosed()
      ? "Fail-closed: outbound blocked until Tor recovers"
      : "Direct fallback while Tor recovers";
  });

  onMount(() => requestTorStatus());
</script>

<div class="tor-control surface-panel">
  <div class="tor-head">
    <StatusDot color={indicator?.color ?? "gray"} size={10} />
    <span class="tor-label" aria-live="polite">
      {indicator?.label ?? "Tor off"}
    </span>
    {#if indicator?.percent !== undefined}
      <span class="tor-percent">{indicator.percent}%</span>
    {/if}
  </div>
  <div class="tor-detail">{detail}</div>
  <div class="tor-actions">
    <button
      type="button"
      class="tor-btn"
      aria-pressed={enabled}
      title={enabled
        ? "Route egress direct and stop the managed Tor daemon"
        : "Start a managed Tor daemon and route egress through it"}
      onclick={() => setTorMode(!enabled)}
    >
      {enabled ? "Disable" : "Enable"}
    </button>
    <button
      type="button"
      class="tor-btn"
      disabled={state !== "connected"}
      title="Request a fresh Tor exit circuit"
      onclick={() => rotateTorCircuit()}
    >
      Rotate circuit
    </button>
  </div>
</div>

<style>
  .tor-control {
    padding: var(--space-4);
    border-radius: var(--radius-lg);
    font-variant-numeric: tabular-nums;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .tor-head {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .tor-label {
    font-weight: 600;
    font-size: var(--text-body);
  }

  .tor-percent {
    color: var(--fg2);
    font-size: var(--text-meta);
  }

  .tor-detail {
    color: var(--fg2);
    font-size: var(--text-meta);
  }

  .tor-actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
  }

  .tor-btn {
    color: var(--fg2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-1) var(--space-3);
    font-size: var(--text-control);
    background: transparent;
  }

  .tor-btn:hover:not(:disabled) {
    color: var(--accent);
    background: var(--accent-dim);
  }

  .tor-btn[aria-pressed="true"] {
    color: var(--accent);
    border-color: var(--accent);
  }

  .tor-btn:disabled {
    opacity: 0.5;
    cursor: default;
  }
</style>