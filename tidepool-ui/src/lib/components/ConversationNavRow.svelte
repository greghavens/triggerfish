<script lang="ts">
  import type { Snippet } from "svelte";

  let {
    title,
    selected = false,
    onopen,
    actions,
    chatId,
  }: {
    title: string;
    selected?: boolean;
    onopen?: () => void;
    actions?: Snippet;
    chatId?: string;
  } = $props();
</script>

<div class="chat-row" data-chat-id={chatId}>
  {#if onopen}
    <button class="destination" {title} aria-current={selected ? "page" : undefined} onclick={onopen}>{title}</button>
  {:else}
    <span class="destination" {title}>{title}</span>
  {/if}
  {#if actions}
    <div class="row-actions">{@render actions()}</div>
  {/if}
</div>

<style>
  .chat-row { display: flex; align-items: center; min-width: 0; }
  .destination { flex: 1; min-width: 0; }
  .row-actions { display: flex; }
  .row-actions :global(button) { display: grid; place-items: center; width: var(--space-6); height: var(--nav-row-action-height); color: var(--fg2); border-radius: var(--radius-sm); }
  .row-actions :global(button:hover) { background: var(--bg4); color: var(--fg); }
  @media (hover:hover) {
    .chat-row:not(:hover):not(:focus-within) .row-actions { width: 0; overflow: hidden; }
  }
</style>
