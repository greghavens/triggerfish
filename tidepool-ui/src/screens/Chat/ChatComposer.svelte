<script lang="ts">
  import type { HTMLTextareaAttributes } from "svelte/elements";
  import ConversationComposerBar from "../../lib/components/ConversationComposerBar.svelte";
  import ConversationPromptField from "../../lib/components/ConversationPromptField.svelte";

  /**
   * The single Tidepool conversation composer: input field, attach, send and stop,
   * with the Chat sizing and Enter-to-send behavior. Callers own what a submission does.
   */
  type Action = { run: () => void; disabled?: boolean; label?: string };
  let {
    value = $bindable(""),
    element = $bindable(),
    submit,
    attach,
    send,
    stop,
    class: barClass = "",
    ...field
  }: Omit<HTMLTextareaAttributes, "value" | "class" | "rows"> & {
    value?: string;
    element?: HTMLTextAreaElement;
    submit: () => void;
    attach?: Action;
    send?: Action;
    stop?: Action;
    class?: string;
  } = $props();

  const MAX_HEIGHT = 120;

  // Grow with the draft up to the cap, and shrink back when it is cleared or replaced.
  $effect(() => {
    void value;
    const input = element;
    if (!input) return;
    input.style.height = "auto";
    if (input.getClientRects().length) input.style.height = Math.min(input.scrollHeight, MAX_HEIGHT) + "px";
  });
</script>

<ConversationComposerBar class={barClass} {attach} {send} {stop}>
  <ConversationPromptField
    {...field}
    class="conversation-chat-field"
    rows={1}
    bind:element
    bind:value
    {submit}
  />
</ConversationComposerBar>
