<script lang="ts">
  import CanvasPanel from "./Canvas/CanvasPanel.svelte";
  import { chatCanvas } from "../../lib/stores/canvas.svelte.js";
  import ChatScreen from "./ChatScreen.svelte";
  import RepositoryConversation from "./RepositoryConversation.svelte";
  import CloseableTabs from "../../lib/components/CloseableTabs.svelte";
  import { getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import {
    chatName, closeChat, createChat, getChatProblem, getCreatingChat,
    getSelectedChat, getTabs, getThread, openChat, OWNER_CHAT,
  } from "../../lib/stores/chats.svelte.js";

  let { kind = "chat", active = true }: { kind?: "chat" | "code"; active?: boolean } = $props();
  const selected = $derived(getSelectedChat());
  const tabs = $derived(getTabs());
  let newChatButton = $state<HTMLButtonElement>();
</script>

{#if kind === "code"}
  <RepositoryConversation {active} />
{:else}
<div class="chat-workspace">
<div class="chats-screen">
  <h1 class="sr-only">{selected ? chatName(selected) : "Chats"}</h1>
  <CloseableTabs ids={tabs} {selected} prefix="chat-tab-" panel="active-chat-panel" label="Open chats"
    name={chatName} running={(id) => getThread(id)?.running ?? false}
    select={openChat} close={closeChat} fallback={() => newChatButton?.focus()}>
    <button type="button" class="new-chat" bind:this={newChatButton} disabled={getConnectionState() !== "connected" || getCreatingChat()} onclick={createChat}>New chat</button>
  </CloseableTabs>

  {#if getChatProblem()}<p class="chat-problem" role="alert">{getChatProblem()}</p>{/if}
  {#if selected}
    <div class="chat-panel" role="tabpanel" id="active-chat-panel" aria-labelledby={`chat-tab-${selected}`}>
      {#key selected}
        <ChatScreen {active} chatId={selected === OWNER_CHAT ? undefined : selected} />
      {/key}
      {#each tabs as tab (tab)}
        {@const canvas = chatCanvas(tab)}
        {#if canvas.current}
          {#if selected === tab}
            <button type="button" class="canvas-handle" class:closed={!canvas.visible}
              aria-expanded={canvas.visible} aria-controls={`canvas-${tab}`}
              aria-label={canvas.visible ? "Collapse Canvas" : "Expand Canvas"}
              onclick={() => canvas.visible = !canvas.visible}><span aria-hidden="true"></span></button>
          {/if}
          <div class="canvas-slot" id={`canvas-${tab}`} style:--canvas-width={`${canvas.widthPercent}%`}
            hidden={selected !== tab || !canvas.visible}>
            <CanvasPanel chatId={tab} {canvas} visible={selected === tab && canvas.visible} />
          </div>
        {/if}
      {/each}
    </div>
  {:else}
    <p class="empty">Open a chat from history or <button class="empty-action" disabled={getConnectionState() !== "connected" || getCreatingChat()} onclick={createChat}>start a new chat</button>.</p>
  {/if}
</div>

</div>

{/if}

<style>
  .chat-workspace { height: 100%; display: flex; }
  .chats-screen { flex: 1; }
  .chats-screen { display: flex; flex-direction: column; height: 100%; min-width: 0; }
  .chat-panel { display: flex; flex: 1; min-height: 0; }
  .canvas-slot { flex: 0 0 min(var(--canvas-width), calc(100% - min(15rem, 40%))); min-width: 0; }
  .canvas-slot[hidden] { display: none; }
  .canvas-handle {
    flex: 0 0 16px; align-self: center; height: 48px; display: grid; place-items: center;
    border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--bg2); color: var(--fg2);
  }
  .canvas-handle:hover, .canvas-handle:focus-visible { color: var(--accent); border-color: currentColor; }
  .canvas-handle span { width: 0; height: 0; border-block: 5px solid transparent; border-left: 5px solid currentColor; }
  .canvas-handle.closed span { transform: rotate(180deg); }
  .new-chat:hover { background: var(--bg3); color: var(--fg); }
  .new-chat { flex: none; padding: var(--space-1) var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--fg); font-size: var(--text-control); }
  .new-chat:disabled { opacity: .5; cursor: default; }
  .empty-action { color: var(--accent); text-decoration: underline; }
  .empty { margin: auto; padding: var(--space-4); color: var(--fg2); }
  .chat-problem { margin: 8px 12px; color: var(--status-red); }
</style>
