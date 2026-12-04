<script lang="ts">
  import Icon from "../../lib/components/Icon.svelte";
  import Modal from "../../lib/components/Modal.svelte";
  import { getChatHistory, getSelectedChat, openChat, updateChat, OWNER_CHAT, type ChatSummary } from "../../lib/stores/chats.svelte.js";

  const preference = "triggerfish.tidepool.chatDeleteChoice";
  let pending = $state<ChatSummary>();
  let remember = $state(false);
  const archived = $derived(getChatHistory(true));

  function askToDelete(chat: ChatSummary) {
    let saved: string | null = null;
    try { saved = localStorage.getItem(preference); } catch { /* Show the warning when storage is unavailable. */ }
    if (saved === "delete" || (saved === "archive" && !chat.archived)) {
      updateChat(chat, saved);
      return;
    }
    remember = false;
    pending = chat;
  }

  function confirm(action: "delete" | "archive") {
    if (!pending) return;
    if (remember) {
      try { localStorage.setItem(preference, action); } catch { /* Apply the choice for this chat. */ }
    }
    if (action === "delete" || !pending.archived) updateChat(pending, action);
    pending = undefined;
  }
</script>

{#snippet row(chat: ChatSummary)}
  {@const action = chat.archived ? "Restore" : "Archive"}
  <div class="chat-row" data-chat-id={chat.id}>
    {#if chat.archived}
      <span class="destination" title={chat.name}>{chat.name}</span>
    {:else}
      <button class="destination" title={chat.name} aria-current={getSelectedChat() === chat.id ? "page" : undefined}
        onclick={() => openChat(chat.id)}>{chat.name}</button>
    {/if}
    <div class="row-actions">
      <button title={action} aria-label={action + " " + chat.name} onclick={() => updateChat(chat, chat.archived ? "restore" : "archive")}>
        <Icon name={chat.archived ? "restore" : "archive"} size={15} />
      </button>
      <button title="Delete" aria-label={"Delete " + chat.name} onclick={() => askToDelete(chat)}><Icon name="trash" size={15} /></button>
    </div>
  </div>
{/snippet}

<button class="destination" title="Owner chat" aria-current={getSelectedChat() === OWNER_CHAT ? "page" : undefined}
  onclick={() => openChat(OWNER_CHAT)}>Owner chat</button>
{#each getChatHistory() as chat (chat.id)}
  {@render row(chat)}
{/each}
{#if archived.length}
  <details>
    <summary>Archived chats</summary>
    {#each archived as chat (chat.id)}
      {@render row(chat)}
    {/each}
  </details>
{/if}
{#if pending}
  <Modal title="Delete chat?" onclose={() => pending = undefined}>
    <p>Deleting “{pending.name}” permanently removes it from Chats. You can restore an archived chat later.</p>
    <label><input type="checkbox" bind:checked={remember} /> Remember this choice</label>
    <div class="dialog-actions">
      <button class="btn" onclick={() => confirm("delete")}>OK</button>
      <button class="btn" onclick={() => pending = undefined}>Cancel</button>
      <button class="btn" onclick={() => confirm("archive")}>Archive</button>
    </div>
  </Modal>
{/if}

<style>
  .chat-row { display:flex;align-items:center;min-width:0; }
  .chat-row .destination { flex:1;min-width:0; }
  .row-actions { display:flex; }
  .row-actions button { display:grid;place-items:center;width:24px;height:26px;color:var(--fg2);border-radius:var(--radius-sm); }
  .row-actions button:hover { background:var(--bg4);color:var(--fg); }
  @media (hover:hover) {
    .chat-row:not(:hover):not(:focus-within) .row-actions { width:0;overflow:hidden; }
  }
  summary { cursor:pointer;padding:var(--space-2);color:var(--fg2); }
  label { display:flex;align-items:center;gap:var(--space-2);margin-block:var(--space-3); }
  .dialog-actions { display:flex;gap:var(--space-2);justify-content:flex-end; }
</style>
