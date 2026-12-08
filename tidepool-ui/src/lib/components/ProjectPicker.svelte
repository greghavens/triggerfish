<script lang="ts">
  import type { ProjectReference, TidepoolProject } from "../../../../src/tools/tidepool/project_protocol.ts";
  import { addProjectReference, listProjects } from "../projects.js";
  import { navigateTo } from "../stores/nav.svelte.js";
  import Modal from "./Modal.svelte";

  let { reference, label, onclose }: {
    reference: ProjectReference;
    label: string;
    onclose: () => void;
  } = $props();

  let projects = $state<TidepoolProject[]>();
  let projectId = $state("");
  let problem = $state("");
  let saving = $state(false);

  $effect(() => {
    void listProjects().then((items) => {
      projects = items;
      projectId = items[0]?.id ?? "";
    }).catch((error) => { problem = error.message; });
  });

  async function add(event: SubmitEvent) {
    event.preventDefault();
    if (!projectId || saving) return;
    saving = true;
    problem = "";
    try {
      await addProjectReference(projectId, reference);
      onclose();
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      saving = false;
    }
  }
</script>

<Modal title="Add to project" {onclose}>
  <p>{label}</p>
  {#if problem}<p role="alert">{problem}</p>{/if}
  {#if projects?.length}
    <form onsubmit={add}>
      <label for="destination-project">Project</label>
      <select id="destination-project" bind:value={projectId}>
        {#each projects as project (project.id)}
          <option value={project.id}>{project.name}</option>
        {/each}
      </select>
      <button class="btn" disabled={saving}>{saving ? "Adding…" : "Add"}</button>
    </form>
  {:else if projects}
    <button class="btn" onclick={() => { onclose(); navigateTo("projects"); }}>Open Projects</button>
  {:else if !problem}
    <p role="status">Loading projects…</p>
  {/if}
</Modal>

<style>
  p { overflow-wrap: anywhere; }
  form { display: grid; gap: var(--space-2); margin-block-start: var(--space-3); }
  select { min-height: var(--control-height); }
  .btn { justify-self: start; }
</style>
