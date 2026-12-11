<script lang="ts">
  import type { Snippet } from "svelte";
  import type { ToolCall as ToolCallType } from "../../lib/types.js";
  import Icon from "../../lib/components/Icon.svelte";

  interface Props {
    tool: ToolCallType;
    details?: Snippet;
  }

  let { tool, details }: Props = $props();

  const full = $derived("args" in tool ? tool : undefined);
  const args = $derived(full?.isWeb
    ? full.args?.match(/"(?:url|query)"\s*:\s*"([^"]+)"/)?.[1] ?? full.args ?? ""
    : full?.args ?? "");
  const preview = $derived(args.length > 80 ? args.slice(0, 80) + "…" : args);
  const status = $derived(tool.state === "error" ? "Failed" : tool.state === "done" ? "Completed" : "Running");

  let expanded = $state(false);
</script>

{#snippet heading()}
    <span class="tool-left">
      {#if tool.state === "running"}
        <span class="spinner" aria-hidden="true"></span>
      {:else if full?.isWeb && tool.state === "done"}
        <span class="globe" aria-hidden="true">&#127760;</span>
      {:else if tool.state === "done"}
        <span class="check">&#10003;</span>
      {:else}
        <span class="error-icon">&#10007;</span>
      {/if}
      <span class="tool-name">{tool.name}</span>
      <span class="tool-args">{full ? preview : status}</span>
    </span>
{/snippet}

<div class="tool-call" class:summary-only={!full} class:done={tool.state === "done"} class:error={tool.state === "error"}>
  {#if full || details}
    <button type="button" class="tool-header" aria-expanded={expanded}
      aria-label={details ? `${expanded ? "Collapse" : "Expand"} tool calls. ${status}. ${tool.name} ${preview}` : undefined}
      onclick={() => (expanded = !expanded)}>
      {@render heading()}
      <Icon name={expanded ? "collapse" : "expand"} size={14} />
    </button>
  {:else}
    <div class="tool-header static-header">{@render heading()}</div>
  {/if}

  {#if expanded}
    {#if details}
      <div class="tool-details">
        {@render details()}
      </div>
    {:else if full}
      <div class="tool-result">
        <pre aria-label="Arguments">{full.args}</pre>
        {#if full.result}<pre aria-label="Result">{full.result}</pre>{/if}
      </div>
    {/if}
  {/if}
</div>

<style>
  .tool-call {
    background: var(--bg3);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    font-size: var(--text-control);
    margin-bottom: var(--space-1);
  }

  .tool-header {
    min-height: var(--target-min);
    width: 100%;
    text-align: start;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: var(--space-1) var(--space-2);
    cursor: pointer;
    gap: var(--space-2);
  }

  .static-header { cursor: default; }

  button.tool-header:hover {
    background: var(--bg4);
  }

  .tool-header:focus-visible {
    outline-offset: -2px;
  }

  @media (pointer: coarse) {
    .tool-header { min-height: var(--control-height); }
  }

  .tool-left {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    min-width: 0;
    overflow: hidden;
  }

  .spinner {
    display: inline-block;
    width: 14px;
    height: 14px;
    border: 2px solid var(--fg3);
    border-top-color: var(--accent);
    border-radius: 50%;
    animation: spin 0.6s linear infinite;
    flex-shrink: 0;
  }

  .globe {
    flex-shrink: 0;
  }

  .check {
    color: var(--status-green);
    font-weight: bold;
    flex-shrink: 0;
  }

  .error-icon {
    color: var(--status-red);
    font-weight: bold;
    flex-shrink: 0;
  }

  .tool-name {
    color: var(--accent);
    font-family: var(--font-mono);
    font-weight: 500;
    white-space: nowrap;
  }

  .summary-only .tool-name {
    white-space: normal;
    overflow-wrap: anywhere;
  }

  .tool-args {
    color: var(--fg2);
    font-family: var(--font-mono);
    font-size: var(--text-meta);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .tool-result {
    border-top: 1px solid var(--border);
    padding: var(--space-2) var(--space-2);
    max-height: 200px;
    overflow-y: auto;
  }

  .tool-details {
    min-width: 0;
    border-top: 1px solid var(--border);
    padding: var(--space-1) var(--space-2);
  }

  .tool-result pre + pre {
    margin-top: var(--space-2);
  }

  .tool-result pre {
    margin: 0;
    padding: 0;
    border: none;
    background: none;
    font-size: var(--text-meta);
    white-space: pre-wrap;
    word-break: break-all;
    color: var(--fg2);
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }
</style>
