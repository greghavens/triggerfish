<script lang="ts">
  import { decideApproval, listApprovals, type Approval } from "../../lib/management.js";

  import { managementView } from "../../lib/stores/nav.svelte.js";
  let inbox: HTMLElement;
  $effect(() => {
    if (managementView.openInbox && inbox) {
      managementView.openInbox = false;
      inbox.scrollIntoView({ block: "start" });
      void load();
    }
  });

  let approvals = $state<Approval[]>();
  let next = $state<number | null>(null);
  let busy = $state(false);
  let error = $state("");

  async function load(before?: number) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      const page = await listApprovals(before);
      approvals = page.records;
      next = page.nextBefore;
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause);
    } finally {
      busy = false;
    }
  }

  async function decide(id: string, approved: boolean) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      const receipt = await decideApproval(id, approved);
      approvals = approvals?.map((item) => item.id === receipt.id ? receipt : item);
    } catch (cause) {
      error = String(cause instanceof Error ? cause.message : cause);
    } finally {
      busy = false;
    }
  }
</script>

<section bind:this={inbox} aria-label="Approval inbox" class="management-panel">
  <div class="management-actions">
    <h2>Approval inbox</h2>
    <button type="button" disabled={busy} onclick={() => load()}>Refresh approvals</button>
  </div>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if approvals}
    {#each approvals as item (item.id)}
      <article>
        <p><strong>{item.tool}</strong> · {item.status}</p>
        <p>{item.description}</p>
        {#if item.mcpLifecycle}
          <p>{item.mcpLifecycle.action} · {item.mcpLifecycle.connectorId}</p>
        {/if}
        {#if item.status === "pending" && (item.tool === "mcp_manage" || item.tool === "custom_tool_manage")}
          <button type="button" disabled={busy} onclick={() => decide(item.id, true)}>Approve</button>
          <button type="button" disabled={busy} onclick={() => decide(item.id, false)}>Deny</button>
        {/if}
      </article>
    {:else}
      <p>No approval requests.</p>
    {/each}
    {#if next !== null}<button type="button" disabled={busy} onclick={() => load(next ?? undefined)}>Older requests</button>{/if}
  {/if}
</section>
