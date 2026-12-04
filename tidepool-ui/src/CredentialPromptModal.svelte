<script lang="ts">
  import Modal from "./lib/components/Modal.svelte";
  import Icon from "./lib/components/Icon.svelte";
  import { getModalName, getModalHint, submitCredential } from "./lib/stores/modal.svelte.js";

  let username = $state("");
  let password = $state("");

  function handleSubmit(): void {
    submitCredential(username || null, password || null);
    username = "";
    password = "";
  }

  function handleCancel(): void {
    submitCredential(null, null);
    username = "";
    password = "";
  }
</script>

<Modal title="Credentials Required" onclose={handleCancel}>
  <div class="cred-form">
    <div class="cred-icon">
      <Icon name="lock" size={32} />
    </div>
    <p class="cred-name">{getModalName()}</p>
    {#if getModalHint()}
      <p class="cred-hint">{getModalHint()}</p>
    {/if}
    <label class="labeled-field">Username
      <input
        type="text"
        class="cred-input"
        bind:value={username}
      />
    </label>
    <label class="labeled-field">Password
      <input
        type="password"
        class="cred-input"
        bind:value={password}
      />
    </label>
    <div class="cred-actions">
      <button class="btn btn-ghost" onclick={handleCancel}>Cancel</button>
      <button class="btn btn-primary" onclick={handleSubmit}>Submit</button>
    </div>
  </div>
</Modal>

<style>
  .cred-form {
    display: flex;
    flex-direction: column;
    align-items: stretch;
    gap: var(--space-3);
  }

  .cred-icon {
    color: var(--accent);
    opacity: 0.7;
  }

  .cred-name {
    font-weight: 600;
    color: var(--fg);
  }

  .cred-hint {
    font-size: var(--text-control);
    color: var(--fg2);
  }

  .cred-input {
    width: 100%;
  }

  .cred-actions {
    display: flex;
    gap: var(--space-2);
    justify-content: flex-end;
    width: 100%;
    margin-top: var(--space-2);
  }
</style>
