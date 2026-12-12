<script lang="ts">
  import Message from "./Message.svelte";
  import ToolCalls from "./ToolCalls.svelte";
  import TodoList from "./TodoList.svelte";
  import ThinkingIndicator from "./ThinkingIndicator.svelte";
  import { getOwnerQueueLength, getWaitingForModel, getMessages, getToolCalls, getThinking, getPartialText, getTodoItems } from "../../lib/stores/chat.svelte.js";
  import { getTaint } from "../../lib/stores/session.svelte.js";
  import { continueThreadMessage, editHistory, getThread, threadQueueLength, OWNER_CHAT } from "../../lib/stores/chats.svelte.js";
  import { autoScroll } from "../../lib/actions/autoScroll.js";

  import { getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import { tick, type ComponentProps, type Snippet } from "svelte";
  import ConversationTimeline from "../../lib/components/ConversationTimeline.svelte";
  import type { ChatProgress } from "../../lib/stores/chat_progress.js";
  import type { ChatMessage } from "../../lib/types.js";

  type ListMessage = Omit<ChatMessage, "timestamp"> & { timestamp?: number; compaction?: boolean };
  type ScopedConversation = {
    messages: readonly ListMessage[];
    messageIds: readonly string[];
    attachmentScope: string;
    navigationDisabled: boolean;
    fileRewind?: ComponentProps<typeof ConversationTimeline>["fileRewind"];
    timelineControls?: ComponentProps<typeof ConversationTimeline>["trailingControls"];
    editDisabled: boolean;
    thinking?: boolean;
    progress: ChatProgress;
    onscroll: () => void;
    onseek: () => void;
    resume: (message: ListMessage) => void;
    continueMessage?: (message: ListMessage) => void;
    continueDisabled?: boolean;
    actions: Snippet<[ListMessage]>;
  };

  let { chatId, cursor = $bindable(), viewport = $bindable(), compose, scoped, before, after }: {
    chatId?: string;
    cursor?: string;
    viewport?: HTMLDivElement;
    compose: Snippet<[boolean]>;
    scoped?: ScopedConversation;
    before?: Snippet;
    after?: Snippet<[boolean]>;
  } = $props();
  const thread = $derived(!scoped && chatId ? getThread(chatId) : undefined);
  const messages: readonly ListMessage[] = $derived(scoped?.messages ??
    (chatId ? (thread?.sentinel ? thread.sentinelMessages : thread?.messages ?? []) : getMessages()));
  const messageIds = $derived(scoped?.messageIds ?? messages.map(message => message.id));

  function scrollToBottom() {
    if (viewport) viewport.scrollTop = viewport.scrollHeight;
  }
  const tools = $derived(scoped ? scoped.progress.tools : chatId ? thread?.tools ?? [] : getToolCalls());
  const partialText = $derived(scoped ? scoped.progress.partial : chatId ? thread?.partial ?? "" : getPartialText());
  const thinking = $derived(scoped ? !!scoped.thinking : chatId ? !!(thread?.running || thread?.pending) : getThinking());
  const queued = $derived(scoped ? 0 : chatId ? threadQueueLength(chatId) : getOwnerQueueLength());
  let editing = $state(false);
  const editDisabled = $derived(scoped?.editDisabled ?? (editing || thinking || queued > 0 || getConnectionState() !== "connected"));
  const head = $derived(messages.findLast(message => message.messageId && !message.compaction));
  async function trim(action: "resume" | "delete_response", messageId?: string) {
    if (scoped || editDisabled || !messageId || !head?.messageId) return;
    editing = true;
    try {
      if (await editHistory(chatId ?? OWNER_CHAT, action, messageId, head.messageId)) {
        cursor = undefined;
        await tick();
        viewport?.closest(".chat-main")?.querySelector<HTMLTextAreaElement>(".input-bar textarea")?.focus();
      }
    } finally { editing = false; }
  }
  const waiting = $derived(scoped ? scoped.progress.waitingForModel : chatId ? thread?.waitingForModel : getWaitingForModel());
  const taint = $derived(scoped ? undefined : chatId ? thread?.taint : getTaint());

  function followContent(node: HTMLElement, enabled: boolean) {
    // Scoped history prepends and restores its own exact saved row anchor.
    if (enabled) return autoScroll(node);
  }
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

<ConversationTimeline {messageIds} bind:cursor disabled={scoped?.navigationDisabled} fileRewind={scoped?.fileRewind}
  trailingControls={scoped?.timelineControls}
  onseek={scoped?.onseek ?? scrollToBottom}>
  {#snippet children({ index, historical, visibleCount, seek })}
    <div class="transcript">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (A scoped transcript can be scrolled by keyboard.) -->
      <div class="message-list" bind:this={viewport} use:followContent={!scoped}
        role={scoped ? "region" : undefined} aria-label={scoped ? "Coding transcript" : undefined}
        tabindex={scoped ? 0 : undefined}
        onscroll={() => { updatePosition(); scoped?.onscroll(); }}>
        <div class="chat-column message-column" bind:this={column}>
          {@render before?.()}
          {#each messages.slice(0, visibleCount) as msg, i (msg.id)}
            {@const rewound = historical && i === index && !!msg.messageId && !msg.compaction && !msg.toolProgress && !msg.reviewRedirected}
            {@const unanswered = !historical && msg === head && msg.role === "user" && !thinking &&
              (scoped ? !!scoped.continueMessage : !!chatId && !thread?.sentinel)}
            {#snippet row()}
              <Message message={msg} chatId={scoped ? undefined : chatId}
                attachmentScope={scoped?.attachmentScope}
                editDisabled={unanswered && scoped ? scoped.continueDisabled : editDisabled} canBranch={!scoped && rewound}
                resume={scoped ? rewound ? () => scoped?.resume(msg)
                  : unanswered ? () => scoped?.continueMessage?.(msg) : undefined
                  : rewound ? () => trim("resume", msg.messageId)
                  : unanswered ? () => continueThreadMessage(chatId!, msg.messageId!) : undefined}
                resumeLabel={scoped && !unanswered ? "Revert" : undefined}
                remove={!scoped && !historical && msg === head && msg.role === "assistant" && !msg.toolProgress
                  ? () => trim("delete_response", msg.messageId) : undefined}
                rewind={!msg.compaction && !scoped?.navigationDisabled && i < visibleCount - 1 ? () => seek(i, true) : undefined}>
                {#snippet actions()}{@render scoped?.actions(msg)}{/snippet}
              </Message>
            {/snippet}
            {#if scoped}
              <article data-code-message={msg.messageId} tabindex="-1">
                <span class="sr-only">{msg.compaction ? "Checkpoint" : msg.role === "user" ? "You" : "Assistant"}</span>
                {@render row()}
              </article>
            {:else}
              {@render row()}
            {/if}
          {/each}

          {@render after?.(historical)}
          {#if !historical}
          {#if tools.length > 0}
            <div class="tool-section" id="active-chat-tools" tabindex="-1">
              <ToolCalls {tools} />
            </div>
          {/if}

          {#if !scoped && !chatId && getTodoItems().length > 0}
            <TodoList items={getTodoItems()} />
          {/if}

          {#if partialText}
            <Message streaming message={{ id: "streaming", role: "assistant", text: partialText, taint, timestamp: Date.now() }} />
          {:else if thinking}
            <ThinkingIndicator {waiting} />
          {/if}
          {#if queued}<small role="status">{queued} {queued === 1 ? "message queued" : "messages queued"}</small>{/if}
          {/if}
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
    {@render compose(historical)}
  {/snippet}
</ConversationTimeline>

<style>
  .transcript { container-type: inline-size; position: relative; flex: 1; min-height: 0; margin-block-start: var(--screen-inset); }
  .message-list { height: 100%; overflow-y: auto; overflow-x: hidden; padding-block-end: var(--screen-inset); }
  .message-column { display: flex; flex-direction: column; gap: var(--space-2); }
  .message-column > article { display: flex; flex-direction: column; }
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
