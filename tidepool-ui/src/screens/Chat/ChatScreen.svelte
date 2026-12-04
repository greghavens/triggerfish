<script lang="ts">
  import StatusBar from "./StatusBar.svelte";
  import MessageList from "./MessageList.svelte";
  import ChatInput from "./ChatInput.svelte";
  import { closeSideQuestions, getSideQuestions, sendMessage } from "../../lib/stores/chat.svelte.js";

  let question = $state("");
  const side = $derived(getSideQuestions());
</script>

<div class="chat-screen">
  <div class="chat-main">
    <StatusBar />
    <MessageList />
    {#if side.visible}
      <section class="side-questions" aria-label="Side question history">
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
    <ChatInput />
  </div>
</div>

<style>
  .chat-screen {
    height: 100%;
    flex: 1;
    min-width: 0;
    display: flex;
  }

  .chat-main {
    flex: 1;
    display: flex;
    flex-direction: column;
    min-width: 0;
  }

  .side-questions {
    border-top: 1px solid var(--bg3);
    max-height: 32vh;
    overflow: auto;
    padding: 8px 16px;
    white-space: pre-wrap;
  }

  .side-questions header {
    display: flex;
    gap: 8px;
    align-items: baseline;
  }
</style>
