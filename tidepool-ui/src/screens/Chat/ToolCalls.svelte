<script lang="ts">
  import type { ToolCall as ToolCallType } from "../../lib/types.js";
  import ToolCall from "./ToolCall.svelte";

  let { tools }: { tools: readonly ToolCallType[] } = $props();
  const current = $derived(tools.findLast(tool => tool.state === "running") ?? tools.findLast(tool => tool.state === "error") ?? tools.at(-1));
</script>

{#snippet history()}
  {#each tools as tool (tool.id)}
    <ToolCall {tool} />
  {/each}
{/snippet}

{#if current}
  <ToolCall tool={current} details={tools.length > 1 || !("args" in current) ? history : undefined} />
{/if}
