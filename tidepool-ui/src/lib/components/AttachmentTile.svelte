<script lang="ts">
  import type { ChatAttachmentPreview, ImageContentBlock } from "../../../../src/core/image/content.ts";
  import { documentThumbnail } from "../document_thumbnail.js";
  import { withThumbnail } from "../chat_attachments.js";
  import { getConnectionState, offTopic, onTopic, send } from "../stores/websocket.svelte.js";
  import Icon from "./Icon.svelte";

  let { attachment, chatId, onremove, onedit }: {
    attachment: ChatAttachmentPreview;
    chatId: string;
    onremove?: () => void;
    onedit?: (event: MouseEvent) => void;
  } = $props();
  let tile: HTMLSpanElement;
  let restored = $state<string>();
  const thumbnail = $derived(restored ?? attachment.thumbnail);

  // Old messages may have only a low-resolution preview, or none from a terminal.
  $effect(() => {
    const original = attachment.original;
    const id = chatId;
    if (!original || getConnectionState() !== "connected") return;
    const requestId = crypto.randomUUID();
    let active = true;
    async function receive(reply: Record<string, unknown>) {
      if (reply.requestId !== requestId || reply.type !== "attachment_preview") return;
      offTopic("chats", receive);
      const source = reply.source as ImageContentBlock["source"] | undefined;
      if (source?.type !== "base64") return;
      const preview = attachment.kind === "file"
        ? await documentThumbnail(source.data,attachment.name)
        : (await withThumbnail({ type: "image", source })).thumbnail;
      if (active) restored = preview;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      onTopic("chats", receive);
      send({ topic: "chats", action: "attachment_preview", chatId: id, requestId, ...original });
    });
    observer.observe(tile);
    return () => { active = false; observer.disconnect(); offTopic("chats", receive); };
  });
</script>

<span class="tile" bind:this={tile}>
  {#if thumbnail}
    <img class="attachment-thumbnail" src={"data:image/jpeg;base64," + thumbnail} alt={attachment.name} />
  {:else if onedit}
    <button type="button" class="file-chip" title={attachment.name}
      aria-label={"Edit " + attachment.name} onclick={onedit}>
      <Icon name={attachment.kind} size={16} /><span>{attachment.name}</span>
    </button>
  {:else}
    <span class="file-chip" title={attachment.name}>
      <Icon name={attachment.kind} size={16} /><span>{attachment.name}</span>
    </span>
  {/if}
  {#if onremove}
    <button type="button" class="remove" aria-label={"Remove " + attachment.name} onclick={onremove}>&times;</button>
  {/if}
</span>

<style>
  .tile { position: relative; display: inline-grid; width: var(--tile-size); max-width: 100%; flex: none; }
  .attachment-thumbnail {
    display: block;
    width: 100%;
    aspect-ratio: 1;
    object-fit: cover;
    border: 1px solid var(--attachment-border);
    border-radius: var(--radius);
  }
  .file-chip {
    display: flex; align-items: center; gap: var(--space-1); padding: var(--space-1) var(--space-2);
    color: var(--fg2); background: var(--bg3); border-radius: var(--radius); font-size: var(--text-meta);
  }
  button.file-chip { min-height: var(--target-min); text-align: start; }
  .file-chip span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .file-chip :global(svg) { flex: none; }
  .remove {
    position: absolute; top: 3px; right: 3px; width: 24px; height: 24px; border-radius: 50%;
    background: var(--bg2); color: var(--fg); line-height: 1; opacity: 0;
  }
  .tile:hover .remove, .remove:focus-visible { opacity: 1; }
  @media (hover: none) { .remove { opacity: 1; } }
</style>
