<script lang="ts">
  import type { FindingEvidencePart } from "./finding_evidence_download.js";
  import type { SentinelGraph, SentinelNode } from "./types.js";
  import { sentinelWorkspaceText, type WorkspaceLanguage } from "./workspace_language.js";
  import { onMount } from "svelte";
  import { offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type PayloadPart = "headers" | "request" | "response";
  let { graph, onFocus, onDownload, onDownloadEvidence, downloadDisabled = false, language = "en", caseId = "main", revision }: {
    graph: SentinelGraph | null;
    onFocus: (id: string) => void;
    onDownload?: (findingId: string, trafficLinkId: string, payloadPart: PayloadPart) => void;
    onDownloadEvidence?: (findingId: string, payloadPart: FindingEvidencePart) => void;
    downloadDisabled?: boolean;
    language?: WorkspaceLanguage;
    caseId?: string;
    revision?: number;
  } = $props();

  const t = $derived(sentinelWorkspaceText(language));
  let filter = $state("");
  let protocol = $state<"all" | "http" | "dns">("all");
  let limit = $state(20);

  function collect(snapshot: SentinelGraph | null) {
    if (!snapshot) return [];
    const assets = new Map(snapshot.nodes.filter((node) => node.kind === "asset")
      .map((node) => [node.id, node]));
    const observed = new Map<string, SentinelNode[]>();
    for (const edge of snapshot.edges) {
      if (edge.relation !== "observed_on") continue;
      const asset = assets.get(edge.to);
      if (!asset) continue;
      const entries = observed.get(edge.from) ?? [];
      entries.push(asset);
      observed.set(edge.from, entries);
    }
    return snapshot.nodes.flatMap((node) => {
      if (node.kind !== "evidence") return [];
      const source = node.sourceId ?? node.id;
      const kind = source.startsWith("har:evidence:") ? "http"
        : source.startsWith("dns:evidence:") ? "dns"
        : null;
      if (!kind) return [];
      const timestamp = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/.exec(node.label)?.[0] ?? "";
      return [{ node, kind, timestamp, assets: observed.get(node.id) ?? [] }];
    }).sort((a, b) => b.timestamp.localeCompare(a.timestamp) || a.node.id.localeCompare(b.node.id));
  }

  const evidence = $derived(collect(graph));
  const matches = $derived(evidence.filter((item) => {
    if (protocol !== "all" && protocol !== item.kind) return false;
    const term = filter.trim().toLocaleLowerCase(language);
    return !term || [item.node, ...item.assets].some(({ label, id, sourceId }) =>
      [label, id, sourceId].some(value => value?.toLocaleLowerCase(language).includes(term)));
  }));

  let findingId = $state("");
  let trafficLinkId = $state("");
  let payloadPart = $state<FindingEvidencePart>("response");
  const canDownload = $derived(!downloadDisabled && payloadPart !== "request-response" &&
    /^worker-finding:[a-f0-9]{64}$/.test(findingId.trim()) &&
    /^finding-traffic-link:[a-f0-9]{64}$/.test(trafficLinkId.trim()));

  function resetPage() {
    limit = 20;
  }

  let liveStatus = $state<{ active: boolean; address?: string; exchangeCount: number }>();
  let liveStatusText = $state("");
  let livePending = $state<string>();
  let timer: ReturnType<typeof setTimeout>;
  function unavailable(message: string) {
    clearTimeout(timer);
    livePending = undefined;
    liveStatus = undefined;
    liveStatusText = message;
  }

  function receiveLive(message: Record<string, unknown>) {
    if (!livePending || message.sentinelTrafficCommand !== livePending) return;
    clearTimeout(timer);
    livePending = undefined;
    const text = String(message.type === "error" ? message.message : message.text);
    if (!text.startsWith("{")) {
      unavailable(text);
      return;
    }
    try {
      const status = JSON.parse(text).status;
      if (!status || typeof status.active !== "boolean" || !Number.isSafeInteger(status.exchangeCount) ||
          status.exchangeCount < 0 || (status.address !== undefined && typeof status.address !== "string")) throw Error();
      {
        liveStatus = status;
        liveStatusText = status.active
          ? `${status.address ?? ""} · ${status.exchangeCount ?? 0}`
          : t("Recorder stopped");
      }
    } catch {
      unavailable(t("The gateway returned an invalid recorder status."));
    }
  }

  function liveCommand(verb: "status" | "start" | "stop") {
    if (revision === undefined) return;
    const command = `/sentinel-traffic ${caseId} ${revision} ${verb}`;
    livePending = command;
    liveStatusText = t("Checking recorder");
    clearTimeout(timer);
    timer = setTimeout(() => unavailable(t("Recorder status timed out.")), 8000);
    send({ type: "message", content: command });
  }

  onMount(() => {
    onTopic("chat", receiveLive);
    if (revision !== undefined) liveCommand("status");
    function connection(message: Record<string, unknown>) {
      if (message.type === "ws_disconnected") unavailable(t("Disconnected"));
    }
    onTopic("shell", connection);
    return () => { clearTimeout(timer); offTopic("chat", receiveLive); offTopic("shell", connection); };
  });
</script>

<section class="traffic" aria-labelledby="traffic-heading">
  <header>
    <h2 id="traffic-heading">{t("Traffic evidence")}</h2>
    {#if evidence.length}<span>{t("Observations")} · {evidence.length}</span>{/if}
  </header>
  <div class="live-recorder">
    <p>
      {t("Live proxy")} · {liveStatus ? liveStatus.active ? t("Recording") : t("Stopped") : t("Unknown")}
      {#if liveStatus?.address} · <code>{liveStatus.address}</code>{/if}
      {#if liveStatus} · {liveStatus.exchangeCount} {t("captured exchanges")}{/if}
    </p>
    {#if revision !== undefined}
      <button type="button" disabled={!!livePending} onclick={() => liveCommand("start")}>
        {t("Start live recording")}
      </button>
      <button type="button" disabled={!!livePending} onclick={() => liveCommand("stop")}>
        {t("Stop live recording")}
      </button>
      <button type="button" disabled={!!livePending} onclick={() => liveCommand("status")}>
        {t("Refresh recorder status")}
      </button>
    {/if}
    {#if liveStatusText}<p role="status">{liveStatusText}</p>{/if}
  </div>
  {#if evidence.length}
    <div class="filters">
      <label>
        <span>{t("Search traffic")}</span>
        <input type="search" bind:value={filter} oninput={resetPage} />
      </label>
      <label>
        <span>{t("Protocol")}</span>
        <select bind:value={protocol} onchange={resetPage}>
          <option value="all">{t("All protocols")}</option>
          <option value="http">HTTP</option>
          <option value="dns">DNS</option>
        </select>
      </label>
    </div>
    {#if matches.length}
      <ul>
        {#each matches.slice(0, limit) as item (item.node.id)}
          <li>
            <button type="button" onclick={() => onFocus(item.node.id)}>
              {item.node.label}
            </button>
            {#if item.assets.length}
              <div class="assets">
                {#each item.assets as asset (asset.id)}
                  <button type="button" onclick={() => onFocus(asset.id)}>{asset.label}</button>
                {/each}
              </div>
            {/if}
          </li>
        {/each}
      </ul>
      {#if matches.length > limit}
        <button type="button" onclick={() => limit += 20}>{t("Show more observations")}</button>
      {/if}
    {:else}
      <p>{t("No traffic observations match these filters.")}</p>
    {/if}
  {:else}
    <p>{t("HTTP and DNS observations appear here when the case receives capture evidence.")}</p>
  {/if}
  {#if onDownload}
    <details>
      <summary>{t("Download retained traffic")}</summary>
      <div class="filters">
        <label>{t("Finding receipt ID")} <input bind:value={findingId} /></label>
        <label>{t("Traffic attachment ID")} <input bind:value={trafficLinkId} /></label>
        <label>{t("Payload part")}
          <select bind:value={payloadPart}>
            <option value="response">{t("Response body")}</option>
            <option value="request">{t("Request body")}</option>
            <option value="headers">{t("Headers")}</option>
            {#if onDownloadEvidence}<option value="request-response">{t("Request and response bodies")}</option>{/if}
          </select>
        </label>
        <button type="button" disabled={!canDownload}
          onclick={() => payloadPart !== "request-response" && onDownload?.(findingId.trim(), trafficLinkId.trim(), payloadPart)}>
          {t("Download retained traffic")}
        </button>
        {#if onDownloadEvidence}
          <button type="button" disabled={downloadDisabled || !/^worker-finding:[a-f0-9]{64}$/.test(findingId.trim())}
            onclick={() => onDownloadEvidence?.(findingId.trim(), payloadPart)}>
            {t("Finding ZIP with retained traffic")}
          </button>
        {/if}
      </div>
    </details>
  {/if}
</section>

<style>
  .traffic {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: 1rem;
    min-width: 0;
  }
  header, .filters, .assets {
    display: flex;
    flex-wrap: wrap;
    gap: .5rem 1rem;
  }
  header { align-items: baseline; justify-content: space-between; }
  h2 { font-size: var(--text-section); margin: 0; }
  label { display: grid; gap: .25rem; }
  .filters { margin: .75rem 0; }
  ul { padding: 0; list-style: none; margin: .5rem 0; }
  li { border-top: 1px solid var(--border); padding: .5rem 0; overflow-wrap: anywhere; }
  button { cursor: pointer; text-align: left; white-space: normal; }
  .assets { margin-top: .25rem; font-size: var(--text-meta); }
</style>
