<script lang="ts">
  import { onMount, type Snippet } from "svelte";

  interface Props {
    title: string;
    onclose: () => void;
    children: Snippet;
  }

  let { title, onclose, children }: Props = $props();
  let dialog: HTMLDivElement;

  onMount(() => {
    const previous = document.activeElement;
    dialog.focus();
    return () => { if (previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  });

  function handleKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") onclose();
    if (e.key !== "Tab") return;
    const focusable = [...dialog.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href]")]
      .filter((node) => node.getClientRects().length);
    const first = focusable.at(0);
    const last = focusable.at(-1);
    const active = document.activeElement;
    if (!dialog.contains(active) || (e.shiftKey && (active === first || active === dialog)) || (!e.shiftKey && active === last)) {
      e.preventDefault();
      (e.shiftKey ? last : first)?.focus();
    }
  }
</script>

<svelte:window onkeydown={handleKeydown} />

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div class="modal-overlay" onclick={onclose}>
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="modal-content surface-panel" role="dialog" aria-modal="true" aria-label={title} tabindex="-1"
    bind:this={dialog} onclick={(e) => e.stopPropagation()}>
    <div class="modal-header">
      <h3>{title}</h3>
      <button class="modal-close" aria-label="Close" onclick={onclose}>&times;</button>
    </div>
    <div class="modal-body">
      {@render children()}
    </div>
  </div>
</div>

<style>
  .modal-overlay {
    position: fixed;
    inset: 0;
    background: var(--scrim);
    backdrop-filter: blur(4px);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 1000;
  }

  .modal-content {
    width: min(480px, calc(100vw - 2rem));
    max-height: calc(100vh - 2rem);
    padding: 0;
    border-radius: var(--radius-lg);
    overflow: auto;
  }

  .modal-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-4) var(--space-4);
    border-bottom: 1px solid var(--border);
  }

  .modal-header h3 {
    font-size: var(--text-section);
    font-weight: 600;
    color: var(--fg);
  }

  .modal-close {
    font-size: var(--text-metric);
    color: var(--fg2);
    padding: 0 var(--space-1);
    line-height: 1;
  }

  .modal-close:hover {
    color: var(--fg);
  }

  .modal-body {
    padding: var(--space-4);
  }
</style>
