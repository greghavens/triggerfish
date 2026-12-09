<script lang="ts">
  import SessionPanel from "./SessionPanel.svelte";
  import { OWNER_CHAT } from "../../lib/stores/chats.svelte.js";
  import StatusBar from "./StatusBar.svelte";
  import MessageList from "./MessageList.svelte";
  import ChatInput from "./ChatInput.svelte";
  import { closeSideQuestions, getSideQuestions, sendMessage } from "../../lib/stores/chat.svelte.js";

  let { chatId }: {chatId?: string} = $props();
  let cursor = $state<string>();
  let question = $state("");
  const side = $derived(getSideQuestions());
</script>

<div class="chat-screen" class:thread-panel={!!chatId}>
  <StatusBar {chatId} />
  <div class="chat-layout">
    <div class="chat-main">
      <MessageList {chatId} bind:cursor>
        {#snippet composer(reviewing: boolean)}
          {#if !chatId && side.visible}
            <section class="side-questions chat-column" aria-label="Side question history">
              <header>
                <strong>Side questions</strong>
                {#if side.running}
                  <button onclick={() => sendMessage("/btw cancel")}>Cancel question</button>
                {/if}
                <button onclick={closeSideQuestions}>Close history</button>
              </header>
              <form onsubmit={(event) => {
                event.preventDefault();
                if (!question.trim() || side.running) return;
                sendMessage("/btw " + question.trim());
                question = "";
              }}>
                <label>Side question <input bind:value={question} required /></label>
                <button type="submit" disabled={side.running || !question.trim()}>Ask</button>
              </form>
              {#if side.status}<p role="status">{side.status}</p>{/if}
              {#each side.entries as entry}
                <p><strong>{entry.question}</strong></p>
                <p>{entry.answer}</p>
              {/each}
            </section>
          {/if}
          <div class="composer-slot" hidden={reviewing}><ChatInput {chatId} /></div>
        {/snippet}
      </MessageList>
    </div>
    <SessionPanel {cursor} chatId={chatId ?? OWNER_CHAT} />
  </div>
</div>

<style>
  .composer-slot:not([hidden]) { display: contents; }
  .chat-screen {
    container: chat-region / inline-size;
    flex-direction: column;
    height: 100%;
    flex: 1;
    min-width: 0;
    display: flex;
  }

  .chat-layout {
    display: flex;
    flex: 1;
    min-height: 0;
    column-gap: var(--screen-inset);
    --session-rail: calc(var(--session-panel-width) + 2 * var(--screen-inset));
    --chat-end-gutter: var(--screen-inset);
  }

  @container chat-region (max-width: 56rem) {
    .chat-layout {
      flex-direction: column;
      --session-rail: 0px;
      --chat-end-gutter: initial;
    }
    .chat-layout > :global(.session-panel) { order: -1; }
  }

  .chat-main {
    min-height: 0;
    container-type: inline-size;
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .side-questions {
    border-top: 1px solid var(--bg3);
    max-height: 32vh;
    overflow: auto;
    padding-block: var(--space-2);
    white-space: pre-wrap;
  }

  .side-questions header {
    display: flex;
    gap: var(--space-2);
    align-items: baseline;
  }
</style>
