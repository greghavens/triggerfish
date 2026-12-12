<script lang="ts">
  import type { Snippet } from "svelte";
  import type { HTMLTextareaAttributes } from "svelte/elements";

  /**
   * The opening form for a blank Code or Chat session: a centered, compact multiline
   * prompt with the model picker beneath it. Enter submits; Shift+Enter adds a line.
   * Callers own what a submission does and any controls above the prompt (Code's repository).
   */
  let {
    value = $bindable(""),
    element = $bindable(),
    form,
    submit,
    header,
    inset,
    model,
    footer,
    class: className = "",
    onkeydown: fieldKeydown,
    ...field
  }: Omit<HTMLTextareaAttributes, "value" | "class" | "rows" | "form"> & {
    value?: string;
    element?: HTMLTextAreaElement;
    /** Id of the opening form, for controls outside it that submit with the prompt. */
    form?: string | null;
    /** Runs on Enter once the opening form is valid. */
    submit: () => void;
    /** Controls above the prompt. */
    header?: Snippet;
    /** Rows inside the prompt box above the field (draft attachments). */
    inset?: Snippet;
    /** The model picker shown beneath the prompt. */
    model?: Snippet;
    /** Status and alerts below the opening form. */
    footer?: Snippet;
    class?: string;
  } = $props();
</script>

<div class="session-opening {className}">
  <div class="launch-block">
    {#if header}<div class="launch-repository">{@render header()}</div>{/if}
    <div class="composer launch-composer">
      {@render inset?.()}
      <form id={form ?? undefined} class="opening-form" onsubmit={(event) => event.preventDefault()}>
        <textarea {...field} rows="3" bind:this={element} bind:value
          onkeydown={(event) => {
            fieldKeydown?.(event);
            if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey || event.isComposing) return;
            event.preventDefault();
            if (event.currentTarget.form?.reportValidity()) submit();
          }}></textarea>
      </form>
      {#if model}<div class="launch-model">{@render model()}</div>{/if}
    </div>
    {@render footer?.()}
  </div>
</div>

<style>
  .session-opening { flex: 1; display: grid; place-items: center; min-width: 0; min-height: 0; padding: var(--screen-inset); overflow: auto; }
  .launch-block { position: relative; width: min(100%, var(--code-launch-width)); min-width: 0; }
  .launch-repository { container-type: inline-size; min-width: 0; margin-block-end: var(--space-2); }
  .composer {
    flex-shrink: 0;
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2);
  }
  .composer:has(textarea:focus) { border-color: var(--composer-focus-border); }
  .launch-composer { position: relative; container-type: inline-size; display: grid; gap: var(--space-2); }
  .launch-model {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    min-width: 0;
    min-height: var(--control-height);
    padding-inline: var(--space-2);
    color: var(--fg2);
    font-size: var(--text-control);
  }
  .opening-form { display: grid; min-width: 0; }
  textarea {
    width: 100%;
    margin: 0;
    resize: none;
    background: transparent;
    padding: var(--space-2);
    border-color: transparent;
    min-height: var(--control-height);
    max-height: 7rem;
    font-size: var(--text-body);
  }
  .launch-block > :global(p) { margin-block-start: var(--space-2); }
  .launch-block :global([role="alert"]) { color: var(--status-red); }
</style>
