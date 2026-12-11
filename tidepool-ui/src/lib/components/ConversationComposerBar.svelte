<script lang="ts">
  import type { Snippet } from "svelte";
  import Icon from "./Icon.svelte";

  type Action = { run: () => void; disabled?: boolean; label?: string };
  let { children, attach, send, stop, class: className = "" }: {
    children: Snippet;
    attach?: Action;
    send?: Action;
    stop?: Action;
    class?: string;
  } = $props();
</script>

<div class={`input-bar ${className}`}>
  {#if attach}
    <button type="button" class="attach-btn" title="Attach files" aria-label="Attach files"
      onclick={attach.run} disabled={attach.disabled}>
      <Icon name="plus" size={20} />
    </button>
  {/if}
  {@render children()}
  {#if send}
    <button type="button" class="send-btn" onclick={send.run} disabled={send.disabled}
      aria-label={send.label ?? "Send"} title={send.label ?? "Send"}>
      <Icon name="send" size={18} />
    </button>
  {/if}
  {#if stop}
    <button type="button" class="send-btn stop" onclick={stop.run} disabled={stop.disabled}
      aria-label={stop.label ?? "Stop"} title={stop.label ?? "Stop"}>
      <Icon name="stop" size={18} />
    </button>
  {/if}
</div>

<style>
  .attach-btn {
    display: grid;
    place-items: center;
    width: var(--control-height);
    height: var(--control-height);
    flex-shrink: 0;
    border-radius: 50%;
    color: var(--fg2);
  }

  .attach-btn:hover {
    background: var(--border);
    color: var(--fg);
  }

  .input-bar {
    display: flex;
    align-items: flex-end;
    gap: var(--space-2);
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-2);
    transition: border-color var(--transition-normal);
  }

  .input-bar:has(:global(textarea:focus)) {
    border-color: var(--composer-focus-border);
  }

  @media (forced-colors: active) {
    .input-bar:has(:global(textarea:focus)) { border-color: Highlight; }
  }

  .input-bar :global(textarea) {
    --focus-ring: none; /* The composer border indicates text focus. */
    flex: 1;
    min-width: 0;
    border: none;
    background: none;
    resize: none;
    padding: var(--space-1) 0;
    font-size: var(--text-body);
    line-height: var(--leading-body);
    color: var(--fg);
    max-height: 120px;
  }

  .send-btn {
    width: var(--control-height);
    height: var(--control-height);
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    background: var(--accent);
    color: var(--bg);
    flex-shrink: 0;
    transition:
      background var(--transition-fast),
      transform var(--transition-fast);
  }

  .send-btn:hover {
    transform: scale(1.05);
  }

  .send-btn.stop {
    background: var(--status-red);
  }
</style>
