<script lang="ts">
  import type { AgentSession } from "../../lib/types.js";
  import StatusDot from "../../lib/components/StatusDot.svelte";
  import TaintBadge from "../../lib/components/TaintBadge.svelte";
  import { formatAgo } from "../../lib/utils/formatTime.js";

  interface Props {
    session: AgentSession;
    selected: boolean;
    onclick: () => void;
  }

  let { session, selected, onclick }: Props = $props();

</script>

<button type="button" class="session-card list-row" aria-pressed={selected} {onclick}>
  <span class="row-heading">
    <span>{session.label}</span>
    <StatusDot color={session.status} size={8} />
    <TaintBadge level={session.taint} small />
  </span>
  {#if session.model}
    <span class="card-model">{session.model}</span>
  {/if}
  {#if session.lastOutput}
    <span class="card-output">{session.lastOutput}</span>
  {/if}

    {#if session.lastActivity}
      <span class="row-meta">{formatAgo(session.lastActivity)}</span>
    {/if}
</button>

<style>
  .card-model {
    font-size: var(--text-meta);
    color: var(--fg2);
    font-family: var(--font-mono);
    display: block;
    margin-bottom: var(--space-1);
  }

  .card-output {
    display: block;
    font-size: var(--text-meta);
    color: var(--fg2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    margin-bottom: var(--space-1);
  }
</style>
