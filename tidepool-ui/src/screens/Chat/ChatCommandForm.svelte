<script lang="ts">
  import type { ChatAction } from "../../lib/chat_actions.js";
  import { getThinking, sendMessage, showChatAction } from "../../lib/stores/chat.svelte.js";
  let { action }: { action: ChatAction } = $props();
  let id = $state("");
  let team = $state("");
  let member = $state("");
  let text = $state("");
  let resume = $state(false);
  const uuid = "[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
  const isTeam = $derived(action.value === "/recover-team");
  const recovering = $derived(action.view === "recover");
  function launch() {
    if (getThinking() || !text.trim()) return;
    const keyword = recovering ? action.value : "/conversation";
    const ids = [id.trim(), ...(isTeam ? [team.trim(), member.trim()] : [])].join(" ");
    showChatAction();
    sendMessage(`${keyword}${recovering && resume ? " --resume-paused" : ""} ${ids} ${text.trim()}`);
  }
</script>

<section aria-label={recovering ? "Recover an execution" : "Named conversation"}>
  <header>
    <h2>{recovering ? "Recover an execution" : "Named conversation"}</h2>
    <button type="button" onclick={() => showChatAction()}>Close</button>
  </header>
  <form onsubmit={(event) => { event.preventDefault(); launch(); }}>
    <label>{isTeam ? "Delivery ID" : recovering ? "Execution ID" : "Conversation ID"}
      <input bind:value={id} pattern={uuid} required maxlength="36" />
    </label>
    {#if isTeam}
      <label>Team ID <input bind:value={team} pattern={uuid} required maxlength="36" /></label>
      <label>Member session ID <input bind:value={member} pattern={uuid} required maxlength="36" /></label>
    {/if}
    <label>{recovering ? "Request" : "Message"} <textarea rows="2" bind:value={text} required></textarea></label>
    {#if recovering}<label class="check"><input type="checkbox" bind:checked={resume} /> Resume a paused execution</label>{/if}
    <button type="submit" disabled={getThinking() || !text.trim()}>{recovering ? "Recover" : "Send"}</button>
  </form>
</section>

<style>
  header, form { display: flex; gap: .65rem; flex-wrap: wrap; align-items: end; }
  header { justify-content: space-between; margin-bottom: .55rem; }
  h2 { font-size: var(--text-section); margin: 0; }
  label { display: grid; gap: .25rem; }
  .check { display: flex; align-items: center; }
</style>
