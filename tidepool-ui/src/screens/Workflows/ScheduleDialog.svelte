<script lang="ts">
  import Modal from "../../lib/components/Modal.svelte";
  import { scheduleWorkflow } from "../../lib/stores/workflows.svelte.js";

  interface Props {
    workflowName: string;
    onclose: () => void;
  }

  let { workflowName, onclose }: Props = $props();

  let scheduleType: "cron" | "once" = $state("cron");
  let cronExpression = $state("");
  let onceDateTime = $state("");
  let error = $state("");
  let pending = $state(false);
  let scheduled = $state(false);

  async function handleSubmit(): Promise<void> {
    let expression: string;
    if (scheduleType === "cron") {
      if (!cronExpression.trim()) {
        error = "Enter a cron expression";
        return;
      }
      expression = cronExpression.trim();
    } else {
      const date = new Date(onceDateTime);
      if (Number.isNaN(date.getTime())) {
        error = "Pick a date and time";
        return;
      }
      expression = `once:${date.toISOString()}`;
    }
    pending = true;
    error = "";
    const result = await scheduleWorkflow(workflowName, expression);
    pending = false;
    if (result.ok) scheduled = true;
    else error = result.error;
  }
</script>

<Modal title="Schedule Workflow" {onclose}>
  <div class="schedule-dialog">
    <div class="field">
      <span class="field-label">Workflow</span>
      <div class="field-value">{workflowName}</div>
    </div>
    <div class="field">
      <span class="field-label">Type</span>
      <div class="radio-group">
        <label class="radio-label">
          <input type="radio" bind:group={scheduleType} value="cron" />
          Recurring (cron)
        </label>
        <label class="radio-label">
          <input type="radio" bind:group={scheduleType} value="once" />
          One-time (run at)
        </label>
      </div>
    </div>
    {#if scheduleType === "cron"}
      <div class="field">
        <label class="field-label" for="cron-expr">Cron Expression</label>
        <input
          id="cron-expr" aria-describedby={error ? "schedule-error" : undefined}
          type="text"
          class="text-input"
          placeholder="0 9 * * *"
          bind:value={cronExpression}
        />
      </div>
    {:else}
      <div class="field">
        <label class="field-label" for="run-at">Run At</label>
        <input
          id="run-at" aria-describedby={error ? "schedule-error" : undefined}
          type="datetime-local"
          class="text-input"
          bind:value={onceDateTime}
        />
      </div>
    {/if}
    {#if error}
      <div class="error" role="alert" id="schedule-error">{error}</div>
    {/if}
    {#if scheduled}
      <p role="status">Workflow scheduled.</p>
      <div class="actions"><button class="confirm-btn btn btn-primary" onclick={onclose}>Done</button></div>
    {:else}
      <div class="actions">
        <button class="cancel-btn btn btn-ghost" onclick={onclose}>Cancel</button>
        <button class="confirm-btn btn btn-primary" onclick={handleSubmit} disabled={pending}>
          {pending ? "Scheduling…" : "Schedule"}
        </button>
      </div>
    {/if}
  </div>
</Modal>

<style>
  .schedule-dialog {
    width: min(100%, 380px);
  }


  .field {
    margin-bottom: var(--space-3);
  }

  .field-label {
    display: block;
    font-size: var(--text-meta);
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.5px;
    color: var(--fg2);
    margin-bottom: var(--space-1);
  }

  .field-value {
    font-weight: 500;
    color: var(--accent);
  }

  .radio-group {
    display: flex;
    gap: var(--space-4);
  }

  .radio-label {
    display: flex;
    align-items: center;
    gap: var(--space-1);
    font-size: var(--text-control);
    color: var(--fg);
    cursor: pointer;
  }

  .text-input {
    width: 100%;
    font-family: var(--font-mono);
    font-size: var(--text-control);
  }

  .text-input:focus {
    border-color: var(--accent);
  }

  .error {
    color: var(--status-red);
    font-size: var(--text-meta);
    margin-bottom: var(--space-2);
  }

  .actions {
    display: flex;
    justify-content: flex-end;
    gap: var(--space-2);
    margin-top: var(--space-4);
  }
</style>
