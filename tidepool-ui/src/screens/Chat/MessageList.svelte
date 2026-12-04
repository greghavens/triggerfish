<script lang="ts">
  import Message from "./Message.svelte";
  import ToolCall from "./ToolCall.svelte";
  import WebToolCall from "./WebToolCall.svelte";
  import TodoList from "./TodoList.svelte";
  import ThinkingIndicator from "./ThinkingIndicator.svelte";
  import { getOwnerQueueLength, getWaitingForModel, getMessages, getToolCalls, getThinking, getPartialText, getTodoItems } from "../../lib/stores/chat.svelte.js";
  import { getTaint } from "../../lib/stores/session.svelte.js";
  import { getThread } from "../../lib/stores/chats.svelte.js";
  import { autoScroll } from "../../lib/actions/autoScroll.js";

  let { chatId }: { chatId?: string } = $props();
  const thread = $derived(chatId ? getThread(chatId) : undefined);
  const messages = $derived(chatId ? (thread?.sentinel ? thread.sentinelMessages : thread?.messages ?? []) : getMessages());
  const tools = $derived(chatId ? thread?.tools ?? [] : getToolCalls());
  const partialText = $derived(chatId ? thread?.partial ?? "" : getPartialText());
  const thinking = $derived(chatId ? !!(thread?.running || thread?.pending) : getThinking());
  const queued = $derived(chatId ? thread?.queue.length ?? 0 : getOwnerQueueLength());
  const waiting = $derived(chatId ? thread?.waitingForModel : getWaitingForModel());
  const taint = $derived(chatId ? thread?.taint : getTaint());
  let viewport = $state<HTMLDivElement>();
  let column = $state<HTMLDivElement>();
  let visibleStart = $state(0);
  let visibleEnd = $state(1);
  let marks = $state(0);

  function updatePosition() {
    if (!viewport?.clientHeight) return;
    const { scrollTop, clientHeight, scrollHeight } = viewport;
    visibleStart = Math.max(0, scrollTop / scrollHeight);
    visibleEnd = (scrollTop + clientHeight) / scrollHeight;
    marks = scrollHeight - clientHeight - scrollTop > 2
      ? Math.min(24, Math.max(4, Math.ceil(4 * scrollHeight / clientHeight))) : 0;
  }

  $effect(() => {
    if (!viewport || !column) return;
    const observer = new ResizeObserver(updatePosition);
    observer.observe(viewport);
    observer.observe(column);
    return () => observer.disconnect();
  });
</script>

<div class="transcript">
  <div class="message-list" bind:this={viewport} use:autoScroll onscroll={updatePosition}>
    <div class="chat-column message-column" bind:this={column}>
      {#each messages as msg (msg.id)}
        <Message message={msg} {chatId} />
      {/each}

      {#if tools.length > 0}
        <div class="tool-section" id="active-chat-tools">
          {#each tools as tool (tool.id)}
            {#if tool.isWeb}
              <WebToolCall {tool} />
            {:else}
              <ToolCall {tool} />
            {/if}
          {/each}
        </div>
      {/if}

      {#if !chatId && getTodoItems().length > 0}
        <TodoList items={getTodoItems()} />
      {/if}

      {#if partialText}
        <Message streaming message={{ id: "streaming", role: "assistant", text: partialText, taint, timestamp: Date.now() }} />
      {:else if thinking}
        <ThinkingIndicator {waiting} />
      {/if}
      {#if queued}<small role="status">{queued} {queued === 1 ? "message queued" : "messages queued"}</small>{/if}
    </div>
  </div>
  {#if marks}
    <div class="scroll-position" role="meter" aria-label="Conversation scroll position"
      aria-valuemin="0" aria-valuemax="100" aria-valuenow={Math.round(100 * visibleStart / (1 - visibleEnd + visibleStart))}>
      {#each Array(marks) as _, index}
        <span class:in-view={index / marks < visibleEnd && (index + 1) / marks > visibleStart}></span>
      {/each}
    </div>
  {/if}
</div>

<style>
  .transcript { container-type: inline-size; position: relative; flex: 1; min-height: 0; margin-block-start: var(--screen-inset); }
  .message-list { height: 100%; overflow-y: auto; overflow-x: hidden; padding-block-end: var(--screen-inset); }
  .message-column { display: flex; flex-direction: column; gap: var(--space-2); }
  .message-column :global(pre) { white-space: pre-wrap; overflow-wrap: anywhere; }
  .scroll-position {
    position: absolute; inset-inline-start: 3px; top: 50%; transform: translateY(-50%);
    display: grid; gap: var(--space-1); max-height: 80%; pointer-events: none;
  }
  .scroll-position span { width: 5px; height: 2px; background: var(--fg3); }
  .scroll-position .in-view { width: 8px; background: var(--fg); }
  @container (min-width: 54rem) {
    .scroll-position { inset-inline-start: var(--space-4); }
  }

  .tool-section {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
    max-width: 85%;
    align-self: flex-start;
  }
</style>
