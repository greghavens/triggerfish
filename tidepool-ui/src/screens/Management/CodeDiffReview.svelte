<script lang="ts">
  import { tick } from "svelte";
  import CodeReviewCommentEditor from "./CodeReviewCommentEditor.svelte";
  import {
    reviewDiffLines,
    reviewSelection,
    type CodeReviewComment,
    type CodeReviewPreview,
    type CodeReviewSide,
  } from "../../../../src/core/conversation/code_review_comment.ts";

  let { files, attach, submit }: {
    files: readonly CodeReviewPreview[];
    attach: (comment: CodeReviewComment) => boolean;
    /** Send this one comment as its own turn; false keeps the editor open. */
    submit?: (comment: CodeReviewComment) => boolean;
  } = $props();

  let selection = $state<Omit<CodeReviewComment, "text">>();
  let draft = $state("");
  let pasted = $state(false);
  let rangeStart: number | undefined;
  let editor = $state<HTMLTextAreaElement>();
  let control: HTMLButtonElement | undefined;

  const previews = $derived(files.map((file) => ({
    file,
    lines: reviewDiffLines(file.diff ?? ""),
  })));

  async function select(file: CodeReviewPreview, side: CodeReviewSide, line: number, event: MouseEvent | KeyboardEvent) {
    const current = selection;
    let start = line;
    let end = line;
    if (event.shiftKey && current?.digest === file.digest && current.side === side && rangeStart !== undefined) {
      const candidateStart = Math.min(rangeStart, line);
      const candidateEnd = Math.max(rangeStart, line);
      if (candidateEnd - candidateStart < 200 &&
        reviewSelection(reviewDiffLines(file.diff ?? ""), side, candidateStart, candidateEnd)) {
        start = candidateStart;
        end = candidateEnd;
      }
    } else rangeStart = line;
    control = event.currentTarget instanceof HTMLButtonElement ? event.currentTarget : undefined;
    selection = { path: file.path, digest: file.digest, side, start, end };
    await tick();
    editor?.focus();
  }

  function selectRangeWithKeyboard(file: CodeReviewPreview, side: CodeReviewSide, line: number, event: KeyboardEvent) {
    if (!event.shiftKey || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    void select(file, side, line, event);
  }

  function selected(file: CodeReviewPreview, side: CodeReviewSide, line: number) {
    return selection?.digest === file.digest && selection.side === side &&
      line >= selection.start && line <= selection.end;
  }

  function close() {
    selection = undefined;
    draft = "";
    pasted = false;
    rangeStart = undefined;
    control?.focus();
  }

  function comment(): CodeReviewComment | undefined {
    if (!selection || !draft.trim()) return;
    return { ...selection, text: draft, ...(pasted && { clipboard: true }) };
  }

  function save() {
    const value = comment();
    if (value && attach(value)) close();
  }

  function send() {
    const value = comment();
    if (value && submit?.(value)) close();
  }
</script>

{#each previews as { file, lines } (file.path)}
  <details open>
    <summary>{file.path}</summary>
    <div class="patch" role="region" aria-label={file.path}>
      {#each lines as line}
        <div class="line">
          {#if line.before !== undefined}
            <button type="button" class="line-control" aria-label={`Comment on before line ${line.before}`}
              aria-pressed={selected(file, "before", line.before)}
              onkeydown={(event) => selectRangeWithKeyboard(file, "before", line.before!, event)}
              onclick={(event) => select(file, "before", line.before!, event)}>{line.before}</button>
          {:else}<span></span>{/if}
          {#if line.after !== undefined}
            <button type="button" class="line-control" aria-label={`Comment on after line ${line.after}`}
              aria-pressed={selected(file, "after", line.after)}
              onkeydown={(event) => selectRangeWithKeyboard(file, "after", line.after!, event)}
              onclick={(event) => select(file, "after", line.after!, event)}>{line.after}</button>
          {:else}<span></span>{/if}
          <code>{line.text}</code>
        </div>
        {#if selection?.digest === file.digest && line[selection.side] === selection.end}
          <CodeReviewCommentEditor bind:draft bind:pasted bind:editor {save} send={submit && send} {close} />
        {/if}
      {/each}
    </div>
  </details>
{/each}

<style>
  summary {
    min-height: var(--target-min);
    cursor: pointer;
    overflow-wrap: anywhere;
  }
  .patch {
    margin-block-end: var(--space-3);
  }
  .line {
    display: grid;
    grid-template-columns: minmax(var(--target-min), max-content) minmax(var(--target-min), max-content) minmax(0, 1fr);
    align-items: start;
    gap: var(--space-1);
  }
  .line-control {
    min-height: var(--target-min);
    font-variant-numeric: tabular-nums;
    color: var(--fg2);
  }
  .line-control[aria-pressed="true"] {
    color: var(--accent);
    background: var(--bg3);
  }
  code {
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
