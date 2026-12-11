<script lang="ts">
  import { recordedFileChange, type ChatFileChange } from "../../../../src/core/conversation/file_change.ts";
  import { chatCanvas } from "../../lib/stores/canvas.svelte.js";
  import { getMessages, getSentinelMode, getToolCalls } from "../../lib/stores/chat.svelte.js";
  import { getThread, OWNER_CHAT, saveJailEntry } from "../../lib/stores/chats.svelte.js";
  import Icon from "../../lib/components/Icon.svelte";
  import ProjectPicker from "../../lib/components/ProjectPicker.svelte";
  import type { ChatMessage, ToolCall } from "../../lib/types.js";
  import type { ProjectReference } from "../../../../src/tools/tidepool/project_protocol.ts";

  let { chatId, cursor, messages: supplied, messageIds, activeTools }: {
    chatId: string; cursor?: string; messages?: readonly Omit<ChatMessage, "timestamp">[];
    messageIds?: readonly string[]; activeTools?: readonly ToolCall[];
  } = $props();
  let adding = $state<{ reference: ProjectReference; label: string }>();
  // Supplied rows belong to a scoped conversation (a repo session) whose id is not a Chat thread.
  const scoped = $derived(supplied !== undefined);
  const owner = $derived(!scoped && chatId === OWNER_CHAT);
  const thread = $derived(owner || scoped ? undefined : getThread(chatId));
  const sentinel = $derived(owner ? getSentinelMode() : thread?.sentinel);
  const canvas = $derived(scoped ? undefined : chatCanvas(chatId));
  const allMessages = $derived(supplied ?? (owner ? getMessages() : (sentinel ? thread?.sentinelMessages : thread?.messages) ?? []));
  // The cursor is one of the timeline ids, which a scoped conversation supplies alongside its rows.
  const timelineIds = $derived(messageIds ?? allMessages.map(row => row.id));
  const boundary = $derived(cursor ? timelineIds.indexOf(cursor) : -1);
  const historical = $derived(boundary >= 0 && boundary < timelineIds.length - 1);
  const outputs = $derived(sentinel || historical || !canvas ? [] : canvas.renders);
  const messages = $derived(historical ? allMessages.slice(0, boundary + 1) : allMessages);
  const images = $derived(messages.filter(message => message.generatedImageId));
  const triggers = $derived(messages.filter(message => message.triggerSource));
  const tools = $derived(historical ? [] : activeTools ?? (owner ? getToolCalls() : thread?.tools ?? []));
  const jailEntries = $derived((!historical && thread?.jailed) ? thread.jailEntries : []);
  const files = $derived.by(() => {
    const latest = new Map<string, ChatFileChange & { anchor: string }>();
    function add(change: ChatFileChange, anchor: string) {
      latest.set(change.path, { ...change, anchor });
    }
    function addTools(calls: readonly ToolCall[], anchor: string) {
      for (const tool of calls) {
        if (tool.state !== "done") continue;
        const change = recordedFileChange(tool.name, tool.result);
        if (change) add(change, anchor);
      }
    }
    for (const message of messages) {
      const anchor = "message-" + message.id;
      for (const change of message.fileChanges ?? []) add(change, anchor);
      addTools(message.toolCalls ?? [], anchor);
    }
    addTools(tools, "active-chat-tools");
    return Array.from(latest.values());
  });

  const empty = $derived(!outputs.length && !images.length && !files.length && !triggers.length && !(!historical && thread?.jailed));

  function formatBytes(bytes: number) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  }

  function showGeneratedImage(id: string, messageId: string) {
    const image = document.getElementById("generated-image-" + id);
    if (!image) return jumpToTurn("message-" + messageId);
    image.focus({ preventScroll: true });
    image.scrollIntoView({ block: "center" });
  }

  function jumpToTurn(anchor: string) {
    const target = document.getElementById(anchor);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "center" });
  }
</script>

{#snippet items()}
  {#if empty}
    <p class="empty">No outputs or code changes yet.</p>
  {/if}
  {#if outputs.length && canvas}
    <section>
      <h2>Canvas outputs</h2>
      {#each outputs as output (output.id)}
        <div class="output-row">
          <button title={output.label} aria-pressed={canvas.visible && canvas.activeId === output.id} onclick={() => canvas.show(output.id)}>{output.label}</button>
          <button class="remove" aria-label={`Add ${output.label} to project`} title="Add to project" onclick={() => adding = {
            reference: { kind: "canvas", chatId, outputId: output.id }, label: output.label
          }}><Icon name="folder" size={13} /></button>
          <button class="remove" aria-label={`Delete ${output.label}`} onclick={() => canvas.remove(chatId, output.id)}><Icon name="close" size={13} /></button>
        </div>
      {/each}
    </section>
  {/if}
  {#if images.length}
    <section>
      <h2>Generated images</h2>
      {#each images as message, index (message.generatedImageId)}
        <div class="output-row">
          <button onclick={() => showGeneratedImage(message.generatedImageId!, message.id)}>Image {index + 1}</button>
          {#if message.messageId && !scoped}
            <button class="remove" aria-label={`Add Image ${index + 1} to project`} title="Add to project" onclick={() => adding = {
              reference: { kind: "image", chatId, messageId: message.messageId! }, label: `Image ${index + 1}`
            }}><Icon name="folder" size={13} /></button>
          {/if}
        </div>
      {/each}
    </section>
  {/if}
  {#if (!historical && thread?.jailed)}
    <section>
      <h2>Memory jail</h2>
      <p class="jail-note">This chat writes to memory only. Save As is the only route to disk.</p>
      {#if jailEntries.length}
        {#each jailEntries as entry (entry.path)}
          <button title={`Save ${entry.path} to disk`} onclick={() => saveJailEntry(chatId, entry.path)}>
            <span>{entry.path}</span>
            <small>Save As · {formatBytes(entry.bytes)}</small>
          </button>
        {/each}
      {:else}
        <p class="jail-note">Nothing held in the jail yet.</p>
      {/if}
    </section>
  {/if}
  {#if triggers.length}
    <section>
      <h2>Trigger results</h2>
      {#each triggers as message (message.id)}
        <button onclick={() => jumpToTurn("message-" + message.id)}>{message.triggerSource}</button>
      {/each}
    </section>
  {/if}
  {#if files.length}
    <section>
      <h2>Code changes</h2>
      {#each files as file (file.path)}
        <button title={file.path} onclick={() => jumpToTurn(file.anchor)}>
          <span>{file.path}</span>
          <small>{file.operation === "Wrote" ? "Written" : file.operation}</small>
        </button>
      {/each}
    </section>
  {/if}
{/snippet}

<aside class="session-panel" aria-label="Session results">
  <div class="wide">
    {#if empty}<h2 class="panel-title">Session results</h2>{/if}
    {@render items()}
  </div>
  <details>
    <summary>Session results</summary>
    {@render items()}
  </details>
</aside>
{#if adding}
  <ProjectPicker reference={adding.reference} label={adding.label} onclose={() => adding = undefined} />
{/if}

<style>
  .session-panel {
    align-self: flex-start; flex: 0 0 var(--session-panel-width); min-width: 0;
    margin: var(--screen-inset) var(--screen-inset) 0 0;
    max-height: calc(100% - 2 * var(--screen-inset)); overflow: auto;
    border: 1px solid var(--border); border-radius: var(--radius); background: var(--bg2);
  }
  section { padding: var(--space-3); }
  section + section { border-top: 1px solid var(--border); }
  h2 { font-size: var(--text-control); margin: 0 0 var(--space-1); }
  .panel-title { padding: var(--space-3) var(--space-3) 0; margin: 0; }
  .empty { padding: var(--space-2) var(--space-3) var(--space-3); color: var(--fg2); font-size: var(--text-meta); }
  .jail-note { margin: 0 0 var(--space-1); color: var(--fg2); font-size: var(--text-meta); }
  button {
    display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2);
    width: 100%; min-height: var(--target-min); padding: var(--space-1) 0;
    font-size: var(--text-control); text-align: start; overflow-wrap: anywhere;
  }
  .output-row { display: flex; align-items: center; gap: var(--space-1); }
  .output-row button:first-child { flex: 1; min-width: 0; }
  .output-row button[aria-pressed="true"] { color: var(--accent); }
  .output-row .remove { flex: none; width: var(--target-min); align-items: center; justify-content: center; color: var(--fg2); }
  button:hover { color: var(--accent); }
  small {
    flex-shrink: 0;
    white-space: nowrap;
    color: var(--fg2);
    font-size: var(--text-meta);
  }
  details { display: none; }
  @container chat-region (max-width: 56rem) {
    .wide { display: none; }
    .session-panel {
      flex: none; align-self: stretch; margin: 0; border-width: 0 0 1px;
      border-radius: 0; max-height: 32%;
    }
    details { display: block; }
    summary { padding: var(--space-1) var(--screen-inset); font-size: var(--text-control); cursor: pointer; }
  }
</style>
