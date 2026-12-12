<script lang="ts" generics="T">
  import type { ChatAttachmentPreview } from "../../../../src/core/image/content.ts";
  import Icon from "./Icon.svelte";
  import AttachmentRow from "./AttachmentRow.svelte";
  import { onDestroy, tick } from "svelte";
  import type { QueuedPrompt } from "../../../../src/core/conversation/prompt_queue.js";
  import type { PromptEdit } from "../stores/prompt_queue.svelte.js";

  let { items, text, attachments, checkoutAttachments, images, reviewComments, disabled, edit, sendNow, move, cancel, restore, restorable, steer, steerable, setEditing, focusComposer }: {
    items: readonly QueuedPrompt<T>[];
    text: (value: T) => string;
    attachments?: (value: T) => string[];
    checkoutAttachments?: (value: T) => string[];
    images?: (value: T) => readonly ChatAttachmentPreview[];
    reviewComments?: (value: T) => readonly { name: string; text: string }[];
    disabled: boolean;
    edit: (item: QueuedPrompt<T>, change: PromptEdit) => Promise<unknown>;
    sendNow?: (item: QueuedPrompt<T>) => Promise<unknown>;
    /** Move one entry next to its shown neighbour. */
    move?: (item: QueuedPrompt<T>, neighbour: QueuedPrompt<T>) => Promise<unknown>;
    cancel?: (item: QueuedPrompt<T>) => Promise<unknown>;
    restore?: (item: QueuedPrompt<T>) => Promise<void>;
    restorable?: (item: QueuedPrompt<T>) => boolean;
    /** Hand one entry to the running turn as guidance. */
    steer?: (item: QueuedPrompt<T>) => Promise<unknown>;
    steerable?: (item: QueuedPrompt<T>) => boolean;
    setEditing: (active: boolean) => void;
    focusComposer: () => void;
  } = $props();

  let selected = $state.raw<QueuedPrompt<T>>();
  let draft = $state("");
  let pasted = $state(false);
  let saving = $state(false);
  let removedCheckoutFiles = $state<number[]>([]);
  let removedImages = $state<number[]>([]);
  let removedReviewComments = $state<number[]>([]);
  let error = $state("");
  let input = $state<HTMLTextAreaElement>();
  const controls = new Map<string, HTMLButtonElement>();
  let release: (() => void) | undefined;

  function releaseEditor() {
    const done = release;
    release = undefined;
    done?.();
  }

  onDestroy(releaseEditor);

  async function begin(item: QueuedPrompt<T>) {
    if (selected) return;
    const notify = setEditing;
    notify(true);
    release = () => notify(false);
    selected = item;
    draft = text(item.value);
    pasted = false;
    removedCheckoutFiles = [];
    removedImages = [];
    removedReviewComments = [];
    error = "";
    await tick();
    input?.focus();
    input?.setSelectionRange(draft.length, draft.length);
  }

  async function close() {
    const id = selected?.id;
    selected = undefined;
    error = "";
    releaseEditor();
    await tick();
    const control = id ? controls.get(id) ?? controls.values().next().value : undefined;
    if (control && !control.disabled) control.focus();
    else focusComposer();
  }

  async function save() {
    const item = selected;
    if (!item || disabled || saving) return;
    saving = true;
    error = "";
    try {
      await edit(item, {
        text: draft,
        ...(pasted && { clipboard: true }),
        ...(removedCheckoutFiles.length && { removedCheckoutFiles: [...removedCheckoutFiles] }),
        ...(removedImages.length && { removedImages: [...removedImages] }),
        ...(removedReviewComments.length && { removedReviewComments: [...removedReviewComments] }),
      });
      if (release) await close();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : "The queued prompt could not be edited.";
    } finally {
      saving = false;
    }
  }

  function trackControl(control: HTMLButtonElement, id: string) {
    controls.set(id, control);
    return { destroy: () => { controls.delete(id); } };
  }

  let changing = $state(false);
  const rowControls = new Map<string, HTMLButtonElement>();

  function trackRowControl(control: HTMLButtonElement, key: string) {
    rowControls.set(key, control);
    return { destroy: () => { rowControls.delete(key); } };
  }

  async function restoreFocus(candidates: () => string[]) {
    await tick();
    const control = candidates().map((key) => key.includes(":") ? rowControls.get(key) : controls.get(key))
      .find((candidate) => candidate && !candidate.disabled);
    if (control) control.focus();
    else focusComposer();
  }

  async function reposition(item: QueuedPrompt<T>, step: -1 | 1) {
    const index = items.findIndex(({ id }) => id === item.id);
    const neighbour = items[index + step];
    if (!move || !neighbour || disabled || changing || selected) return;
    changing = true;
    error = "";
    try {
      await move(item, neighbour);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : "The queued prompt could not be moved.";
    } finally {
      changing = false;
    }
    const first = step < 0 ? "up" : "down";
    const other = step < 0 ? "down" : "up";
    await restoreFocus(() => [`${item.id}:${first}`, `${item.id}:${other}`, item.id, ...items.map(({ id }) => id)]);
  }

  async function withdraw(item: QueuedPrompt<T>) {
    if (!cancel || disabled || changing || selected) return;
    const index = items.findIndex(({ id }) => id === item.id);
    const after = items.slice(index + 1).concat(items.slice(0, index).reverse()).map(({ id }) => id);
    changing = true;
    error = "";
    try {
      await cancel(item);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : "The queued prompt could not be removed.";
    } finally {
      changing = false;
    }
    await restoreFocus(() => [`${item.id}:remove`, ...after]);
  }

  async function returnToDraft(item: QueuedPrompt<T>) {
    if (!restore || !restorable?.(item) || disabled || changing || selected) return;
    changing = true;
    error = "";
    try {
      await restore(item);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : "The queued prompt could not return to the draft.";
    } finally {
      changing = false;
    }
    if (error) await restoreFocus(() => [`${item.id}:draft`, item.id, ...items.map(({ id }) => id)]);
    else focusComposer();
  }

  async function sendQueued(item: QueuedPrompt<T>, kind: "send" | "steer") {
    const action = kind === "send" ? sendNow : steer;
    if (!action || disabled || changing || selected) return;
    changing = true;
    error = "";
    try {
      await action(item);
    } catch (reason) {
      error = reason instanceof Error ? reason.message : "The queued prompt could not be sent.";
    } finally {
      changing = false;
    }
    await restoreFocus(() => [`${item.id}:${kind}`, item.id, ...items.map(({ id }) => id)]);
  }
</script>

{#snippet editControl(item: QueuedPrompt<T>)}
  <button type="button" class="btn" use:trackControl={item.id}
    disabled={disabled || !!selected || changing} onclick={() => begin(item)}>Edit</button>
{/snippet}

{#if items.length || selected}
  <ul aria-label="Queued prompts">
    {#each items as item, index (item.id)}
      {@const names = [...(attachments?.(item.value) ?? []), ...(checkoutAttachments?.(item.value) ?? []), ...(images?.(item.value) ?? []).map(({ name }) => name), ...(reviewComments?.(item.value) ?? []).map(({ name }) => name)]}
      <li>
        <span class="summary" title={text(item.value)}>{text(item.value)}{text(item.value) && names.length ? " · " : ""}{names.join(", ")}</span>
        {#if sendNow || move || cancel}
          <span class="actions">
            {#if sendNow}
              <button type="button" class="btn" use:trackRowControl={`${item.id}:send`}
                aria-label="Send now" title="Send now" disabled={disabled || !!selected || changing}
                onclick={() => sendQueued(item, "send")}><Icon name="send" size={16} /></button>
            {/if}
            {@render editControl(item)}
            {#if steer && steerable?.(item)}
              <button type="button" class="btn" use:trackRowControl={`${item.id}:steer`}
                disabled={disabled || !!selected || changing} onclick={() => sendQueued(item, "steer")}>Steer</button>
            {/if}
            {#if move}
              <button type="button" class="btn" use:trackRowControl={`${item.id}:up`}
                disabled={disabled || !!selected || changing || index === 0} onclick={() => reposition(item, -1)}>Up</button>
              <button type="button" class="btn" use:trackRowControl={`${item.id}:down`}
                disabled={disabled || !!selected || changing || index === items.length - 1} onclick={() => reposition(item, 1)}>Down</button>
            {/if}
            {#if restore && restorable?.(item)}
              <button type="button" class="btn" use:trackRowControl={`${item.id}:draft`}
                disabled={disabled || !!selected || changing} onclick={() => returnToDraft(item)}>Draft</button>
            {/if}
            {#if cancel}
              <button type="button" class="btn" use:trackRowControl={`${item.id}:remove`}
                disabled={disabled || !!selected || changing} onclick={() => withdraw(item)}>Remove</button>
            {/if}
          </span>
        {:else}
          {@render editControl(item)}
        {/if}
      </li>
    {/each}
  </ul>
  {#if error && !selected}<p role="alert">{error}</p>{/if}
  {#if selected}
    {@const names = attachments?.(selected.value) ?? []}
    {@const checkout = (checkoutAttachments?.(selected.value) ?? []).map((name, index) => ({ name, index })).filter(({ index }) => !removedCheckoutFiles.includes(index))}
    {@const imageRows = (images?.(selected.value) ?? []).map((image, index) => ({ image, index })).filter(({ index }) => !removedImages.includes(index))}
    {@const comments = (reviewComments?.(selected.value) ?? []).map((comment, index) => ({ ...comment, index })).filter(({ index }) => !removedReviewComments.includes(index))}
    <div class="editor">
      <label>Prompt
        <textarea rows="2" bind:this={input} bind:value={draft} readonly={saving}
          onpaste={() => pasted = true}
          onkeydown={(event) => {
            if (event.isComposing) return;
            if (event.key === "Escape" && !saving) { event.preventDefault(); void close(); }
            if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void save(); }
          }}></textarea>
      </label>
      {#if names.length}<p>{names.join(", ")}</p>{/if}
      {#if checkout.length}
        <AttachmentRow chatId={selected.id} attachments={checkout.map(({ name }) => ({ kind: "file", name }))}
          onremove={(index) => { if (!saving) removedCheckoutFiles = [...removedCheckoutFiles, checkout[index].index]; }} />
      {/if}
      {#if imageRows.length}
        <AttachmentRow chatId={selected.id} attachments={imageRows.map(({ image }) => image)}
          onremove={(index) => { if (!saving) removedImages = [...removedImages, imageRows[index].index]; }} />
      {/if}
      {#each comments as comment (comment.index)}
        <details>
          <summary>{comment.name}</summary>
          <p>{comment.text}</p>
          <button type="button" class="btn" disabled={saving} onclick={() => { removedReviewComments = [...removedReviewComments, comment.index]; }}>Remove</button>
        </details>
      {/each}
      {#if error}<p role="alert">{error}</p>{/if}
      <div class="actions">
        <button type="button" class="btn btn-primary" disabled={disabled || saving || (!draft.trim() && !names.length && !imageRows.length && !comments.length)} onclick={save}>Save</button>
        <button type="button" class="btn" disabled={saving} onclick={close}>Cancel</button>
      </div>
    </div>
  {/if}
{/if}

<style>
  ul {
    padding: 0;
    margin: 0 0 var(--space-2);
    list-style: none;
  }
  li, .actions {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }
  li {
    justify-content: space-between;
    padding-block: var(--space-1);
    border-bottom: 1px solid var(--border);
  }
  .summary {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .editor {
    padding: var(--space-2);
    margin-block-end: var(--space-2);
    background: var(--bg3);
    border-radius: var(--radius);
    overflow-wrap: anywhere;
  }
  textarea {
    display: block;
    width: 100%;
    margin-block: var(--space-1) var(--space-2);
    font: inherit;
    color: inherit;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2);
  }
  .actions {
    flex-wrap: wrap;
  }
</style>
