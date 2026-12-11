<script lang="ts">
  let { tool, status, description, details, disabled, decide, approveLabel = "Approve", rejectLabel = "Deny" }: {
    tool: string;
    status?: string;
    description?: string;
    details?: string;
    disabled?: boolean;
    decide?: (approved: boolean) => void;
    approveLabel?: string;
    rejectLabel?: string;
  } = $props();
</script>

<article>
  <p><strong>{tool}</strong>{#if status} · {status}{/if}</p>
  <p>{description}</p>
  {#if details}<p>{details}</p>{/if}
  {#if decide}
    <button type="button" {disabled} onclick={() => decide?.(true)}>{approveLabel}</button>
    <button type="button" {disabled} onclick={() => decide?.(false)}>{rejectLabel}</button>
  {/if}
</article>
