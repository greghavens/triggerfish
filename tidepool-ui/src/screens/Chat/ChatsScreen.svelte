<script lang="ts">
  import CanvasPanel from "./Canvas/CanvasPanel.svelte";
  import { chatCanvas } from "../../lib/stores/canvas.svelte.js";
  import ChatScreen from "./ChatScreen.svelte";
  import ChatInput from "./ChatInput.svelte";
  import StatusBar from "./StatusBar.svelte";
  import { tick } from "svelte";
  import { getModel, getProvider, getTaint } from "../../lib/stores/session.svelte.js";
  import RepositoryConversation from "./RepositoryConversation.svelte";
  import CloseableTabs from "../../lib/components/CloseableTabs.svelte";
  import { getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import {
    CHAT_STARTER, chatName, closeChat, createChat, getChatProblem, getCreatingChat,
    getSelectedChat, getTabs, getThread, openChat, openStarterChat, OWNER_CHAT, selectThreadModel, showChatProblem,
  } from "../../lib/stores/chats.svelte.js";
  import {
    closeCodeTab, codeTabName, getCodeTabs, getCodeViews, getSelectedCodeTab, getShownCodeView, isCodeTabRunning,
    requestCodeSession, selectCodeTab,
  } from "../../lib/stores/code_sessions.svelte.js";

  let { kind = "chat", active = true }: { kind?: "chat" | "code"; active?: boolean } = $props();
  const selected = $derived(getSelectedChat());
  const tabs = $derived(getTabs());
  let newChatButton = $state<HTMLButtonElement>();
  let starterInput = $state<HTMLTextAreaElement>();
  const codeSelected = $derived(getSelectedCodeTab());
  const shownCodeView = $derived(getShownCodeView());
  const connected = $derived(getConnectionState() === "connected");

  // Chat and Code share one tab strip: the same open, select, close and focus
  // contract, with New beside the tabs only while a session is open.
  const strip = $derived(kind === "code"
    ? {
      ids: getCodeTabs(), selected: codeSelected, prefix: "code-tab-", panel: "active-code-panel",
      label: "Open code sessions", name: codeTabName, running: isCodeTabRunning,
      select: selectCodeTab, close: closeCodeTab, newName: "New code session",
      newDisabled: !connected, create: () => requestCodeSession(null),
    }
    : {
      ids: tabs, selected, prefix: "chat-tab-", panel: "active-chat-panel", label: "Open chats", name: chatName,
      running: (id: string) => getThread(id)?.running ?? false, select: openChat, close: closeChat,
      newName: "New chat", newDisabled: !connected || getCreatingChat(), create: createFocusedChat,
    });

  // As New code session focuses its prompt, New chat focuses the created chat's opening prompt.
  let focusAfter = $state<string | null>();
  function createFocusedChat() {
    focusAfter = selected ?? null;
    createChat();
  }
  $effect(() => {
    if (focusAfter === undefined) return;
    if (getChatProblem()) focusAfter = undefined;
    else if (selected && selected !== focusAfter && getThread(selected)?.loaded) {
      focusAfter = undefined;
      void tick().then(() => document.querySelector<HTMLTextAreaElement>("#active-chat-panel .session-opening textarea")?.focus());
    }
  });

  /** The starter has no chat yet: choosing a model creates it, as paste and file intake do, and selects the model there. */
  function selectStarterModel(reference: string) {
    openStarterChat().then((id) => selectThreadModel(id, reference),
      (error: unknown) => showChatProblem(error instanceof Error ? error.message : String(error)));
  }

  /** With the last tab closed, focus moves to the starter. */
  function focusStarter() {
    if (newChatButton) newChatButton.focus();
    else if (kind === "code") document.getElementById("code-start-prompt")?.focus();
    else starterInput?.focus();
  }
</script>

{#snippet starterModel()}
  <!-- The route a new chat starts on, as Code's opening form shows it. -->
  <StatusBar pickerOnly {active} code={{
    provider: getProvider(), model: getModel(), taint: getTaint(),
    onSelect: selectStarterModel, disabled: !connected || getCreatingChat(),
  }} />
{/snippet}

<div class="chat-workspace">
<div class="chats-screen">
  {#if kind === "chat"}<h1 class="sr-only">{selected ? chatName(selected) : "Chats"}</h1>{/if}
  {#if strip.ids.length}
    <CloseableTabs ids={strip.ids} selected={strip.selected} prefix={strip.prefix} panel={strip.panel}
      label={strip.label} name={strip.name} running={strip.running} select={strip.select} close={strip.close}
      fallback={focusStarter}>
      <button type="button" class="new-chat" bind:this={newChatButton} aria-label={strip.newName}
        disabled={strip.newDisabled} onclick={strip.create}>New chat</button>
    </CloseableTabs>
  {/if}

{#if kind === "code"}
  <div class="chat-panel code-panel" id="active-code-panel" role={codeSelected ? "tabpanel" : undefined}
    aria-labelledby={codeSelected ? `code-tab-${codeSelected}` : undefined}>
    <!-- Every open session keeps its own conversation, as each Chat keeps its thread. -->
    {#each getCodeViews() as view (view.id)}
      <div class="code-view-slot" hidden={view.id !== shownCodeView}>
        <RepositoryConversation active={active && view.id === shownCodeView} viewId={view.id} target={view.target} />
      </div>
    {/each}
  </div>
{:else}

  {#if getChatProblem()}<p class="chat-problem" role="alert">{getChatProblem()}</p>{/if}
  {#if selected}
    <div class="chat-panel" role="tabpanel" id="active-chat-panel" aria-labelledby={`chat-tab-${selected}`}>
      {#key selected}
        <ChatScreen {active} chatId={selected === OWNER_CHAT ? undefined : selected} />
      {/key}
      {#each tabs as tab (tab)}
        {@const canvas = chatCanvas(tab)}
        {#if canvas.current}
          <CanvasPanel chatId={tab} {canvas} id={`canvas-${tab}`} active={selected === tab}
            visible={canvas.visible} widthPercent={canvas.widthPercent} toggle={() => canvas.visible = !canvas.visible} />
        {/if}
      {/each}
    </div>
  {:else}
    <!-- With no chat open, a new chat's opening form; its first submission creates the chat. -->
    <div class="chat-panel">
      <ChatInput chatId={CHAT_STARTER} {active} bind:element={starterInput} opening={starterModel} />
    </div>
  {/if}
{/if}
</div>
</div>

<style>
  .chat-workspace { height: 100%; display: flex; }
  .chats-screen { flex: 1; }
  .chats-screen { display: flex; flex-direction: column; height: 100%; min-width: 0; }
  .chat-panel { display: flex; flex: 1; min-height: 0; }
  .code-view-slot { display: contents; }
  .code-view-slot[hidden] { display: none; }
  .code-view-slot > :global(.code-screen:not(.opened)) { flex: 1; min-width: 0; }
  .new-chat:hover { background: var(--bg3); color: var(--fg); }
  .new-chat { flex: none; padding: var(--space-1) var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); color: var(--fg); font-size: var(--text-control); }
  .new-chat:disabled { opacity: .5; cursor: default; }
  .chat-problem { margin: 8px 12px; color: var(--status-red); }
</style>
