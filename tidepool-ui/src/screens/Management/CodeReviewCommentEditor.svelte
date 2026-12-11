<script lang="ts">
  import { maxReviewCommentLength } from "../../../../src/core/conversation/code_review_comment.ts";

  let {
    draft = $bindable(),
    pasted = $bindable(),
    editor = $bindable(),
    save,
    send,
    close,
  }: {
    draft: string;
    pasted: boolean;
    editor?: HTMLTextAreaElement;
    save: () => void;
    /** Ctrl/Meta+Enter or modified Save sends this comment directly when offered. */
    send?: () => void;
    close: () => void;
  } = $props();

  function commit(event: KeyboardEvent | MouseEvent) {
    if (send && (event.ctrlKey || event.metaKey)) send();
    else save();
  }
</script>

<div class="comment">
  <label>Comment
    <textarea rows="2" maxlength={maxReviewCommentLength} bind:this={editor} bind:value={draft}
      onpaste={() => pasted = true}
      onkeydown={(event) => {
        if (event.isComposing) return;
        if (event.key === "Escape") { event.preventDefault(); close(); }
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); commit(event); }
      }}></textarea>
  </label>
  <div class="comment-actions">
    <button class="btn btn-primary" type="button" disabled={!draft.trim()} onclick={commit}>Save</button>
    <button class="btn" type="button" onclick={close}>Cancel</button>
  </div>
</div>

<style>
  .comment {
    padding: var(--space-2);
    background: var(--bg3);
    border-radius: var(--radius);
    min-width: 0;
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
  .comment-actions {
    display: flex;
    gap: var(--space-2);
    flex-wrap: wrap;
  }
</style>
