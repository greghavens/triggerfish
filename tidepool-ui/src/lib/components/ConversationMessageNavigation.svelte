<script lang="ts">
  import ChatIconButton from "./ChatIconButton.svelte";

  let { rewind, resume, resumeLabel = "Resume chat at this point", editDisabled = false }: {
    rewind?: () => void;
    resume?: () => void;
    resumeLabel?: string;
    editDisabled?: boolean;
  } = $props();
</script>

{#if rewind}
  <ChatIconButton icon="rewind" label="Rewind to this message" onclick={rewind} />
{/if}
{#if resume}
  <ChatIconButton icon="play" label={resumeLabel} disabled={editDisabled} onclick={resume} />
{/if}
