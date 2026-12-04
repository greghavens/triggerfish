<script lang="ts">
  import { onMount } from "svelte";
  import { clickOutside } from "../actions/clickOutside.js";

  interface MenuItem {
    label: string;
    action: () => void;
    danger?: boolean;
  }

  interface Props {
    items: MenuItem[];
    x: number;
    y: number;
    onclose: () => void;
  }

  let { items, x, y, onclose }: Props = $props();
  let menu: HTMLDivElement;
  onMount(() => {
    const previous = document.activeElement;
    menu.querySelector("button")?.focus();
    return () => { if (menu.contains(document.activeElement) && previous instanceof HTMLElement && previous.isConnected) previous.focus(); };
  });
</script>

<svelte:window onkeydown={(event) => { if (event.key === "Escape") onclose(); }} />

<div
  bind:this={menu}
  class="context-menu surface-panel"
  style:left="{x}px"
  style:top="{y}px"
  use:clickOutside={onclose}
>
  {#each items as item}
    <button
      class="context-item"
      class:danger={item.danger}
      onclick={() => { item.action(); onclose(); }}
    >
      {item.label}
    </button>
  {/each}
</div>

<style>
  .context-menu {
    position: fixed;
    z-index: 900;
    min-width: 160px;
    padding: var(--space-1);
    border-radius: var(--radius);
  }

  .context-item {
    display: block;
    width: 100%;
    padding: var(--space-2) var(--space-3);
    text-align: left;
    border-radius: var(--radius-sm);
    color: var(--fg);
    font-size: var(--text-control);
  }

  .context-item:hover {
    background: var(--accent-dim);
    color: var(--accent);
  }

  .danger:hover {
    background: var(--surface-danger);
    color: var(--status-red);
  }
</style>
