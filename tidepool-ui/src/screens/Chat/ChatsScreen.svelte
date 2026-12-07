<script lang="ts">
  import CanvasPanel from "./Canvas/CanvasPanel.svelte";
  import { chatCanvas } from "../../lib/stores/canvas.svelte.js";
  import ChatScreen from "./ChatScreen.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import { getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import {
    chatName, closeChat, createChat, getChatProblem, getCreatingChat,
    getSelectedChat, getTabs, getThread, openChat, OWNER_CHAT,
  } from "../../lib/stores/chats.svelte.js";

  const selected = $derived(getSelectedChat());
  const tabs = $derived(getTabs());
  let strip: HTMLDivElement;

  function navigateTabs(event: KeyboardEvent, id: string) {
    const index = tabs.indexOf(id);
    const next = event.key === "Home" ? tabs.at(0)
      : event.key === "End" ? tabs.at(-1)
      : event.key === "ArrowLeft" ? tabs[(index + tabs.length - 1) % tabs.length]
      : event.key === "ArrowRight" ? tabs[(index + 1) % tabs.length]
      : undefined;
    if (!next) return;
    event.preventDefault();
    openChat(next);
    strip.querySelector<HTMLElement>(`[role="tab"][data-chat="${next}"]`)?.focus();
  }

  function closeTab(id: string) {
    const hadFocus = document.activeElement?.closest("[data-tab]" )?.getAttribute("data-tab") === id;
    closeChat(id);
    if (!hadFocus) return;
    const next = getSelectedChat();
    const target = next ? `[role="tab"][data-chat="${next}"]` : ".new-chat";
    strip.querySelector<HTMLElement>(target)?.focus();
  }
</script>

<div class="chat-workspace">
<div class="chats-screen">
  <h1 class="sr-only">{selected ? chatName(selected) : "Chats"}</h1>
  <div bind:this={strip} class="tabs-bar">
    <div class="tabs" role="tablist" aria-label="Open chats">
      {#each tabs as id (id)}
        <div class="chat-tab" class:active={id === selected} data-tab={id}>
          <button type="button" role="tab" id={`chat-tab-${id}`} data-chat={id}
            aria-controls="active-chat-panel" aria-selected={id === selected}
            tabindex={id === selected ? 0 : -1} onclick={() => openChat(id)}
            onkeydown={(event) => navigateTabs(event, id)}>
            {#if getThread(id)?.running}<span class="running" aria-label="Running"></span>{/if}
            <span class="tab-name" title={chatName(id)}>{chatName(id)}</span>
          </button>
          <button type="button" class="close-tab" aria-label={`Close ${chatName(id)}`} onclick={() => closeTab(id)}><Icon name="close" size={13} /></button>
        </div>
      {/each}
    </div>
    <button type="button" class="new-chat" disabled={getConnectionState() !== "connected" || getCreatingChat()} onclick={createChat}>New chat</button>
  </div>

  {#if getChatProblem()}<p class="chat-problem" role="alert">{getChatProblem()}</p>{/if}
  {#if selected}
    <div class="chat-panel" role="tabpanel" id="active-chat-panel" aria-labelledby={`chat-tab-${selected}`}>
      {#key selected}
        <ChatScreen chatId={selected === OWNER_CHAT ? undefined : selected} />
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
  .tabs-bar { min-height: 48px; display: flex; align-items: center; gap: var(--space-2); padding: var(--space-1) var(--space-3); background: var(--bg2); border-bottom: 1px solid var(--border); }
  .tabs { display: flex; gap: var(--space-1); min-width: 0; overflow-x: auto; padding-block: 2px; }
  .chat-tab { display: flex; flex: none; min-width: 0; align-items: center; border: 1px solid transparent; border-radius: var(--radius-sm); }
  .chat-tab.active { border-color: var(--border); background: var(--bg3); }
  .chat-tab [role="tab"] { display: flex; align-items: center; gap: var(--space-1); min-width: 0; padding: 5px var(--space-2); color: var(--fg2); }
  .chat-tab.active [role="tab"] { color: var(--fg); }
  .tab-name { max-width: min(14rem, 26vw); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .running { width: 6px; height: 6px; flex: none; background: var(--status-yellow); border-radius: 50%; }
  .close-tab { display: grid; place-items: center; margin-right: 4px; padding: var(--space-1); color: var(--fg2); border-radius: var(--radius-sm); }
  .close-tab:hover, .new-chat:hover { background: var(--bg3); color: var(--fg); }
  .new-chat { flex: none; padding: var(--space-1) var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--fg); font-size: var(--text-control); }
  .new-chat:disabled { opacity: .5; cursor: default; }
  .empty-action { color: var(--accent); text-decoration: underline; }
  .empty { margin: auto; padding: var(--space-4); color: var(--fg2); }
  .chat-problem { margin: 8px 12px; color: var(--status-red); }
</style>
