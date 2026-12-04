<script lang="ts">
  import Modal from "./lib/components/Modal.svelte";
  import {
    getConfirmMessage,
    submitConfirm,
  } from "./lib/stores/modal.svelte.js";

  const message = $derived(getConfirmMessage());
</script>

<Modal title="Confirm Action" onclose={() => submitConfirm(false)}>
  <div class="confirm-form">
    <p class="confirm-text">{message}</p>
    <div class="confirm-actions">
      <button class="btn btn-ghost" onclick={() => submitConfirm(false)}>
        Deny
      </button>
      <button class="btn btn-primary" onclick={() => submitConfirm(true)}>
        Approve
      </button>
    </div>
  </div>
</Modal>

<style>
  .confirm-form {
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  .confirm-text {
    color: var(--fg2);
    font-size: var(--text-body);
    line-height: 1.5;
  }

  .confirm-actions {
    display: flex;
    gap: var(--space-2);
    justify-content: flex-end;
    margin-top: var(--space-1);
  }
</style>
