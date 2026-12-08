<script lang="ts">
  import { onMount } from "svelte";
  import { getThinking } from "../../lib/stores/chat.svelte.js";
  import { getConnectionState, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";
  import { sentinelWorkspaceText, type WorkspaceLanguage } from "./workspace_language.js";

  interface AttackPolicy {
    readonly tiers: readonly string[];
    readonly note?: string;
  }
  interface Budget {
    readonly usedWindow: number;
    readonly usedRun: number;
    readonly remainingWindow: number;
    readonly remainingRun: number;
    readonly perWindow: number;
    readonly perRun: number;
  }
  interface EvidenceRecord {
    readonly id: string;
    readonly kind: string;
    readonly title: string;
    readonly summary: string;
    readonly createdAt: string;
    readonly sha256: string;
  }
  interface Listener {
    readonly id: string;
    readonly httpUrl?: string;
    readonly dnsName?: string;
    readonly active: boolean;
    readonly hitCount: number;
  }

  let { caseId, revision, language = "en", disabled = false }: {
    caseId: string;
    revision?: number;
    language?: WorkspaceLanguage;
    disabled?: boolean;
  } = $props();

  const t = $derived(sentinelWorkspaceText(language));
  const tiers = ["observe", "active-safe", "state-changing", "credential", "destructive"];

  let policy = $state<AttackPolicy>();
  let budget = $state<Budget>();
  let evidence = $state<EvidenceRecord[]>([]);
  let listeners = $state<Listener[]>([]);
  let body = $state<{ id: string; text?: string }>();
  let pending = $state<string>();
  let status = $state("");
  let loadedRevision: number | undefined;
  let timer: ReturnType<typeof setTimeout>;

  const unavailable = $derived(!revision || disabled || !!pending || getThinking() || getConnectionState() !== "connected");

  function finish() {
    clearTimeout(timer);
    pending = undefined;
  }

  function run(command: string) {
    if (unavailable) return;
    status = "";
    body = undefined;
    const requestId = crypto.randomUUID();
    pending = requestId;
    send({ type: "sentinel_attack", requestId, command });
    timer = setTimeout(() => {
      finish();
      status = t("No response received. You can retry this request.");
    }, 120000);
  }

  function refresh() {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} status`);
  }

  $effect(() => {
    if (revision !== undefined && revision !== loadedRevision) {
      loadedRevision = revision;
      refresh();
    }
  });

  function showBudget() {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} budget`);
  }

  function showEvidence() {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} evidence`);
  }

  function openEvidence(id: string) {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} evidence ${id}`);
  }

  function grant(value: string) {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} grant ${value}`);
  }

  function oast(verb: "status" | "start" | "stop", id?: string) {
    if (revision === undefined) return;
    run(`/sentinel-attack ${caseId} ${revision} oast ${verb}${id ? ` ${id}` : ""}`);
  }

  function receive(message: Record<string, unknown>) {
    if (!pending || message.requestId !== pending) return;
    finish();
    const text = String(message.type === "error" ? message.message : message.text);
    if (!text.startsWith("{")) {
      status = text;
      return;
    }
    try {
      const result = JSON.parse(text);
      if (result.body !== undefined) {
        body = { id: String(result.evidence?.id ?? ""), text: String(result.body ?? "") };
        return;
      }
      if (result.policy) {
        policy = result.policy;
      }
      if (result.budget) budget = result.budget;
      if (Array.isArray(result.evidence)) evidence = result.evidence;
      if (Array.isArray(result.listeners)) listeners = result.listeners;
      if (result.listener) {
        listeners = [
          ...listeners.filter((item) => item.id !== result.listener.id),
          { ...result.listener, active: true, hitCount: 0 },
        ];
      }
      if (typeof result.stopped === "boolean") {
        listeners = listeners.map((item) => ({
          ...item,
          active: item.active && !result.stopped,
        }));
      }
    } catch {
      status = t("The gateway returned an invalid attack response.");
    }
  }

  onMount(() => {
    const disconnected = (message: Record<string, unknown>) => {
      if (message.type === "ws_disconnected" && pending) {
        finish();
        status = t("Connection lost. You can retry this request.");
      }
    };
    onTopic("sentinel", receive);
    onTopic("shell", disconnected);
    return () => {
      finish();
      offTopic("sentinel", receive);
      offTopic("shell", disconnected);
    };
  });
</script>

<section class="attack-tools" aria-labelledby="attack-heading">
  <header>
    <h2 id="attack-heading">{t("Pentest and red team")}</h2>
    <button type="button" disabled={unavailable} onclick={refresh}>{t("Refresh")}</button>
  </header>

  {#if policy}
    <div class="tiers">
      {#each tiers as tier (tier)}
        <span class:enabled={policy.tiers.includes(tier)} class="tier">
          {tier}
        </span>
      {/each}
    </div>
    <div class="actions">
      <button type="button" disabled={unavailable} onclick={() => grant("observe,active-safe")}>
        {t("Safe testing only")}
      </button>
      <button type="button" disabled={unavailable} onclick={() => grant("observe,active-safe,state-changing")}>
        {t("Allow state changes")}
      </button>
      <button type="button" disabled={unavailable} onclick={() => grant("observe,active-safe,state-changing,credential")}>
        {t("Allow credential tests")}
      </button>
      <button type="button" disabled={unavailable} onclick={showBudget}>{t("Budget")}</button>
      <button type="button" disabled={unavailable} onclick={showEvidence}>{t("Evidence")}</button>
      <button type="button" disabled={unavailable} onclick={() => oast("status")}>{t("Callbacks")}</button>
      <button type="button" disabled={unavailable} onclick={() => oast("start")}>{t("Start callback")}</button>
    </div>
  {/if}

  {#if budget}
    <p class="budget">
      {t("Window")}: {budget.usedWindow}/{budget.perWindow}
      · {t("Run")}: {budget.usedRun}/{budget.perRun}
    </p>
  {/if}

  {#if listeners.length}
    <ul class="listeners">
      {#each listeners as listener (listener.id)}
        <li>
          <code>{listener.httpUrl ?? listener.dnsName ?? listener.id}</code>
          <span>{listener.active ? t("active") : t("stopped")} · {listener.hitCount} {t("hits")}</span>
          {#if listener.active}
            <button type="button" disabled={unavailable} onclick={() => oast("stop", listener.id)}>{t("Stop")}</button>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if evidence.length}
    <ul class="evidence">
      {#each evidence as record (record.id)}
        <li>
          <span class="kind">{record.kind}</span>
          <strong>{record.title}</strong>
          <p>{record.summary}</p>
          <button type="button" disabled={unavailable} onclick={() => openEvidence(record.id)}>{t("Open")}</button>
        </li>
      {/each}
    </ul>
  {/if}

  {#if body}
    <div class="body">
      <code>{body.id}</code>
      <pre>{body.text}</pre>
    </div>
  {/if}

  {#if pending}<p role="status">{t("Checking active testing")}</p>{/if}
  {#if status}<p role="status">{status}</p>{/if}
</section>

<style>
  .attack-tools { margin-block: 0.75rem; overflow-wrap: anywhere; }
  header { display: flex; align-items: center; justify-content: space-between; gap: 0.5rem; }
  h2 { font-size: var(--text-section); margin: 0; }
  .tiers, .actions { display: flex; flex-wrap: wrap; gap: 0.4rem; margin-block: 0.5rem; }
  .tier {
    border: 1px solid var(--border);
    border-radius: var(--radius-lg);
    padding: var(--space-1) var(--space-2);
    opacity: 0.55;
    font-size: var(--text-meta);
  }
  .tier.enabled { opacity: 1; border-color: var(--accent); }
  .budget { font-variant-numeric: tabular-nums; }
  ul { list-style: none; padding: 0; margin: 0.5rem 0; display: grid; gap: 0.5rem; }
  li {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: var(--space-2);
  }
  .kind {
    font-size: var(--text-meta);
    text-transform: uppercase;
    opacity: 0.7;
    margin-inline-end: var(--space-2);
  }
  .evidence p { margin: 0.25rem 0; }
  pre { max-height: 18rem; overflow: auto; white-space: pre-wrap; }
  button { cursor: pointer; }
  button:disabled { cursor: default; }
</style>
