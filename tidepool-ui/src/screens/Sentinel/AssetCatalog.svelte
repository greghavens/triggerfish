<script lang="ts">
  import { onMount } from "svelte";
  import { managementCall } from "../../lib/management.js";
  import { isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type Source = { caseId: string; label: string; assetId: string; assetType?: string; aliases?: string[]; organization?: { id: string; label: string } };
  type Page = { assets: { id: string; sources: Source[] }[]; totalAssets: number; unavailable: string[]; nextCursor: string | null };
  type Company = { organizationId: string; organizationName: string; ruleCount: number };
  let { t, allocateRequestId }: { t: (text: string) => string; allocateRequestId: () => number } = $props();
  const types = { "": "All asset types", root_domain: "Root domain", ip: "IP address", subdomain: "Subdomain", application: "Application", service: "Service", endpoint: "Endpoint" } as const;
  let assetType = $state<keyof typeof types>("");
  let alias = $state("");
  let organization = $state<Company>();
  let showCompanies = $state(false);
  let companies = $state<Company[]>();
  let companyError = $state("");
  let companyBusy = $state(false);
  let parent = $state<{ id: string; label: string; caseId: string }>();
  let page = $state<Page>();
  let filters = $state<Record<string, string | number>>({});
  let earlier = $state<(string | null)[]>([]);
  let cursor = $state<string | null>(null);
  let pending = $state<{ id: number; target: string | null; history: (string | null)[] }>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let error = $state("");

  function finish() { clearTimeout(timer); pending = undefined; }

  function read(target: string | null, history: (string | null)[]) {
    if (pending || !isConnected()) return;
    const id = allocateRequestId();
    pending = { id, target, history };
    error = "";
    send({ topic: "sentinel", type: "shared_inventory_catalog", requestId: id, filters: { ...filters, ...(target && { cursor: target }) } });
    timer = setTimeout(() => { finish(); error = t("The asset search timed out."); }, 15000);
  }

  function search() {
    if (pending) return;
    filters = { limit: 15, ...(assetType && { assetType }), ...(alias.trim() && { alias: alias.trim() }), ...(organization && { organizationId: organization.organizationId }), ...(parent && { parentId: parent.id, caseId: parent.caseId }) };
    page = undefined;
    read(null, []);
  }

  async function loadCompanies() {
    if (companyBusy) return;
    companyBusy = true;
    companyError = "";
    try {
      const all: Company[] = [];
      let next: string | null = null;
      do {
        const page: { companies: Company[]; nextCursor: string | null } = await managementCall("inventory", "list_companies", next ? { cursor: next } : {});
        all.push(...page.companies);
        if (next && next === page.nextCursor) throw new Error("Invalid company page.");
        next = page.nextCursor;
      } while (next);
      companies = all;
    } catch (cause) { companyError = cause instanceof Error ? cause.message : String(cause); }
    finally { companyBusy = false; }
  }

  function receive(event: Record<string, unknown>) {
    if (event.operation !== "asset_catalog" || !pending || event.requestId !== pending.id) return;
    const request = pending;
    finish();
    if (event.type === "sentinel_shared_inventory_catalog") {
      page = event.inventory as Page;
      cursor = request.target;
      earlier = request.history;
    } else error = typeof event.message === "string" ? event.message : t("The asset catalog is unavailable.");
  }

  onMount(() => {
    const disconnect = (event: Record<string, unknown>) => {
      if (event.type !== "ws_disconnected") return;
      finish(); page = undefined; companies = undefined;
    };
    onTopic("sentinel", receive);
    onTopic("shell", disconnect);
    return () => { finish(); offTopic("sentinel", receive); offTopic("shell", disconnect); };
  });
</script>

<details class="catalog" ontoggle={(event) => { if (event.currentTarget.open && !page && !pending) search(); }}>
  <summary>{t("Asset catalog")}</summary>
  <div class="filters" role="group" aria-label={t("Asset types")}>
    {#each Object.entries(types) as [value, label]}
      <button type="button" disabled={!!pending} aria-pressed={!showCompanies && assetType === value}
        onclick={() => { showCompanies = false; assetType = value as keyof typeof types; search(); }}>{t(label)}</button>
    {/each}
    <button type="button" aria-pressed={showCompanies} onclick={() => { showCompanies = true; if (!companies) void loadCompanies(); }}>{t("Companies")}</button>
  </div>
  {#if showCompanies}
    <button type="button" disabled={companyBusy} onclick={loadCompanies}>{t("Refresh companies")}</button>
    {#if companyError}<p role="alert">{companyError}</p>{/if}
    {#if companies}<ul>{#each companies as company (company.organizationId)}
      <li><button type="button" disabled={!!pending} onclick={() => { organization = company; parent = undefined; assetType = ""; alias = ""; showCompanies = false; search(); }}>{company.organizationName}</button> · {company.ruleCount} {t("rules")}</li>
    {:else}<li>{t("No companies configured")}</li>{/each}</ul>{/if}
  {:else}
    <form class="filters" onsubmit={(event) => { event.preventDefault(); search(); }}>
      <label>{t("Exact asset alias")} <input type="search" maxlength="256" bind:value={alias} /></label>
      <button type="submit" disabled={!!pending}>{t("Search")}</button>
      {#if organization}<button type="button" disabled={!!pending} onclick={() => { organization = undefined; search(); }}>{organization.organizationName} ×</button>{/if}
      {#if parent}<button type="button" disabled={!!pending} onclick={() => { parent = undefined; search(); }}>{parent.label} ×</button>{/if}
    </form>
    {#if pending}<p role="status">{t("Loading…")}</p>{/if}
    {#if error}<p role="alert">{error}</p>{/if}
    {#if page}
      <p>{page.totalAssets} {t("assets")}</p>
      {#each page.assets as asset (asset.id)}
        <details>
          <summary>{asset.sources[0]?.label ?? asset.id} · {asset.sources[0]?.assetType ? t(types[asset.sources[0].assetType as keyof typeof types] ?? asset.sources[0].assetType) : asset.id}</summary>
          <ul>{#each asset.sources as source (source.caseId + ":" + source.assetId)}
            <li>{source.caseId} · <code>{source.assetId}</code>{source.organization ? ` · ${source.organization.label}` : ""}
              {#if source.aliases?.length}<p>{source.aliases.join(", ")}</p>{/if}
              <button type="button" disabled={!!pending} onclick={() => { parent = { id: source.assetId, caseId: source.caseId, label: source.label }; assetType = ""; alias = ""; search(); }}>{t("Browse child assets")}</button>
            </li>
          {/each}</ul>
        </details>
      {:else}<p>{t("No matching assets.")}</p>{/each}
      {#if page.unavailable.length}<p>{t("Unavailable inventory sources")} · {page.unavailable.join(", ")}</p>{/if}
      {#if earlier.length}<button type="button" disabled={!!pending} onclick={() => read(earlier.at(-1) ?? null, earlier.slice(0, -1))}>{t("Previous page")}</button>{/if}
      {#if page.nextCursor}<button type="button" disabled={!!pending} onclick={() => read(page?.nextCursor ?? null, [...earlier, cursor])}>{t("Next page")}</button>{/if}
    {/if}
  {/if}
</details>

<style>
  .catalog { border-bottom: 1px solid var(--border); padding-bottom: .75rem; margin-bottom: .75rem; overflow-wrap: anywhere; }
  summary { cursor: pointer; color: var(--accent); }
  .filters { display: flex; flex-wrap: wrap; align-items: end; gap: .45rem; margin: .7rem 0; }
  label { display: grid; gap: .25rem; }
  input, button { padding: .4rem .6rem; }
  button[aria-pressed=true] { color: var(--accent); }
</style>
