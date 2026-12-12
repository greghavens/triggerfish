<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  let { ids, selected, prefix, panel, label, name, running, select, close, fallback, keyboardClose = false, children }: {
    ids: readonly string[];
    selected: string | undefined;
    prefix: string;
    panel: string;
    label: string;
    name: (id: string) => string;
    running?: (id: string) => boolean;
    select: (id: string) => void;
    close: (id: string) => void;
    fallback?: () => void;
    keyboardClose?: boolean;
    children?: Snippet;
  } = $props();

  let strip = $state<HTMLDivElement>();
  // With no selected tab (Code's intro), the first tab keeps the strip keyboard-reachable.
  const focusable = $derived(selected !== undefined && ids.includes(selected) ? selected : ids[0]);

  async function closeTab(id: string) {
    const focused = document.activeElement?.closest<HTMLElement>("[data-tab]")?.dataset.tab === id;
    close(id);
    if (!focused) return;
    await tick();
    const tab = strip?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
    if (tab) tab.focus();
    else fallback?.();
  }

  function navigate(event: KeyboardEvent, id: string) {
    if (keyboardClose && event.key === "Delete") {
      event.preventDefault();
      void closeTab(id);
      return;
    }
    const index = ids.indexOf(id);
    const previous = event.key === "ArrowLeft";
    const next = event.key === "Home" ? ids.at(0)
      : event.key === "End" ? ids.at(-1)
      : previous || event.key === "ArrowRight"
      ? ids[(index + (previous ? -1 : 1) + ids.length) % ids.length]
      : undefined;
    if (!next) return;
    event.preventDefault();
    select(next);
    strip?.querySelector<HTMLElement>(`[role="tab"][data-chat="${CSS.escape(next)}"]`)?.focus();
  }
</script>

<div class="tabs-bar" bind:this={strip}>
  <div class="tabs" role="tablist" aria-label={label}>
    {#each ids as id (id)}
      <div class="chat-tab" class:active={id === selected} data-tab={id}>
        <button type="button" role="tab" id={prefix + id} data-chat={id}
          aria-controls={panel} aria-selected={id === selected}
          tabindex={id === focusable ? 0 : -1} onclick={() => select(id)}
          onkeydown={(event) => navigate(event, id)}>
          {#if running?.(id)}<span class="running" aria-label="Running"></span>{/if}
          <span class="tab-name" title={name(id)}>{name(id)}</span>
        </button>
        <button type="button" class="close-tab" aria-label={`Close ${name(id)}`}
          onclick={() => void closeTab(id)}><Icon name="close" size={13} /></button>
      </div>
    {/each}
  </div>
  {@render children?.()}
</div>

<style>
  .tabs-bar { min-height: 48px; display: flex; align-items: center; gap: var(--space-2); padding: var(--space-1) var(--space-3); background: var(--bg2); border-bottom: 1px solid var(--border); min-width: 0; }
  .tabs { display: flex; gap: var(--space-1); min-width: 0; overflow-x: auto; padding-block: 2px; }
  .chat-tab { display: flex; flex: none; min-width: 0; align-items: center; border: 1px solid transparent; border-radius: var(--radius-sm); }
  .chat-tab.active { border-color: var(--border); background: var(--bg3); }
  .chat-tab [role="tab"] { display: flex; align-items: center; gap: var(--space-1); min-width: 0; padding: 5px var(--space-2); color: var(--fg2); }
  .chat-tab.active [role="tab"] { color: var(--fg); }
  .tab-name { max-width: min(14rem, 26vw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .running { width: 6px; height: 6px; flex: none; background: var(--status-yellow); border-radius: 50%; }
  .close-tab { display: grid; place-items: center; margin-right: 4px; padding: var(--space-1); color: var(--fg2); border-radius: var(--radius-sm); }
  .close-tab:hover { background: var(--bg3); color: var(--fg); }
</style>
