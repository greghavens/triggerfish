<script lang="ts">
  import Approvals from "./Approvals.svelte";
  import ConnectorAdmin from "./ConnectorAdmin.svelte";
  import ToolAdmin from "./ToolAdmin.svelte";

  let section = $state<"tools" | "connectors">("tools");
</script>

<div class="management-screen">
  <header><h1>Tools and connectors</h1></header>
  <div class="management-actions" role="group" aria-label="Management view">
    <button type="button" aria-pressed={section === "tools"} onclick={() => section = "tools"}>Tools</button>
    <button type="button" aria-pressed={section === "connectors"} onclick={() => section = "connectors"}>MCP connectors</button>
  </div>
  {#if section === "tools"}
    <ToolAdmin />
  {:else}
    <ConnectorAdmin />
  {/if}
  <Approvals />
</div>

<style>
  .management-screen { height: 100%; overflow: auto; padding: 1.25rem clamp(.7rem, 3vw, 2rem); }
  h1 { margin: 0 0 1rem; font-size: 1.45rem; }
  .management-screen :global(.management-panel) { padding: 1rem 0; border-top: 1px solid var(--border); margin-top: 1rem; overflow-wrap: anywhere; }
  .management-screen :global(.management-actions) { display: flex; flex-wrap: wrap; align-items: end; gap: .7rem; }
  .management-screen :global(h2) { color: var(--fg); font-size: 1rem; margin: 0 .35rem .25rem 0; }
  .management-screen :global(input), .management-screen :global(select), .management-screen :global(button), .management-screen :global(textarea) {
    background: var(--bg2); color: var(--fg); border: 1px solid var(--border); border-radius: .3rem; padding: .42rem .6rem;
  }
  .management-screen :global(button[aria-pressed=true]) { color: var(--accent); border-color: var(--accent); }
  .management-screen :global(button:disabled) { opacity: .5; }
  .management-screen :global(label) { display: grid; gap: .2rem; }
  .management-screen :global(article) { border-bottom: 1px solid var(--border); padding: .5rem 0; }
  .management-screen :global([role=alert]) { color: var(--danger, #df7679); }
</style>
