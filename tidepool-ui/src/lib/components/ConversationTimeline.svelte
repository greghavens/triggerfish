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
    fileRewind,
    trailingControls,
    onseek,
    onfind,
    children,
  }: {
    messageIds: readonly string[];
    cursor?: string;
    disabled?: boolean;
    fileRewind?: { enabled: boolean; move: (id: string) => void; toggle: () => void };
    trailingControls?: Snippet<[boolean]>;
    onseek: () => void;
    onfind?: () => void;
    children: Snippet<[View]>;
  } = $props();

  const index = $derived(cursor ? messageIds.indexOf(cursor) : -1);
  const historical = $derived(index >= 0 && index < messageIds.length - 1 || !!cursor && index < 0 && !!fileRewind?.enabled);
  const position = $derived(historical ? index : messageIds.length - 1);
  const navigation = $derived(messageIds.length > 1 || !!onfind || !!fileRewind);
  let controls = $state<HTMLDivElement>();

  async function seek(target: number, moveFocus = false) {
    if (disabled || !messageIds[target]) return;
    if (fileRewind?.enabled) {
      fileRewind.move(messageIds[target]);
      return;
    }
    cursor = target >= messageIds.length - 1 ? undefined : messageIds[target];
    await tick();
    onseek();
    if (moveFocus) controls?.querySelector<HTMLButtonElement>("button:enabled")?.focus();
  }
</script>

{@render children({ index, historical, visibleCount: position + 1, seek })}

{#if navigation || trailingControls}
  <div class="chat-column timeline" bind:this={controls} role="group" aria-label="Chat history navigation">
    {#if navigation}
      <ChatIconButton icon="rewind" label="Rewind one message" disabled={disabled || position <= 0} onclick={() => seek(position - 1)} />
      <ChatIconButton icon="forward" label="Fast-forward one message" disabled={disabled || !historical} onclick={() => seek(position + 1)} />
      {#if fileRewind}
        <span class="setting-label">File Rewind:</span>
        <ChatIconButton label={`File Rewind: ${fileRewind.enabled ? "Enabled" : "Disabled"}`}
          text={fileRewind.enabled ? "Enabled" : "Disabled"} pressed={fileRewind.enabled} {disabled} onclick={fileRewind.toggle} />
      {/if}
      {#if onfind}<ChatIconButton icon="search" label="Find" disabled={disabled} onclick={onfind} />{/if}
    {/if}
    {@render trailingControls?.(historical)}
    <span role="status">{historical && index >= 0 ? `Message ${index + 1} of ${messageIds.length}` : ""}</span>
  </div>
{/if}

<style>
  .timeline { flex: none; display: flex; align-items: center; gap: var(--space-1); color: var(--fg2); font-size: var(--text-meta); }
  .setting-label { white-space: nowrap; }
</style>
