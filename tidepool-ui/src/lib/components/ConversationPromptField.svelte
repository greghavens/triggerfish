<script lang="ts">
  import type { HTMLTextareaAttributes } from "svelte/elements";

  let {
    value = $bindable(""),
    element = $bindable(),
    onkeydown,
    submit,
    ...attributes
  }: Omit<HTMLTextareaAttributes, "value"> & {
    value?: string;
    element?: HTMLTextAreaElement;
    submit?: () => void;
  } = $props();

  function handleKeydown(event: KeyboardEvent & { currentTarget: HTMLTextAreaElement }) {
    onkeydown?.(event);
    if (!submit || event.defaultPrevented || event.key !== "Enter" ||
      event.shiftKey || event.isComposing) return;
    event.preventDefault();
    submit();
  }
</script>

<textarea {...attributes} bind:this={element} bind:value onkeydown={handleKeydown}></textarea>
