<script lang="ts">
  import { managementCall } from "../../lib/management.js";
  type Category = { id: string; title: string; version: number };
  type Run = { ref: { id: string; revision?: number }; label: string; status: string; category?: Category; details?: { runId?: string; goal?: string; description?: string } };
  let { t, openCase }: { t: (text: string) => string; openCase: (id: string) => void } = $props();
  let runs = $state<Run[]>();
  let query = $state("");
  let category = $state("");
  let status = $state("");
  let busy = $state(false);
  let error = $state("");
  let categories = $state<Category[]>([]);
  let categoryTitle = $state("");
  let editCategory = $state("");
  let targetCase = $state("");
  let targetCategory = $state("");
  let notice = $state("");
  const editing = $derived(categories.find(({ id }) => id === editCategory));
  const target = $derived(runs?.find(({ ref }) => ref.id === targetCase));
  const statuses = $derived([...new Set((runs ?? []).map((run) => run.status))].sort());
  const matching = $derived((runs ?? []).filter((run) =>
    (!status || run.status === status) &&
    (!category || (run.category?.id ?? "uncategorized") === category) &&
    [run.ref.id, run.label, run.category?.title, run.details?.goal, run.details?.description].some((field) => field?.toLowerCase().includes(query.trim().toLowerCase()))
  ));

  async function readCatalog() {
    const all = new Map<string, Run>();
    let offset = 0;
    while (true) {
      const page = await managementCall<{ runs: Run[]; nextOffset: number | null }>("cases", "list", { offset });
      for (const run of page.runs) all.set(run.ref.id, run);
      if (page.nextOffset === null) break;
      if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error("Invalid case catalog page.");
      offset = page.nextOffset;
    }
    runs = [...all.values()];
    const allCategories: Category[] = [];
    offset = 0;
    while (true) {
      const page = await managementCall<{ categories: Category[]; nextOffset: number | null }>("cases", "run_categories", { offset });
      allCategories.push(...page.categories);
      if (page.nextOffset === null) break;
      if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset) throw new Error("Invalid category page.");
      offset = page.nextOffset;
    }
    categories = allCategories;
  }

  async function act(execute: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try { await execute(); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; }
  }

  function categoryChange(action: string, fields: Record<string, unknown>) {
    void act(async () => {
      const requestId = crypto.randomUUID();
      await managementCall("cases", action, { ...fields, requestId });
      await readCatalog();
      if (!categories.some(({ id }) => id === category)) category = "";
      if (!categories.some(({ id }) => id === editCategory)) editCategory = "";
      notice = t("Category updated.");
    });
  }

  function saveCategory() {
    const title = categoryTitle.trim();
    if (!title) return;
    const selected = editing;
    categoryChange(selected ? "rename_run_category" : "create_run_category", {
      title, ...(selected && { categoryId: selected.id, expectedVersion: selected.version }),
    });
  }

  function assign() {
    if (!target || target.ref.revision === undefined || !target.details?.runId) return;
    const selected = categories.find(({ id }) => id === targetCategory);
    categoryChange(selected ? "categorize_runs" : "clear_run_categories", {
      runTargets: [{ kind: "sentinel", ...target.ref, runId: target.details.runId }],
      ...(selected && { categoryId: selected.id, expectedVersion: selected.version }),
    });
  }
</script>

<details class="catalog" ontoggle={(event) => { if (event.currentTarget.open && !runs && !busy) void act(readCatalog); }}>
  <summary>{t("Saved assessment catalog")}</summary>
  <div class="filters">
    <label>{t("Find assessments")} <input type="search" bind:value={query} /></label>
    <label>{t("Category")} <select bind:value={category}>
      <option value="">{t("Any")}</option><option value="uncategorized">{t("Uncategorized")}</option>
      {#each categories as { id, title } (id)}<option value={id}>{title}</option>{/each}
    </select></label>
    <label>{t("Case status")} <select bind:value={status}>
      <option value="">{t("Any")}</option>{#each statuses as value}<option {value}>{t(value)}</option>{/each}
    </select></label>
    <button type="button" disabled={busy} onclick={() => act(readCatalog)}>{t("Refresh assessments")}</button>
  </div>
  {#if runs}
    <details>
      <summary>{t("Manage categories")}</summary>
      <form class="filters" onsubmit={(event) => { event.preventDefault(); saveCategory(); }}>
        <label>{t("Category to edit")} <select value={editCategory} onchange={(event) => { editCategory = event.currentTarget.value; categoryTitle = categories.find(({ id }) => id === editCategory)?.title ?? ""; }}>
          <option value="">{t("New category")}</option>{#each categories as { id, title } (id)}<option value={id}>{title}</option>{/each}
        </select></label>
        <label>{t("Category name")} <input maxlength="80" required bind:value={categoryTitle} /></label>
        <button type="submit" disabled={busy}>{t("Save category")}</button>
        {#if editing}
          {@const selected = editing}
          <button type="button" disabled={busy} onclick={() => categoryChange("delete_run_category", { categoryId: selected.id, expectedVersion: selected.version })}>{t("Delete category")}</button>
        {/if}
      </form>
      <form class="filters" onsubmit={(event) => { event.preventDefault(); assign(); }}>
        <label>{t("Assessment to categorize")} <select bind:value={targetCase}>
          <option value="">{t("Choose assessment")}</option>
          {#each runs.filter((run) => run.details?.runId) as run (run.ref.id)}<option value={run.ref.id}>{run.ref.id}</option>{/each}
        </select></label>
        <label>{t("Assign category")} <select bind:value={targetCategory}>
          <option value="">{t("Uncategorized")}</option>{#each categories as { id, title } (id)}<option value={id}>{title}</option>{/each}
        </select></label>
        <button type="submit" disabled={busy || !target}>{t("Save assignment")}</button>
      </form>
    </details>
  {/if}
  {#if busy}<p role="status">{t("Loading…")}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if runs}
    <ul>
      {#each matching as run (run.ref.id)}
        <li><button type="button" onclick={() => openCase(run.ref.id)}>{run.label || run.ref.id}</button> · {run.ref.id} · {t(run.status)}{run.category ? ` · ${run.category.title}` : ""}
          {#if run.details?.goal}<p>{run.details.goal}</p>{/if}
          {#if run.details?.description}<p>{run.details.description}</p>{/if}
        </li>
      {:else}<li>{t("No matching assessments")}</li>{/each}
    </ul>
  {/if}
</details>

<style>
  .catalog { margin-top: 1rem; border-top: 1px solid var(--border); padding-top: .75rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; color: var(--accent); }
  .filters { display: flex; flex-wrap: wrap; align-items: end; gap: .75rem; margin-top: .75rem; }
  label { display: grid; gap: .25rem; }
  input, select, button { padding: .35rem .55rem; }
</style>
