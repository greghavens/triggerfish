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
</script>

<div class="message-list" use:autoScroll>
  {#each messages as msg (msg.id)}
    <Message message={msg} {chatId} />
  {/each}

  {#if tools.length > 0}
    <div class="tool-section">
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

<style>
  .message-list {
    flex: 1;
    overflow-y: auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .tool-section {
    display: flex;
    flex-direction: column;
    gap: 4px;
    max-width: 85%;
    align-self: flex-start;
  }
</style>
