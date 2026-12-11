<script lang="ts">
  import type { ChatAttachmentPreview } from "../../../../src/core/image/content.ts";
  import AttachmentTile from "./AttachmentTile.svelte";

  let { attachments, chatId, onremove, edit }: {
    attachments: readonly ChatAttachmentPreview[];
    chatId: string;
    onremove?: (index: number) => void;
    edit?: (index: number) => ((event: MouseEvent) => void) | undefined;
  } = $props();

  let row: HTMLDivElement;
  let width = $state(0);
  let visible = $derived.by(() => {
    if (!width || !row) return attachments.length;
    const style = getComputedStyle(row);
    const tile = parseFloat(style.getPropertyValue("--tile-size"));
    const gap = parseFloat(style.columnGap);
    if (attachments.length * (tile + gap) - gap <= width) return attachments.length;
    const countWidth = parseFloat(style.getPropertyValue("--count-width"));
    return Math.max(0, Math.floor((width - countWidth) / (tile + gap)));
  });
  const overflowId = $props.id();
</script>

<div class="attachment-row" class:draft={!!onremove} bind:this={row} bind:clientWidth={width}>
  {#each attachments.slice(0, visible) as attachment, i (attachment)}
    <AttachmentTile {attachment} {chatId} onremove={onremove && (() => onremove?.(i))} onedit={edit?.(i)} />
  {/each}
  {#if visible < attachments.length}
    <button type="button" class="remaining" popovertarget={overflowId}
      aria-label={`Show ${attachments.length - visible} more attachments`}>+{attachments.length - visible}</button>
    <div class="overflow" id={overflowId} popover="auto">
      {#each attachments.slice(visible) as attachment, i (attachment)}
        <AttachmentTile {attachment} {chatId} onremove={onremove && (() => onremove?.(visible + i))} onedit={edit?.(visible + i)} />
      {/each}
    </div>
  {/if}
</div>

<style>
  .attachment-row {
    --tile-size: var(--attachment-sent-size);
    --count-width: 32px;
    width: 100%; min-width: 0; display: flex; align-items: center;
    justify-content: flex-end; gap: var(--attachment-gap);
  }
  .draft { --tile-size: var(--attachment-draft-size); justify-content: flex-start; }
  .remaining { width: var(--count-width); max-width: 100%; flex: none; color: var(--fg2); font-variant-numeric: tabular-nums; }
  .overflow:popover-open {
    display: flex; align-items: center; flex-wrap: wrap; gap: var(--attachment-gap);
    margin: auto; padding: var(--space-3); max-width: min(90vw, 32rem); max-height: 70vh; overflow-y: auto;
    color: var(--fg); background: var(--bg2); border: 1px solid var(--border); border-radius: var(--radius);
  }
</style>
