<script lang="ts">
  import { tick, untrack, type ComponentProps, type Snippet } from "svelte";
  import { readCodeResultDiff, type CodeSessionIdentity } from "../../lib/stores/code_sessions.svelte.js";
  import CanvasPanel from "./Canvas/CanvasPanel.svelte";
  import UnifiedDiff from "../../lib/components/UnifiedDiff.svelte";
  import SessionPanel from "./SessionPanel.svelte";
  import { OWNER_CHAT } from "../../lib/stores/chats.svelte.js";
  import { getThread, threadQueueLength } from "../../lib/stores/chats.svelte.js";
  import StatusBar from "./StatusBar.svelte";
  import MessageList from "./MessageList.svelte";
  import ChatInput from "./ChatInput.svelte";
  import { closeSideQuestions, getSideQuestions, sendMessage } from "../../lib/stores/chat.svelte.js";

  let {
    chatId, active = true, status, scoped, resultScope, resultRevision, cursor = $bindable(), viewport = $bindable(),
    beforeTranscript, before, after, controls, input, draft = $bindable(""), inputElement = $bindable(),
    beforeInput, afterInput, replaceInput, hideInput = false,
  }: {
    chatId?: string;
    active?: boolean;
    status?: ComponentProps<typeof StatusBar>["code"];
    scoped?: ComponentProps<typeof MessageList>["scoped"];
    resultScope?: CodeSessionIdentity;
    resultRevision?: number;
    cursor?: string;
    viewport?: HTMLDivElement;
    beforeTranscript?: Snippet;
    before?: Snippet;
    after?: Snippet<[boolean]>;
    controls?: Snippet<[boolean]>;
    input?: ComponentProps<typeof ChatInput>["host"];
    draft?: string;
    inputElement?: HTMLTextAreaElement;
    beforeInput?: Snippet;
    afterInput?: Snippet;
    replaceInput?: Snippet;
    hideInput?: boolean;
  } = $props();
  const canvasId = $props.id();
  let selection = $state.raw<{ scope: CodeSessionIdentity; path: string }>();
  let canvasVisible = $state(false);
  let diffHeading = $state<HTMLHeadingElement>();
  const selectedPath = $derived(selection && selection.scope === resultScope ? selection.path : undefined);
  let diff = $state<string>();
  let diffProblem = $state("");
  $effect(() => {
    const path = selectedPath;
    resultRevision;
    scoped?.thinking;
    diff = undefined;
    diffProblem = "";
    if (!path || !resultScope || !canvasVisible) return;
    const controller = new AbortController();
    readCodeResultDiff(resultScope, path, controller.signal).then(patch => {
      if (!controller.signal.aborted) diff = patch;
    }, error => {
      if (!controller.signal.aborted) diffProblem = error instanceof Error ? error.message : String(error);
    });
    return () => controller.abort();
  });
  async function selectDiff(path?: string) {
    selection = path && resultScope ? { scope: resultScope, path } : undefined;
    canvasVisible = !!selection;
    if (canvasVisible) {
      await tick();
      diffHeading?.focus({ preventScroll: true });
    }
  }
  let statusBar = $state<StatusBar>();
  export function openModels() { statusBar?.openModels(); }
  let question = $state("");
  const side = $derived(getSideQuestions());
  // A new named Chat shows only the opening form until the loaded thread has any turn, queue or stream.
  const fresh = $derived(chatId && !scoped && !input ? getThread(chatId) : undefined);
  const intro = $derived(!!fresh?.loaded && !fresh.sentinel && !fresh.messages.length && !fresh.sentinelMessages.length &&
    !fresh.running && !fresh.pending && !fresh.stopping && !fresh.partial && !fresh.tools.length &&
    !fresh.activeInput && !threadQueueLength(chatId!));
  // The first send replaces the opening form with the composer; a focused prompt stays focused.
  let shownIntro = false;
  $effect.pre(() => {
    const now = intro;
    untrack(() => {
      if (shownIntro && !now && inputElement && document.activeElement === inputElement) {
        void tick().then(() => inputElement?.focus());
      }
    });
    shownIntro = now;
  });
</script>

{#snippet introModel()}
  <StatusBar bind:this={statusBar} pickerOnly {chatId} {active} />
{/snippet}

{#if intro}
  <!-- A blank named Chat opens with the same form as a new Code session, without its repository. -->
  <div class="chat-screen" class:thread-panel={!!chatId}>
    <ChatInput {chatId} {active} bind:value={draft} bind:element={inputElement} opening={introModel} />
  </div>
{:else}
<div class="chat-screen" class:thread-panel={!!chatId}>
  <StatusBar bind:this={statusBar} {chatId} {active} code={status} />
  <div class="chat-layout">
    <div class="chat-main">
      {@render beforeTranscript?.()}
      <MessageList {chatId} {scoped} {before} {after} bind:cursor bind:viewport>
        {#snippet compose(reviewing: boolean)}
          {#if !scoped && !chatId && side.visible}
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
          {@render controls?.(reviewing)}
          <div class="composer-slot" hidden={reviewing || hideInput}>
            {#if replaceInput}{@render replaceInput()}{:else}
              <ChatInput {chatId} {active} host={input} bind:value={draft} bind:element={inputElement}
                before={beforeInput} after={afterInput} />
            {/if}
          </div>
        {/snippet}
      </MessageList>
    </div>
    {#key resultScope}
      <SessionPanel {cursor} {selectedPath} {selectDiff} {resultScope} {resultRevision} codingTurn={scoped?.thinking} chatId={chatId ?? OWNER_CHAT}
        messages={scoped?.messages} messageIds={scoped?.messageIds} activeTools={scoped?.progress.tools} />
    {/key}
  </div>
</div>
{/if}

{#if selectedPath}
  <CanvasPanel id={canvasId} visible={canvasVisible} toggle={() => canvasVisible = !canvasVisible}>
    {#if canvasVisible}
      <section class="diff-document" aria-labelledby={canvasId + "-path"}>
        <h2 id={canvasId + "-path"} tabindex="-1" bind:this={diffHeading}>{selectedPath}</h2>
        {#if diffProblem}<p role="alert">{diffProblem}</p>
        {:else if diff === undefined}<p role="status">Loading…</p>
        {:else}<UnifiedDiff {diff} />{/if}
      </section>
    {/if}
  </CanvasPanel>
{/if}

<style>
  .diff-document { height: 100%; overflow: auto; padding: var(--screen-inset); }
  .diff-document h2 { margin: 0 0 var(--space-2); font-size: var(--text-section); overflow-wrap: anywhere; }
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
