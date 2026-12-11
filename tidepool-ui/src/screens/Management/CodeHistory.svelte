<script lang="ts">
  import ConversationNavRow from "../../lib/components/ConversationNavRow.svelte";
  import Icon from "../../lib/components/Icon.svelte";
  import Modal from "../../lib/components/Modal.svelte";
  import {
    codeNavigation,
    codeSessionHistory,
    codeSessionKey,
    previewCodeDeletion,
    refreshCodeSessions,
    requestCodeSession,
    setActiveCodeSession,
    updateCodeSession,
    type CodeSessionSummary,
  } from "../../lib/stores/code_sessions.svelte.js";

  let pending = $state<{
    session: CodeSessionSummary;
    review: Awaited<ReturnType<typeof previewCodeDeletion>>;
  }>();
  let updating = $state<string>();
  let problem = $state("");
  const active = $derived(codeNavigation.active && codeSessionKey(codeNavigation.active));

  async function confirmDeletion(session: CodeSessionSummary) {
    if (updating) return;
    updating = codeSessionKey(session);
    problem = "";
    try {
      const review = await previewCodeDeletion(session);
      pending = { session, review };
    } catch (error) {
      problem = error instanceof Error ? error.message : "The Code deletion could not be reviewed.";
    } finally {
      updating = undefined;
    }
  }

  async function update(session: CodeSessionSummary, action: "archive" | "delete") {
    if (updating) return;
    const key = codeSessionKey(session);
    updating = key;
    problem = "";
    try {
      const token = action === "delete" ? pending?.review?.token : undefined;
      await updateCodeSession(session, action, undefined, token);
      pending = undefined;
      if (active === key) {
        setActiveCodeSession(undefined);
        requestCodeSession(null);
      }
    } catch (error) {
      pending = undefined;
      problem = error instanceof Error ? error.message : "The Code session could not be updated.";
      refreshCodeSessions();
    } finally {
      updating = undefined;
    }
  }
</script>

{#if problem || codeSessionHistory.problem}
  <p class="problem" role="alert">{problem || codeSessionHistory.problem}</p>
{/if}
<ul>
  {#each codeSessionHistory.rows as session (codeSessionKey(session))}
    <li>
      <ConversationNavRow title={session.title} selected={active === codeSessionKey(session)} onopen={() => requestCodeSession(session)}>
        {#snippet actions()}
          <button title="Archive" aria-label={"Archive " + session.title} disabled={updating !== undefined} onclick={() => update(session, "archive")}>
            <Icon name="archive" size={15} />
          </button>
          <button title="Delete" aria-label={"Delete " + session.title} disabled={updating !== undefined} onclick={() => void confirmDeletion(session)}>
            <Icon name="trash" size={15} />
          </button>
        {/snippet}
      </ConversationNavRow>
    </li>
  {/each}
</ul>
{#if pending}
  <Modal title="Delete Code session?" onclose={() => pending = undefined}>
    <p>Deleting “{pending.session.title}” permanently removes its conversation.
      {#if pending.review.disposition === "checkout"}
        The local checkout and its files will also be deleted, including uncommitted changes and untracked files. GitHub is unchanged.
      {:else if pending.review.disposition === "retain-primary"}
        The primary checkout is kept for its linked worktrees and removed after its last dependent is deleted. GitHub is unchanged.
      {:else}
        The repository files are kept.
      {/if}
    </p>
    <div class="dialog-actions">
      <button class="btn" disabled={updating !== undefined} onclick={() => pending && update(pending.session, "delete")}>Delete</button>
      <button class="btn" disabled={updating !== undefined} onclick={() => pending = undefined}>Cancel</button>
    </div>
  </Modal>
{/if}

<style>
  ul { list-style: none; margin: 0; padding: 0; }
  .problem { margin-inline: var(--space-2); color: var(--fg2); font-size: var(--text-control); }
  .dialog-actions { display: flex; gap: var(--space-2); justify-content: flex-end; }
</style>
