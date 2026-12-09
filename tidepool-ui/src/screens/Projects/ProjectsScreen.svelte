<script lang="ts">
  import type { CanvasOutput } from "../../../../src/tools/tidepool/canvas_protocol.ts";
  import type { ProjectItem, TidepoolProject } from "../../../../src/tools/tidepool/project_protocol.ts";
  import Icon from "../../lib/components/Icon.svelte";
  import Modal from "../../lib/components/Modal.svelte";
  import {
    addProjectFile,
    createProject,
    downloadProjectFile,
    listProjects,
    readProjectOutput,
  } from "../../lib/projects.js";
  import { getChatHistory, openChat, OWNER_CHAT } from "../../lib/stores/chats.svelte.js";
  import { navigateTo } from "../../lib/stores/nav.svelte.js";
  import CanvasRenderer from "../Chat/Canvas/CanvasRenderer.svelte";

  let projects = $state<TidepoolProject[]>();
  let selectedId = $state("");
  const selected = $derived(projects?.find((project) => project.id === selectedId));
  const chats = $derived(getChatHistory());
  const archivedChats = $derived(getChatHistory(true));
  let fileInput = $state<HTMLInputElement>();
  let uploading = $state(false);
  let problem = $state("");
  let creating = $state(false);
  let saving = $state(false);
  let name = $state("");
  let nameProblem = $state("");
  let preview = $state<CanvasOutput>();

  $effect(() => {
    void listProjects().then((list) => {
      projects = list;
      selectedId = list[0]?.id ?? "";
    }).catch((error) => { problem = error.message; });
  });

  async function create(event: SubmitEvent) {
    event.preventDefault();
    if (!name.trim() || saving) return;
    saving = true;
    nameProblem = "";
    try {
      const project = await createProject(name);
      projects = [...projects ?? [], project].sort((a, b) => a.name.localeCompare(b.name));
      selectedId = project.id;
      creating = false;
      name = "";
    } catch (error) {
      nameProblem = (error as Error).message;
    } finally {
      saving = false;
    }
  }

  async function upload() {
    if (!fileInput) return;
    const projectId = selectedId;
    const files = Array.from(fileInput.files ?? []);
    fileInput.value = "";
    if (!projectId || !files.length || uploading) return;
    uploading = true;
    problem = "";
    try {
      for (const file of files) {
        const updated = await addProjectFile(projectId, file);
        projects = projects?.map((project) => project.id === projectId ? updated : project);
      }
    } catch (error) {
      problem = (error as Error).message;
    } finally {
      uploading = false;
    }
  }

  async function openItem(item: ProjectItem, projectId: string) {
    problem = "";
    try {
      if (item.kind === "chat") {
        openChat(item.chatId);
        navigateTo("chat");
      } else if (item.kind === "canvas" || item.kind === "image") {
        preview = await readProjectOutput(projectId, item.id);
      } else {
        await downloadProjectFile(projectId, item);
      }
    } catch (error) {
      problem = (error as Error).message;
    }
  }
</script>

<section class="projects-screen">
  <header>
    <h1>Projects</h1>
    <button type="button" class="btn" onclick={() => { nameProblem = ""; creating = true; }}>New project</button>
  </header>
  {#if problem}<p role="alert">{problem}</p>{/if}
  {#if selected}
    <div class="toolbar">
      <label for="active-project">Project</label>
      <select id="active-project" bind:value={selectedId}>
        {#each projects ?? [] as project (project.id)}
          <option value={project.id}>{project.name}</option>
        {/each}
      </select>
      <input type="file" multiple hidden bind:this={fileInput} onchange={upload} />
      <button type="button" class="btn" disabled={uploading} onclick={() => fileInput?.click()}>
        {uploading ? "Adding files…" : "Add files"}
      </button>
    </div>
    {#if selected.items.length}
      <ul aria-label="Project items">
        {#each selected.items as item (item.id)}
          {@const activeChat = item.kind === "chat" && chats.find((chat) => chat.id === item.chatId)}
          {@const archived = item.kind === "chat" && archivedChats.find((chat) => chat.id === item.chatId)}
          {@const label = activeChat ? activeChat.name : archived ? archived.name : item.label}
          {@const available = item.kind !== "chat" || item.chatId === OWNER_CHAT || !!activeChat}
          <li>
            <Icon name={item.kind === "chat" ? "chat" : item.kind === "file" ? "file" : "image"} size={16} />
            <span class="item-name">{label}</span>
            {#if available}
              <button type="button" class="btn" aria-label={`${item.kind === "file" ? "Download" : "Open"} ${label}`} onclick={() => openItem(item, selected!.id)}>
                {item.kind === "file" ? "Download" : "Open"}
              </button>
            {:else}
              <span class="status">{archived ? "Archived" : "Unavailable"}</span>
            {/if}
          </li>
        {/each}
      </ul>
    {:else}
      <p class="empty">Add files here, or add chats and outputs from Chats.</p>
    {/if}
  {:else if projects}
    <p class="empty">No projects yet.</p>
  {:else if !problem}
    <p role="status">Loading projects…</p>
  {/if}
</section>

{#if creating}
  <Modal title="New project" onclose={() => creating = false}>
    <form onsubmit={create}>
      <label for="project-name">Name</label>
      <input id="project-name" bind:value={name} maxlength="200" required />
      {#if nameProblem}<p role="alert">{nameProblem}</p>{/if}
      <button class="btn" disabled={saving}>{saving ? "Creating…" : "Create project"}</button>
    </form>
  </Modal>
{/if}

{#if preview}
  <Modal title={preview.label} onclose={() => preview = undefined}>
    <div class="project-preview">
      <CanvasRenderer payload={preview} active={true} />
    </div>
  </Modal>
{/if}

<style>
  .projects-screen { height: 100%; overflow: auto; padding: var(--screen-inset); }
  header, .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
  header { justify-content: space-between; margin-block-end: var(--space-4); }
  h1 { margin: 0; font-size: var(--text-title); font-weight: 600; }
  .toolbar { margin-block-end: var(--space-3); }
  select, input { min-height: var(--control-height); max-width: 100%; }
  ul { margin: 0; padding: 0; list-style: none; }
  li {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-2);
    padding: var(--space-2) 0;
    border-top: 1px solid var(--border);
  }
  .item-name { overflow-wrap: anywhere; }
  .empty, .status { color: var(--fg2); }
  form { display: grid; gap: var(--space-2); }
  form .btn { justify-self: start; }
  .project-preview { height: min(60vh, 36rem); }
</style>
