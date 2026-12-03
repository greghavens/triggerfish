<script lang="ts">
  import { onMount } from "svelte";
  import { getConnectionState, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type Scope = { id: string; revision: number; offset?: number; cursor?: string };
  type Match = { id: string; digest: string; snippet: string };
  type Group = {
    caseId: string;
    revision: number;
    total?: number;
    matches: Match[];
    nextOffset?: number | null;
    nextCursor?: string | null;
  };
  type Detail = { id: string; digest: string; record: Record<string, unknown> };
  type Pending = { id: number; scopes: Scope[]; digest?: string; history?: Scope[] };
  type TrafficFilters = { method?: string; status?: number; statusClass?: number; minResponseBytes?: number; maxResponseBytes?: number; urlContains?: string; bodyContains?: string; headerContains?: string };
  const kinds = {
    finding: "Findings", fact: "Graph facts", traffic: "Traffic metadata",
    trace: "Worker traces", output: "Worker output",
  } as const;
  const methods = ["GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH", "OTHER"];

  let { caseId, revision, cases, t, allocateRequestId }: {
    caseId: string;
    revision: number;
    cases: string[];
    t: (text: string) => string;
    allocateRequestId: () => number;
  } = $props();

  let query = $state("");
  let evidenceKind = $state<keyof typeof kinds>("finding");
  let trafficMethod = $state("");
  let trafficStatus = $state<number | null>(null);
  let trafficStatusClass = $state<number>();
  let minResponseBytes = $state<number | null>(null);
  let maxResponseBytes = $state<number | null>(null);
  let trafficRoute = $state("");
  let trafficBody = $state("");
  let trafficHeader = $state("");
  let extraScopes = $state<Scope[]>([]);
  let additionalCase = $state<string>();
  let additionalRevision = $state<number>();
  let result = $state<{
    query: string;
    evidenceKind: keyof typeof kinds;
    groups: Group[];
    scopes: Scope[];
    trafficFilters?: TrafficFilters;
  }>();
  let detail = $state<Detail>();
  let pageHistory = $state<Record<string, Scope[]>>({});
  let pending = $state<Pending>();
  let error = $state("");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = 3;
  const online = $derived(getConnectionState() === "connected");
  const availableCases = $derived([...new Set([caseId, ...cases])]);
  const scopeKey = (id: string, revision: number) => `${id}:${revision}`;

  function finish() {
    clearTimeout(timer);
    pending = undefined;
  }

  function addScope() {
    const id = additionalCase ?? caseId;
    if (!additionalRevision || !Number.isSafeInteger(additionalRevision) ||
      additionalRevision < 1 || extraScopes.length >= 3 ||
      [...extraScopes, { id: caseId, revision }].some((scope) =>
        scope.id === id && scope.revision === additionalRevision
      )) return;
    extraScopes = [...extraScopes, { id, revision: additionalRevision }];
    additionalRevision = undefined;
  }

  function run(scopes: Scope[], options: { digest?: string; offset?: number; history?: Scope[] } = {}) {
    if (!online || pending || !result) return;
    const { digest, offset, history } = options;
    error = "";
    if (detail?.digest !== digest) detail = undefined;
    const requestId = allocateRequestId();
    pending = { id: requestId, scopes, digest, history };
    send({
      topic: "sentinel",
      type: digest ? "case_evidence_detail" : "search_case_evidence",
      requestId, caseId, revision, scopes, limit,
      query: result.query,
      evidenceKind: result.evidenceKind,
      ...(result.trafficFilters && { trafficFilters: result.trafficFilters }),
      ...(digest && { digest }),
      ...(offset !== undefined && { offset }),
    });
    timer = setTimeout(() => {
      finish();
      error = t("The evidence request timed out. Try again.");
    }, 20000);
  }

  function search(event: SubmitEvent) {
    event.preventDefault();
    if (!online || pending) return;
    if (evidenceKind === "traffic" && minResponseBytes !== null && maxResponseBytes !== null && minResponseBytes > maxResponseBytes) {
      error = t("The minimum response size must not exceed the maximum.");
      return;
    }
    const scopes = [{ id: caseId, revision }, ...extraScopes.map((scope) => ({ ...scope }))];
    pageHistory = {};
    const trafficFilters = evidenceKind === "traffic" ? {
      ...(trafficMethod && { method: trafficMethod }),
      ...(trafficStatus !== null && { status: trafficStatus }),
      ...(trafficStatusClass !== undefined && { statusClass: trafficStatusClass }),
      ...(minResponseBytes !== null && { minResponseBytes }),
      ...(maxResponseBytes !== null && { maxResponseBytes }),
      ...(trafficRoute.trim() && { urlContains: trafficRoute.trim() }),
      ...(trafficBody.trim() && { bodyContains: trafficBody.trim() }),
      ...(trafficHeader.trim() && { headerContains: trafficHeader.trim() }),
    } : undefined;
    result = { query: query.trim(), evidenceKind, scopes, trafficFilters, groups: [] };
    run(scopes);
  }

  function next(group: Group) {
    const currentScope = findScope(group);
    if (!currentScope) return;
    const scope: Scope = { id: group.caseId, revision: group.revision };
    if (group.nextCursor) scope.cursor = group.nextCursor;
    else if (group.nextOffset != null) scope.offset = group.nextOffset;
    else return;
    const prior = pageHistory[scopeKey(group.caseId, group.revision)] ?? [];
    run([scope], { history: [...prior, currentScope] });
  }

  function previous(group: Group) {
    const history = pageHistory[scopeKey(group.caseId, group.revision)] ?? [];
    const scope = history.at(-1);
    if (scope) run([scope], { history: history.slice(0, -1) });
  }

  function findScope(group: Group) {
    return result?.scopes.find(({ id, revision }) =>
      id === group.caseId && revision === group.revision
    );
  }

  function open(group: Group, match: Pick<Match, "digest">, offset?: number) {
    const scope = findScope(group);
    if (scope) run([scope], { digest: match.digest, offset });
  }

  function readMore(offset: number) {
    if (!detail) return;
    const group = result?.groups.find(({ matches }) => matches.some(({ digest }) => digest === detail?.digest));
    if (group) open(group, detail, offset);
  }

  function receive(message: Record<string, unknown>) {
    if (message.operation !== "case_evidence" || !pending || pending.id !== message.requestId || !result) return;
    const request = pending;
    finish();
    if (message.type === "error") {
      error = typeof message.message === "string" ? t(message.message) : t("The selected case evidence is unavailable.");
      return;
    }
    const payload = message.result as { groups?: Group[]; match?: Detail } | undefined;
    if (request.digest && payload?.match?.digest === request.digest) {
      detail = payload.match;
    } else if (!request.digest && Array.isArray(payload?.groups)) {
      const incoming = payload.groups;
      const received = new Map(incoming.map((group) => [scopeKey(group.caseId, group.revision), group]));
      const existing = new Map(result.groups.map((group) => [scopeKey(group.caseId, group.revision), group]));
      const scope = request.scopes[0];
      if (scope && request.history) pageHistory[scopeKey(scope.id, scope.revision)] = request.history;
      result = {
        ...result,
        scopes: [...result.scopes.filter(({ id, revision }) => !received.has(scopeKey(id, revision))), ...request.scopes],
        groups: [
          ...result.groups.map((group) => received.get(scopeKey(group.caseId, group.revision)) ?? group),
          ...incoming.filter((group) => !existing.has(scopeKey(group.caseId, group.revision))),
        ],
      };
    } else {
      error = t("The gateway returned an invalid evidence response.");
    }
  }

  onMount(() => {
    const disconnect = (message: Record<string, unknown>) => {
      if (message.type !== "ws_disconnected") return;
      finish();
      result = undefined;
      detail = undefined;
      error = t("Connection lost. Reconnect to search case evidence.");
    };
    onTopic("sentinel", receive);
    onTopic("shell", disconnect);
    return () => {
      finish();
      offTopic("sentinel", receive);
      offTopic("shell", disconnect);
    };
  });
</script>

<details class="evidence-search">
  <summary>{t("Search case evidence")}</summary>
  <form onsubmit={search}>
    <p>{caseId} · {t("Revision")} {revision}</p>
    <div class="fields">
      <label>{t("Evidence type")}
        <select bind:value={evidenceKind}>
          {#each Object.entries(kinds) as [value, label]}<option {value}>{t(label)}</option>{/each}
        </select>
      </label>
      <label>{t("Search text")}
        <input type="search" bind:value={query} maxlength="128" />
      </label>
    </div>
    {#if evidenceKind === "traffic"}
      <details class="additional">
        <summary>{t("Traffic filters")}</summary>
        <p>{t("Route, body, and header filters search reviewed content saved with the case.")}</p>
        <div class="fields">
          <label>{t("HTTP method")}
            <select bind:value={trafficMethod}>
              <option value="">{t("Any method")}</option>
              {#each methods as method}<option value={method}>{method}</option>{/each}
            </select>
          </label>
          <label>{t("HTTP status")}<input type="number" min="100" max="599" step="1" bind:value={trafficStatus} /></label>
          <label>{t("HTTP status class")}
            <select bind:value={trafficStatusClass}>
              <option value={undefined}>{t("Any")}</option>
              {#each [1, 2, 3, 4, 5] as statusClass}<option value={statusClass}>{statusClass}xx</option>{/each}
            </select>
          </label>
          <label>{t("Minimum response bytes")}<input type="number" min="0" max="9007199254740991" step="1" bind:value={minResponseBytes} /></label>
          <label>{t("Maximum response bytes")}<input type="number" min="0" max="9007199254740991" step="1" bind:value={maxResponseBytes} /></label>
          <label>{t("Route contains")}<input bind:value={trafficRoute} maxlength="128" /></label>
          <label>{t("Body contains")}<input bind:value={trafficBody} maxlength="128" /></label>
          <label>{t("Header contains")}<input bind:value={trafficHeader} maxlength="128" /></label>
        </div>
      </details>
    {/if}
    <div class="additional">
      <button type="submit" disabled={!online || !!pending}>{t("Search")}</button>
    </div>
  </form>
  <details class="additional">
    <summary>{t("Include another revision")}</summary>
    <p>{t("Use a revision of this case or an approved linked case.")}</p>
    <div class="fields">
      <label>{t("Case")}
        <select value={additionalCase ?? caseId} onchange={(event) => additionalCase = event.currentTarget.value}>
          {#each availableCases as id}<option value={id}>{id}</option>{/each}
        </select>
      </label>
      <label>{t("Revision")}<input type="number" min="1" step="1" bind:value={additionalRevision} /></label>
      <button type="button" disabled={!!pending || !additionalRevision || extraScopes.length >= 3} onclick={addScope}>{t("Add revision")}</button>
    </div>
    {#each extraScopes as scope (scope.id + ":" + scope.revision)}
      <p>{scope.id} · {t("Revision")} {scope.revision}
        <button type="button" disabled={!!pending} onclick={() => extraScopes = extraScopes.filter((row) => row !== scope)}>{t("Remove")}</button>
      </p>
    {/each}
  </details>

  {#if pending}<p role="status">{t("Loading case evidence…")}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#each result?.groups ?? [] as group (group.caseId + ":" + group.revision)}
    <section aria-label={`${group.caseId} ${t("Revision")} ${group.revision}`}>
      <h3>{group.caseId} · {t("Revision")} {group.revision}</h3>
      {#if group.total !== undefined}<p>{t("Matches")} · {group.total}</p>{/if}
      {#each group.matches as match (match.digest)}
        <p><button type="button" disabled={!online || !!pending} onclick={() => open(group, match)}>
          {match.snippet || match.id}
        </button></p>
      {:else}
        <p>{t("No evidence matched this search.")}</p>
      {/each}
      {#if pageHistory[scopeKey(group.caseId, group.revision)]?.length}
        <button type="button" disabled={!online || !!pending} onclick={() => previous(group)}>{t("Previous page")}</button>
      {/if}
      {#if group.nextCursor || group.nextOffset != null}
        <button type="button" disabled={!online || !!pending} onclick={() => next(group)}>{t("Next page")}</button>
      {/if}
    </section>
  {/each}

  {#if detail}
    <section aria-label={t("Evidence detail")}>
      <h3>{t("Evidence detail")}</h3>
      <p><code>{detail.id}</code></p>
      <pre>{JSON.stringify(detail.record, null, 2)}</pre>
      {#if typeof detail.record.nextOffset === "number"}
        {@const nextOffset = detail.record.nextOffset}
        <button type="button" disabled={!online || !!pending} onclick={() => readMore(nextOffset)}>{t("Read more worker output")}</button>
      {/if}
      <button type="button" onclick={() => detail = undefined}>{t("Close detail")}</button>
    </section>
  {/if}
</details>

<style>
  .evidence-search { border-top: 1px solid var(--border); padding-block: .65rem; overflow-wrap: anywhere; }
  summary { color: var(--accent); font-weight: 600; cursor: pointer; }
  .fields { display: flex; flex-wrap: wrap; align-items: end; gap: .55rem; }
  label { display: grid; gap: .25rem; }
  input, select, button { padding: .35rem .55rem; }
  .additional, section { margin-top: .7rem; }
  pre { max-height: 22rem; white-space: pre-wrap; overflow: auto; }
</style>
