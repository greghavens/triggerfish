<script lang="ts">
  import { managementCall } from "../../lib/management.js";

  type Archive = { archiveId: string; identity: { id: string; runId: string; revision?: number }; status: string; updatedAt: string; latestRestore?: { status: string } };
  type Page = { archives: Archive[]; nextCursor: string | null };
  let { t }: { t: (text: string) => string } = $props();
  let query = $state("");
  let status = $state("");
  let restore = $state("");
  let filters = $state<Record<string, string>>({});
  let page = $state<Page>();
  let cursor = $state<string | null>(null);
  let earlier = $state<(string | null)[]>([]);
  let busy = $state(false);
  let error = $state("");

  async function read(target: string | null, history: (string | null)[]) {
    if (busy) return;
    busy = true;
    error = "";
    try {
      page = await managementCall<Page>("archives", "archive_catalog", { ...filters, limit: 10, ...(target && { cursor: target }) });
      cursor = target;
      earlier = history;
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
    } finally {
      busy = false;
    }
  }

  function search() {
    if (busy) return;
    filters = { ...(query.trim() && { query: query.trim() }), ...(status && { archiveStatus: status }), ...(restore && { restoreStatus: restore }) };
    page = undefined;
    void read(null, []);
  }
</script>

<details class="archives" ontoggle={(event) => { if (event.currentTarget.open && !page && !busy) search(); }}>
  <summary>{t("Archived assessments")}</summary>
  <form class="filters" onsubmit={(event) => { event.preventDefault(); search(); }}>
    <label>{t("Case, run, or archive ID")} <input type="search" maxlength="128" bind:value={query} /></label>
    <label>{t("Archive status")}
      <select bind:value={status}><option value="">{t("Any")}</option>
        {#each ["pending", "succeeded", "failed"] as value}<option {value}>{t(value)}</option>{/each}
      </select>
    </label>
    <label>{t("Restore status")}
      <select bind:value={restore}><option value="">{t("Any")}</option>
        {#each ["pending", "succeeded", "failed"] as value}<option {value}>{t(value)}</option>{/each}
      </select>
    </label>
    <button type="submit" disabled={busy}>{t("Search")}</button>
  </form>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if busy}<p role="status">{t("Loading…")}</p>{/if}
  {#if page}
    <ul>
      {#each page.archives as item (item.archiveId)}
        <li><strong>{item.identity.id}</strong> · {t(item.status)} · {t("Revision")} {item.identity.revision ?? "—"}
          <p>{t("Run")} <code>{item.identity.runId}</code> · {t("Archive ID")} <code>{item.archiveId}</code></p>
          <p>{t("Updated")} <time datetime={item.updatedAt}>{new Date(item.updatedAt).toLocaleString()}</time>{item.latestRestore ? ` · ${t("Restore status")} ${t(item.latestRestore.status)}` : ""}</p>
        </li>
      {:else}
        <li>{t("No matching archived assessments")}</li>
      {/each}
    </ul>
    {#if earlier.length}<button type="button" disabled={busy} onclick={() => read(earlier.at(-1) ?? null, earlier.slice(0, -1))}>{t("Previous page")}</button>{/if}
    {#if page.nextCursor}<button type="button" disabled={busy} onclick={() => read(page?.nextCursor ?? null, [...earlier, cursor])}>{t("Next page")}</button>{/if}
  {/if}
</details>

<style>
  .archives { margin-top: 1rem; border-top: 1px solid var(--border); padding-top: .75rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; color: var(--accent); }
  .filters { display: flex; flex-wrap: wrap; align-items: end; gap: .75rem; margin-top: .75rem; }
  label { display: grid; gap: .25rem; }
  input, select, button { padding: .35rem .55rem; }
</style>
