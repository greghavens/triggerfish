<script lang="ts">
  import Modal from "./lib/components/Modal.svelte";
  import TaintBadge from "./lib/components/TaintBadge.svelte";
  import {
    getTriggerSource,
    getTriggerClassification,
    getTriggerPreview,
    submitTrigger,
  } from "./lib/stores/modal.svelte.js";
  import { getTaint } from "./lib/stores/session.svelte.js";
  import type { ClassificationLevel } from "./lib/types.js";

  const source = $derived(getTriggerSource());
  const classification = $derived(getTriggerClassification());
  const preview = $derived(getTriggerPreview());
  const sessionTaint = $derived(getTaint());

  const willEscalate = $derived(
    classification && sessionTaint && classification !== sessionTaint,
  );
</script>

<Modal title="Trigger Result" onclose={() => submitTrigger(false)}>
  <div class="trigger-form">
    <p class="trigger-text">
      A trigger has produced a result. Allow it into your conversation context?
    </p>
    <div class="trigger-meta">
      <div class="meta-row">
        <span class="meta-label">Source</span>
        <code class="trigger-source">{source}</code>
      </div>
      {#if classification}
        <div class="meta-row">
          <span class="meta-label">Classification</span>
          <TaintBadge level={classification as ClassificationLevel} small />
        </div>
      {/if}
    </div>
    {#if preview}
      <div class="trigger-preview">
        <span class="preview-label">Preview</span>
        <pre class="preview-text">{preview}</pre>
      </div>
    {/if}
    {#if willEscalate}
      <div class="trigger-warning">
        Your session will escalate from {sessionTaint} to {classification}.
      </div>
    {/if}
    <div class="trigger-actions">
      <button class="btn btn-ghost" onclick={() => submitTrigger(false)}>
        Dismiss
      </button>
      <button class="btn btn-primary" onclick={() => submitTrigger(true)}>
        Add to Context
      </button>
    </div>
  </div>
</Modal>

<style>
  .trigger-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .trigger-text {
    color: var(--fg2);
    font-size: var(--text-body);
    line-height: 1.5;
  }

  .trigger-meta {
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .meta-row {
    display: flex;
    align-items: center;
    gap: var(--space-2);
  }

  .meta-label {
    font-size: var(--text-meta);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--fg2);
    min-width: 80px;
  }

  .trigger-source {
    padding: 2px var(--space-2);
    background: var(--bg);
    border-radius: var(--radius-sm);
    color: var(--accent);
    font-size: var(--text-control);
  }

  .trigger-preview {
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }

  .preview-label {
    font-size: var(--text-meta);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--fg2);
  }

  .preview-text {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2) var(--space-2);
    font-size: var(--text-meta);
    color: var(--fg2);
    max-height: 120px;
    overflow-y: auto;
    white-space: pre-wrap;
    margin: 0;
  }

  .trigger-warning {
    padding: var(--space-2) var(--space-3);
    background: var(--surface-warning);
    border: 1px solid var(--surface-warning);
    border-radius: var(--radius);
    color: var(--taint-internal);
    font-size: var(--text-control);
    font-weight: 500;
  }

  .trigger-actions {
    display: flex;
    gap: var(--space-2);
    justify-content: flex-end;
    margin-top: var(--space-2);
  }
</style>
