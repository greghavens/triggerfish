<script module lang="ts">
  export type CodeRepositorySelection = { repository: string; branch: string; mode: "clone" | "fork" };
</script>

<script lang="ts">
  import { preferredCodeBranch } from "../../../../src/core/coding_git_ref.ts";
  import { onDestroy, tick } from "svelte";
  import ChatIconButton from "../../lib/components/ChatIconButton.svelte";
  import Modal from "../../lib/components/Modal.svelte";
  import { type CodeBranchModelStatus, listCodeBranches, searchCodeRepositories } from "../../lib/stores/code_sessions.svelte.js";

  let {
    repositories,
    selection = $bindable<CodeRepositorySelection | undefined>(),
    connected,
    disabled,
    active,
    form,
    onmodels,
    onbrowse,
  }: {
    repositories: readonly { name: string }[];
    selection?: CodeRepositorySelection;
    connected: boolean;
    disabled: boolean;
    active: boolean;
    /** The form whose validation includes the Repo and Branch menus when they render outside it. */
    form?: string;
    onbrowse?: () => void;
    /** Receives the model references the selected repository may use; undefined drops a stale inventory. */
    onmodels?: (inventory: {
      repository: string;
      models: readonly string[];
      modelStatus?: CodeBranchModelStatus;
    } | undefined) => void;
  } = $props();

  const searchOption = "#search";
  let repoControl = $state<HTMLSelectElement>();
  let searchInput = $state<HTMLInputElement>();
  let searchResults = $state<HTMLUListElement>();
  let searching = $state(false);
  let query = $state("");
  let remoteSuggestions = $state<{ name: string }[]>([]);
  const suggestions = $derived.by(() => {
    const term = query.trim().toLowerCase();
    if (!searching || !connected || term.length < 3) return [];
    const local = repositories.filter(entry => entry.name.toLowerCase().includes(term));
    const known = new Set(local.map(entry => entry.name.toLowerCase()));
    return [...local, ...remoteSuggestions.filter(entry => !known.has(entry.name.toLowerCase()))];
  });
  let searchPending = $state(false);
  let searchProblem = $state("");
  let branches = $state<string[]>([]);
  let branchPending = $state(false);
  let branchProblem = $state("");
  let branchRequest: AbortController | undefined;
  const repository = $derived(selection?.repository ?? "");

  function chooseRepository(name: string) {
    if (name !== repository) {
      selection = name ? { repository: name, branch: "", mode: "clone" } : undefined;
      branches = [];
      onmodels?.(undefined);
      void loadBranches();
    } else if (branchProblem) void loadBranches();
  }

  function chooseRepoOption(event: Event & { currentTarget: HTMLSelectElement }) {
    const name = event.currentTarget.value;
    if (name === searchOption) {
      event.currentTarget.value = repository;
      query = "";
      searching = true;
      void tick().then(() => searchInput?.focus());
    } else chooseRepository(name);
  }

  function chooseResult(name: string) {
    chooseRepository(name);
    searching = false;
    void tick().then(() => repoControl?.focus());
  }

  $effect(() => {
    const term = query.trim();
    remoteSuggestions = [];
    searchProblem = "";
    const canSearch = searching && connected && term.length >= 3 && !term.endsWith("/");
    searchPending = canSearch;
    if (!canSearch) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void searchCodeRepositories(term, controller.signal).then((results) => {
        if (controller.signal.aborted) return;
        remoteSuggestions = results;
      }).catch(error => {
        if (!controller.signal.aborted) searchProblem = error instanceof Error ? error.message : "Repository search failed.";
      }).finally(() => {
        if (!controller.signal.aborted) searchPending = false;
      });
    }, 180);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  });

  async function loadBranches() {
    branchRequest?.abort();
    const name = selection?.repository;
    if (!name || !connected || !active) return;
    const controller = new AbortController();
    branchRequest = controller;
    branchPending = !branches.length;
    branchProblem = "";
    try {
      let page: number | undefined = 1;
      const names = new Set<string>();
      while (page !== undefined) {
        const result = await listCodeBranches(name, page, controller.signal, { includeModels: !!onmodels });
        if (controller.signal.aborted || selection?.repository !== name) return;
        if (result.models) onmodels?.({
          repository: name, models: result.models, modelStatus: result.modelStatus,
        });
        for (const branch of result.branches) names.add(branch);
        const complete = result.nextPage === undefined;
        branches = complete ? [...names] : [...new Set([...branches, ...names, ...(selection.branch ? [selection.branch] : [])])];
        if (!selection.branch || (complete && !names.has(selection.branch))) {
          const branch = preferredCodeBranch(names, result.defaultBranch);
          selection = { ...selection, branch };
          if (!branch && complete) branchProblem = "No branch is available for this repository.";
        }
        branchPending = false;
        page = result.nextPage;
      }
    } catch (error) {
      if (!controller.signal.aborted) branchProblem = error instanceof Error ? error.message : "Could not load repository branches.";
    } finally {
      if (branchRequest === controller) {
        branchPending = false;
        branchRequest = undefined;
      }
    }
  }

  $effect(() => {
    if (!connected) {
      branchRequest?.abort();
      branches = [];
      branchProblem = "";
      branchPending = false;
    }
  });
  onDestroy(() => branchRequest?.abort());

  $effect(() => {
    if (!active) searching = false;
  });

  function searchKeydown(event: KeyboardEvent) {
    if ((event.key !== "ArrowDown" && event.key !== "Enter") || event.isComposing) return;
    event.preventDefault();
    if (event.key === "ArrowDown") searchResults?.querySelector("button")?.focus();
    else if (suggestions[0]) chooseResult(suggestions[0].name);
  }

  function resultKeydown(event: KeyboardEvent, i: number) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const next = i + (event.key === "ArrowDown" ? 1 : -1);
    if (next < 0) searchInput?.focus();
    else searchResults?.querySelectorAll("button")[next]?.focus();
  }
</script>

<div class="repository-controls">
  <label class="repo-label" for="code-repository">Repo
    <select id="code-repository" bind:this={repoControl} value={repository} {form}
      required disabled={!connected || disabled} onpointerdown={onbrowse} onkeydown={event => {
        if (!["Tab", "Escape", "Shift", "Control", "Meta", "Alt"].includes(event.key)) onbrowse?.();
      }} onchange={chooseRepoOption}>
      <option value="" disabled hidden>Select…</option>
      <option value={searchOption}>search...</option>
      {#each repositories as entry (entry.name)}
        <option value={entry.name}>{entry.name}</option>
      {/each}
      {#if repository && !repositories.some(entry => entry.name === repository)}
        <option value={repository}>{repository}</option>
      {/if}
    </select>
  </label>

  {#if selection}
    <div class="repo-mode" role="group" aria-label="Repository action">
      <ChatIconButton icon="copy" label="Clone" pressed={selection.mode === "clone"} {disabled}
        onclick={() => { if (selection) selection = { ...selection, mode: "clone" }; }} />
      <ChatIconButton icon="branch" label="Fork" pressed={selection.mode === "fork"} {disabled}
        onclick={() => { if (selection) selection = { ...selection, mode: "fork" }; }} />
    </div>
    <label class="branch-label" for="code-branch">Branch
      <select id="code-branch" value={selection.branch} {form} required disabled={!connected || disabled || branchPending || !branches.length}
        onchange={(event) => { if (selection) selection = { ...selection, branch: event.currentTarget.value }; }}>
        {#if !branches.length}<option value="">{branchPending ? "Loading…" : "Unavailable"}</option>{/if}
        {#each branches as branch (branch)}<option value={branch}>{branch}</option>{/each}
      </select>
    </label>
  {/if}
</div>

{#if branchProblem}
  <div class="branch-error"><p role="alert">{branchProblem}</p>
  <button class="btn" type="button" disabled={!connected || disabled || branchPending} onclick={() => void loadBranches()}>Retry</button></div>
{/if}

{#if searching}
  <Modal title="Search" onclose={() => searching = false}>
    <input type="search" aria-label="Search" id="code-repository-search" bind:this={searchInput} bind:value={query}
      maxlength="144" onkeydown={searchKeydown} />
    {#if searchPending}<p class="row-meta" role="status">Searching repositories…</p>
    {:else if searchProblem}<p role="alert">{searchProblem}</p>
    {:else if query.trim().length >= 3 && !query.trim().endsWith("/") && !suggestions.length}<p class="row-meta" role="status">No repositories match “{query.trim()}”.</p>{/if}
    {#if suggestions.length}
      <ul aria-label="Repository suggestions" class="suggestions" bind:this={searchResults}>
        {#each suggestions as entry, i (entry.name)}
          <li><button type="button" onclick={() => chooseResult(entry.name)} onkeydown={(event) => resultKeydown(event, i)}>{entry.name}</button></li>
        {/each}
      </ul>
    {/if}
  </Modal>
{/if}

<style>
  .repository-controls {
    display: grid;
    grid-template-columns: minmax(0, 1.25fr) calc(2 * var(--control-height) + var(--space-1)) minmax(0, 1fr);
    grid-template-rows: var(--control-height);
    align-items: center;
    gap: var(--space-2);
    padding-inline: var(--space-2);
    min-width: 0;
  }
  @container (max-width: 29rem) {
    .repository-controls {
      grid-template-columns: minmax(0, 1fr) calc(2 * var(--control-height) + var(--space-1));
      grid-template-rows: repeat(2, var(--control-height));
    }
    .branch-label { grid-column: 1; grid-row: 2; }
  }
  .branch-error { position: absolute; inset-block-start: 100%; inset-inline: var(--space-2); padding-top: var(--space-2); }
  .repo-label, .branch-label { display: flex; align-items: center; gap: var(--space-2); min-width: 0; color: var(--fg2); font-size: var(--text-control); }
  .repo-label select, .branch-label select { min-width: 0; width: 100%; }
  .repo-mode { display: flex; align-items: center; flex: none; gap: var(--space-1); }
  #code-repository-search { width: 100%; }
  .suggestions { list-style: none; max-height: 45dvh; overflow: auto; margin-top: var(--space-2); }
  .suggestions button { width: 100%; text-align: start; padding: var(--space-2); border-radius: var(--radius-sm); overflow-wrap: anywhere; }
  .suggestions button:hover, .suggestions button:focus-visible { background: var(--bg3); }
  [role="alert"] { color: var(--status-red); }
</style>
