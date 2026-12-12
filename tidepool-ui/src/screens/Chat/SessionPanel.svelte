<script lang="ts">
  import { recordedFileChange, type ChatFileChange } from "../../../../src/core/conversation/file_change.ts";
  import { chatCanvas } from "../../lib/stores/canvas.svelte.js";
  import { getMessages, getSentinelMode, getToolCalls } from "../../lib/stores/chat.svelte.js";
  import { getThread, OWNER_CHAT, saveJailEntry } from "../../lib/stores/chats.svelte.js";
  import Icon from "../../lib/components/Icon.svelte";
  import ProjectPicker from "../../lib/components/ProjectPicker.svelte";
  import {
    readCodeSessionResults, type CodeSessionIdentity, type CodeSessionResults,
  } from "../../lib/stores/code_sessions.svelte.js";
  import type { ChatMessage, ToolCall } from "../../lib/types.js";
  import type { ProjectReference } from "../../../../src/tools/tidepool/project_protocol.ts";

  let { chatId, cursor, messages: supplied, messageIds, activeTools, resultScope, resultRevision, codingTurn, selectedPath, selectDiff }: {
    chatId: string; cursor?: string; messages?: readonly Omit<ChatMessage, "timestamp">[];
    messageIds?: readonly string[]; activeTools?: readonly ToolCall[];
    resultScope?: CodeSessionIdentity; resultRevision?: number; codingTurn?: boolean; selectedPath?: string; selectDiff: (path?: string) => void;
  } = $props();
  let results = $state.raw<CodeSessionResults>();
  let resultsProblem = $state("");
  // The panel is keyed to the authorized workspace and session. The checkout can
  // also change outside a Code turn, for example when a terminal pushes a commit.
  function loadResults<T>(
    read: (signal: AbortSignal) => Promise<T>,
    update: (value: T) => void,
    failed: (message: string) => void,
    watch?: (value: T) => boolean,
  ) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    async function refresh() {
      clearTimeout(timer);
      if (loading || document.hidden || controller.signal.aborted) return;
      loading = true;
      try {
        const next = await read(controller.signal);
        if (!controller.signal.aborted) {
          update(next);
          if (watch?.(next)) timer = setTimeout(refresh, 15000);
        }
      } catch (error) {
        if (!controller.signal.aborted) failed(error instanceof Error ? error.message : String(error));
      } finally {
        loading = false;
      }
    }
    void refresh();
    if (watch) {
      window.addEventListener("focus", refresh);
      document.addEventListener("visibilitychange", refresh);
    }
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }

  $effect(() => {
    const scope = resultScope;
    if (!scope) return;
    codingTurn;
    resultRevision;
    return loadResults(signal => readCodeSessionResults(scope, signal), next => {
      results = next;
      resultsProblem = "";
      if (selectedPath && !next.files.some(file => file.path === selectedPath)) selectDiff();
    }, message => {
      results = undefined;
      selectDiff();
      resultsProblem = message;
    }, next => next.files.length > 0);
  });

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
    if (scoped) return [];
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

  const empty = $derived(!outputs.length && !images.length && !files.length && !triggers.length &&
    !results?.files.length && !results?.commits.length && !(!historical && thread?.jailed));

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

  function fileLocation(path: string) {
    const split = path.lastIndexOf("/") + 1;
    const directory = split ? Array.from("./" + path.slice(0, split)) : [];
    const middle = Math.ceil(directory.length * 2 / 3);
    return {
      start: directory.slice(0, middle).join(""),
      end: directory.slice(middle).join(""),
      name: path.slice(split),
    };
  }
</script>

{#snippet items()}
  {#if resultsProblem}
    <p class="empty" role="alert">{resultsProblem}</p>
  {:else if resultScope && !results}
    <p class="empty" role="status">Loading…</p>
  {:else if empty}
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
  {#if results?.files.length}
    <section>
      <h2>Code changes</h2>
      {#each results.files as file (file.path)}
        {@const location = fileLocation(file.path)}
        <button class="file-change" title={file.path} onclick={() => selectDiff(file.path)}>
          <span class="sr-only">{file.path}</span>
          {#if location.start}
            <span class="directory" aria-hidden="true">
              <span class="directory-start">{location.start}</span><span class="directory-end"><bdi>{location.end}</bdi></span>
            </span>
          {/if}
          <span class="filename" aria-hidden="true">{location.name}</span>
          <small>
            {#if file.change === "added"}<span class="added">Added</span>
            {:else if file.change === "deleted"}<span class="removed">Deleted</span>
            {:else if file.added === null}Binary
            {:else}<span class="added">+{file.added}</span> <span class="removed">-{file.removed}</span>{/if}
          </small>
        </button>
      {/each}
    </section>
  {:else if files.length}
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
  {#if results?.commits.length}
    <section>
      <h2>Pushed commits</h2>
      {#each results.commits as commit (commit.hash)}
        <div class="commit" title={commit.subject}>
          <code>{commit.hash.slice(0, 7)}</code>
          <span>{commit.subject}</span>
        </div>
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
  .commit {
    display: flex; align-items: baseline; gap: var(--space-2);
    min-height: var(--target-min); font-size: var(--text-control);
  }
  .commit code { color: var(--fg2); font-size: var(--text-meta); }
  .commit span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
  .added { color: var(--status-green); }
  .removed { color: var(--status-red); }
  .file-change {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    row-gap: 0;
  }
  .directory {
    display: flex;
    grid-column: 1 / -1;
    color: var(--fg2);
    font-size: var(--text-meta);
    white-space: nowrap;
  }
  .directory-start, .directory-end, .filename { overflow: hidden; white-space: nowrap; }
  .directory-start, .filename { text-overflow: ellipsis; }
  .directory-end { direction: rtl; }
  .directory-end bdi { display: inline-block; }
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
