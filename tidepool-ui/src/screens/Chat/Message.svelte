<script lang="ts">
  import type { ChatMessage } from "../../lib/types.js";
  import { renderMarkdown } from "../../lib/utils/markdown.js";
  import { formatTimestamp } from "../../lib/utils/formatTime.js";
  import AttachmentRow from "../../lib/components/AttachmentRow.svelte";
  import ResponseFeedback from "./ResponseFeedback.svelte";
  import GeneratedImage from "./GeneratedImage.svelte";
  import ToolCall from "./ToolCall.svelte";
  import WebToolCall from "./WebToolCall.svelte";

  import ChatIconButton from "../../lib/components/ChatIconButton.svelte";
  import { copyResponse } from "../../lib/copy_response.js";
  import { branchChat, getCreatingChat } from "../../lib/stores/chats.svelte.js";
  import { isConnected } from "../../lib/stores/websocket.svelte.js";
  interface Props {
    rewind?: () => void;
    remove?: () => void;
    resume?: () => void;
    canBranch?: boolean;
    editDisabled?: boolean;
    message: ChatMessage;
    chatId?: string;
    streaming?: boolean;
  }

  let { message, chatId = "owner", streaming = false, rewind, remove, resume, canBranch = false, editDisabled = false }: Props = $props();

  let contentElement = $state<HTMLDivElement>();
  let copyStatus = $state("");
  let reset: ReturnType<typeof setTimeout>;
  $effect(() => () => clearTimeout(reset));
  async function copy() {
    clearTimeout(reset);
    try {
      const image = contentElement?.querySelector<HTMLImageElement>("img[id^='generated-image-']");
      if (message.generatedImageId && !image) throw Error("Image unavailable.");
      await copyResponse(message.text, image ?? undefined);
      copyStatus = "Copied";
    } catch {
      copyStatus = "Could not copy the response.";
    }
    reset = setTimeout(() => copyStatus = "", 2500);
  }
  const html = $derived(
    message.role === "user" || streaming ? "" : renderMarkdown(message.text),
  );

</script>

{#snippet footer()}
  <div class="message-footer">
    <div class="message-actions">
      {#if message.role === "assistant" && (message.text || message.generatedImageId)}
        <ChatIconButton icon={copyStatus === "Copied" ? "check" : "copy"} label="Copy response" onclick={copy} />
      {/if}
      {#if message.role === "assistant" && message.feedbackId && message.messageId}
        <ResponseFeedback {chatId} messageId={message.messageId} feedbackId={message.feedbackId} />
      {/if}
      {#if rewind}<ChatIconButton icon="rewind" label="Rewind to this message" onclick={rewind} />{/if}
      {#if resume}<ChatIconButton icon="play" label="Resume chat at this point" disabled={editDisabled} onclick={resume} />{/if}
      {#if canBranch && message.messageId}
        <ChatIconButton icon="branch" label="Branch chat from this message" disabled={!isConnected() || getCreatingChat()} onclick={() => branchChat(chatId, message.messageId!)} />
      {/if}
      {#if remove}<ChatIconButton icon="trash" label="Delete last response" disabled={editDisabled} onclick={remove} />{/if}
      <span role="status" class:sr-only={copyStatus === "Copied"}>{copyStatus}</span>
    </div>
    <span class="message-time">{formatTimestamp(message.timestamp)}</span>
  </div>
{/snippet}

<div id={"message-" + message.id} class="message-wrap" class:user-wrap={message.role === "user"} class:with-attachments={!!message.attachments?.length}>
  {#if message.toolCalls && message.toolCalls.length > 0}
    <div class="tool-section">
      {#each message.toolCalls as tool (tool.id)}
        {#if tool.isWeb}
          <WebToolCall {tool} />
        {:else}
          <ToolCall {tool} />
        {/if}
      {/each}
    </div>
  {/if}
  {#if message.attachments?.length}
    <AttachmentRow attachments={message.attachments} {chatId} />
  {/if}
  {#if message.role !== "user" || message.text || !message.attachments?.length}
    <div
      class="message"
      class:user={message.role === "user"}
      class:assistant={message.role === "assistant"}
      class:error={message.role === "error"}
      class:streaming
    >
      {#if message.role === "user" || streaming}
        {#if message.text}<div class="message-content plain-text">{message.text}</div>{/if}
      {:else}
        <div class="message-content" bind:this={contentElement}>
          {#if message.generatedImageId}<GeneratedImage {chatId} messageId={message.generatedImageId} />{/if}
          {@html html}
        </div>
      {/if}
      {#if !streaming}{@render footer()}{/if}
    </div>
  {:else if !streaming}
    {@render footer()}
  {/if}
</div>

<style>
  .message-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); color: var(--fg2); font-size: var(--text-meta); }
  .message-footer { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-top: var(--space-1); }
  .message-time { white-space: nowrap; }
  .message-wrap {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    max-width: 100%;
    align-self: flex-start;
  }

  .user-wrap {
    align-self: flex-end;
    max-width: 85%;
  }

  .tool-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .message {
    padding: var(--space-3) var(--space-4);
    border-radius: var(--radius-lg);
    position: relative;
  }

  .user {
    background: var(--bg3);
  }

  .assistant {
    padding-inline: 0;
  }

  .error {
    background: var(--surface-danger);
    border: 1px solid var(--status-red);
    color: var(--status-red);
  }

  .message-content {
    line-height: var(--leading-body);
    overflow-wrap: anywhere;
  }

  .message-content :global(p) {
    margin-bottom: var(--space-2);
  }

  .message-content :global(p:last-child) {
    margin-bottom: 0;
  }

  .message-content :global(pre) {
    margin: 8px 0;
  }

  .message-content :global(.chat-math) {
    margin: 8px 0;
    overflow-x: auto;
    word-break: normal;
  }

  .message-content :global(ul),
  .message-content :global(ol) {
    margin: 4px 0;
    padding-left: var(--space-4);
  }

  .message-content :global(table) {
    border-collapse: collapse;
    display: block;
    overflow-x: auto;
    max-width: 100%;
    margin: 8px 0;
    font-size: var(--text-control);
  }

  .message-content :global(th),
  .message-content :global(td) {
    border: 1px solid var(--border);
    padding: var(--space-1) var(--space-2);
    text-align: left;
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .message-content :global(th) {
    background: var(--bg2);
    font-weight: 600;
  }

  .with-attachments {
    width: 100%;
    max-width: 100%;
    align-items: flex-end;
    gap: var(--attachment-gap);
  }

  .with-attachments .message { max-width: 85%; }

  .plain-text {
    white-space: pre-wrap;
  }

  .message-time {
    display: block;
    font-size: var(--text-meta);
    color: var(--fg2);
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
</style>
