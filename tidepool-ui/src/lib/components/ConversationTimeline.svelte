<script lang="ts">
  import { tick, type Snippet } from "svelte";
  import ChatIconButton from "./ChatIconButton.svelte";

  type View = {
    index: number;
    historical: boolean;
    visibleCount: number;
    seek: (target: number, moveFocus?: boolean) => Promise<void>;
  };

  let {
    messageIds,
    cursor = $bindable(),
    disabled = false,
    onseek,
    onfind,
    children,
  }: {
    messageIds: readonly string[];
    cursor?: string;
    disabled?: boolean;
    onseek: () => void;
    onfind?: () => void;
    children: Snippet<[View]>;
  } = $props();

  const index = $derived(cursor ? messageIds.indexOf(cursor) : -1);
  const historical = $derived(index >= 0 && index < messageIds.length - 1);
  const position = $derived(historical ? index : messageIds.length - 1);
  let controls = $state<HTMLDivElement>();

  async function seek(target: number, moveFocus = false) {
    if (disabled) return;
    cursor = target >= messageIds.length - 1 ? undefined : messageIds[target];
    await tick();
    onseek();
    if (moveFocus) controls?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }
</script>

{@render children({ index, historical, visibleCount: position + 1, seek })}

{#if messageIds.length > 1 || onfind}
  <div class="chat-column timeline" bind:this={controls} role="group" aria-label="Chat history navigation">
    <ChatIconButton icon="rewind" label="Rewind one message" disabled={disabled || position <= 0} onclick={() => seek(position - 1)} />
    <ChatIconButton icon="forward" label="Fast-forward one message" disabled={disabled || !historical} onclick={() => seek(position + 1)} />
    {#if onfind}<ChatIconButton icon="search" label="Find" disabled={disabled} onclick={onfind} />{/if}
    <span role="status">{historical ? `Message ${index + 1} of ${messageIds.length}` : ""}</span>
  </div>
{/if}

<style>
  .timeline { flex: none; display: flex; align-items: center; gap: var(--space-1); color: var(--fg2); font-size: var(--text-meta); }
</style>
