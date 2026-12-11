<script lang="ts">
  import RepositoryConversation, { type ManagementCodingView } from "../Chat/RepositoryConversation.svelte";
</script>

<RepositoryConversation>
  {#snippet management(view: ManagementCodingView)}
    <section class="management-panel" aria-label="Coding projects">
      <div class="management-actions">
        <label>Project
          <select value={view.project} onchange={(event) => view.selectProject(event.currentTarget.value)} disabled={!!view.pendingAction}>
            {#each view.projects as entry}<option value={entry.id}>{entry.id} · {entry.classification}</option>{/each}
          </select>
        </label>
        <label>Worktree
          <input value={view.worktree} oninput={(event) => view.setWorktree(event.currentTarget.value)}
            onchange={view.changeCheckout} disabled={!!view.pendingAction} maxlength="48" />
        </label>
        <button type="button" onclick={() => view.request("list")} disabled={!!view.pendingAction}>Refresh projects</button>
        {#each ["prepare", "worktrees", "status", "diff"] as action}
          <button type="button" disabled={!!view.pendingAction || !view.project} onclick={() => view.request(action)}>{action}</button>
        {/each}
        <button type="button" disabled={!!view.pendingAction || !view.project || view.worktree === "main"} onclick={() => {
          if (confirm(`Remove clean worktree ${view.worktree}?`)) view.request("remove");
        }}>Remove worktree</button>
      </div>
      {@render view.sessions()}
      {@render view.composer()}
      {@render view.tools()}
      {#if view.pendingAction}<p role="status">Running {view.pendingAction}…</p>{/if}
      {#if view.guidanceStatus}<p role="status">{view.guidanceStatus}</p>{/if}
      {#if view.problem}<p role="alert">{view.problem}</p>{/if}
      {#if view.usage}<p>{view.usage}</p>{/if}
      {#if view.receiptText}<p role="status">{view.receiptText}</p>{/if}
      {#if view.response}<pre>{view.response}</pre>{/if}
    </section>
  {/snippet}
</RepositoryConversation>

<style>
  pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: var(--space-3); background: var(--bg2); max-height: 34rem; overflow: auto; }
</style>
