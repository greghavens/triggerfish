<script lang="ts">
  import { onMount } from "svelte";
  import { recentModelReferences, rememberRecentModel } from "../../lib/model_recents.js";
  import { offTopic, onTopic, send, isConnected } from "../../lib/stores/websocket.svelte.js";
  import StatusDot from "../../lib/components/StatusDot.svelte";

  type Model = {
    provider: string; model: string; default: boolean; contextWindow?: number;
    variants?: string[]; accountSignIn?: boolean | "chatgpt"; discovery?: boolean;
    lastCall?: { outcome: string; at: number; elapsedMs: number; status?: number };
    usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number; reasoningTokens?: number; reportedCostUsd?: number }[];
  };
  let { choose, chooseAgent, agentsOnly = false, allowed, activeReference, chooseDisabled = false }: {
    choose?: (reference: string) => void;
    chooseAgent?: (reference: string) => void;
    agentsOnly?: boolean;
    /** When set, only these references (`provider/model` or `provider/model#variant`) are offered; an empty list offers none. */
    allowed?: readonly string[];
    /** When supplied, the scoped model instead of the gateway's default. */
    activeReference?: string;
    /** Disables only the choose action; details and management stay available. */
    chooseDisabled?: boolean;
  } = $props();
  let models = $state<Model[]>([]);
  let agents = $state<{ id: string; name: string }[]>([]);
  let agent = $state("off");
  let query = $state("");
  let provider = $state("");
  let favoritesOnly = $state(false);
  let favorites = $state<string[]>([]);
  let recents = $state<string[]>([]);
  let selected = $state("");
  let variant = $state("");
  let key = $state("");
  let busy = $state("");
  let notice = $state("");
  let error = $state("");
  let device = $state<{ url: string; code: string }>();
  let authLink = $state("");
  let account = $state("");
  let discovered = $state<{ id: string; label: string }[]>([]);
  let pendingId = 0;

  function ref(model: Model) { return model.model ? `${model.provider}/${model.model}` : model.provider; }
  function permits(reference: string) { return !allowed || allowed.includes(reference); }
  function offered(model: Model) {
    const id = ref(model);
    return !allowed || allowed.some((value) => value === id || value.startsWith(id + "#"));
  }
  function variantsOf(model: Model): string[] {
    if (!allowed) return model.variants ?? [];
    const prefix = ref(model) + "#";
    return allowed.filter((value) => value.startsWith(prefix)).map((value) => value.slice(prefix.length));
  }
  const listed = $derived(models.filter(offered));
  const providers = $derived([...new Set(listed.map((model) => model.provider))].sort());
  const search = $derived(query.trim().toLowerCase());
  const shown = $derived(listed.filter((model) =>
    (!provider || model.provider === provider) && (!favoritesOnly || favorites.includes(ref(model))) &&
    ref(model).toLowerCase().includes(query.trim().toLowerCase())
  ).sort((a, b) =>
    Number(favorites.includes(ref(b))) - Number(favorites.includes(ref(a))) ||
    (recents.indexOf(ref(a)) + 1 || 999) - (recents.indexOf(ref(b)) + 1 || 999) ||
    ref(a).localeCompare(ref(b))
  ));
  const options = $derived(listed.filter((model) => !provider || model.provider === provider)
    .flatMap((model) => {
      const id = ref(model);
      return [
        ...(permits(id) ? [{ reference: id, outcome: model.lastCall?.outcome, current: model.default }] : []),
        ...variantsOf(model).map((variant) => ({
          reference: id + "#" + variant,
          outcome: undefined,
          current: false,
        })),
      ];
    }).filter(({ reference }) => reference.toLowerCase().includes(search))
    .sort((a, b) => a.reference.localeCompare(b.reference)));
  const chosen = $derived(listed.find((model) => ref(model) === selected));
  const chosenVariants = $derived(chosen ? variantsOf(chosen) : []);
  const callStatus = {
    success: { color: "green", label: "Last call succeeded" },
    failed: { color: "red", label: "Last call failed" },
    cancelled: { color: "gray", label: "Last call cancelled" },
    unknown: { color: "gray", label: "No calls recorded" },
  } as const;

  function statusFor(outcome?: string) {
    if (outcome === "success" || outcome === "failed" || outcome === "cancelled") return callStatus[outcome];
    return callStatus.unknown;
  }
  function sum(field: "cachedInputTokens" | "reasoningTokens" | "reportedCostUsd") {
    const records = chosen?.usage.map((value) => value[field]).filter((value): value is number => typeof value === "number");
    return records?.length ? records.reduce((total, value) => total + value, 0) : undefined;
  }
  const cached = $derived(sum("cachedInputTokens"));
  const reasoning = $derived(sum("reasoningTokens"));
  const reported = $derived(sum("reportedCostUsd"));

  function request(action: string, options: Record<string, unknown> = {}) {
    if (!isConnected()) { error = "Gateway disconnected."; return; }
    if (busy && action !== "cancel") return;
    if (action !== "cancel") {
      pendingId = crypto.getRandomValues(new Uint32Array(1))[0];
      busy = action; error = ""; notice = ""; device = undefined; authLink = "";
    }
    send({ topic: "models", action, requestId: pendingId, ...options });
  }
  function pick(model: Model) {
    selected = ref(model);
    variant = permits(selected) ? "" : variantsOf(model)[0] ?? "";
    discovered = [];
    account = "";
    key = "";
    recents = rememberRecentModel(selected);
    if (!choose && model.accountSignIn === "chatgpt") request("account_status", { provider: model.provider });
  }
  function favorite(model: Model) {
    const id = ref(model);
    favorites = favorites.includes(id) ? favorites.filter((value) => value !== id) : [...favorites, id];
    localStorage.setItem("triggerfish.modelFavorites", JSON.stringify(favorites));
  }
  function getPreference(key: string): string[] {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  }
  function receive(event: Record<string, unknown>) {
    if (event.requestId !== pendingId) return;
    if (event.type === "device_code") {
      device = { url: String(event.verificationUrl), code: String(event.userCode) };
      return;
    }
    if (event.type === "sign_in_link") { authLink = String(event.url); return; }
    const completed = busy;
    busy = "";
    device = undefined;
    authLink = "";
    if (event.type === "list_result") {
      models = (event.models as Model[]) ?? [];
      agents = (event.agents as { id: string; name: string }[]) ?? [];
      if (completed === "reload") notice = "Model configuration reloaded.";
      if (completed === "disconnect") { notice = "Provider disconnected."; selected = ""; }
      if (completed === "rotate") notice = "New credential verified and saved.";
      if (completed === "add_model") notice = "Model added to configuration.";
    }
    if (event.type === "probe_result") {
      const updated = event.model as Model;
      models = models.map((model) => ref(model) === ref(updated) ? updated : model);
      notice = "The model answered the probe.";
    }
    if (event.type === "probe_cancelled") notice = "Probe cancelled.";
    if (event.type === "sign_in_result") { notice = "Provider account connected."; account = String(event.email ?? "Connected"); }
    if (event.type === "sign_out_result") {
      account = "";
      notice = event.revoked === false ? "Local credentials removed. Remote revocation could not be confirmed." : "Stored account credentials removed.";
    }
    if (event.type === "account_status") account = event.connected ? String(event.email ?? "Connected") : "";
    if (event.type === "discover_result") {
      discovered = event.models as { id: string; label: string }[];
      notice = discovered.length ? "" : "The provider returned no model IDs.";
    }
    if (event.type === "error") error = String(event.message);
  }
  onMount(() => {
    if (!choose && !agentsOnly) {
      favorites = getPreference("triggerfish.modelFavorites");
      recents = recentModelReferences();
    }
    const socket = (event: Record<string, unknown>) => {
      if (event.type === "ws_connected") request("list");
      if (event.type === "ws_disconnected") { busy = ""; key = ""; device = undefined; authLink = ""; }
    };
    onTopic("models", receive);
    onTopic("shell", socket);
    if (isConnected()) request("list");
    return () => {
      if (["probe", "sign_in", "discover"].includes(busy)) request("cancel");
      offTopic("models", receive);
      offTopic("shell", socket);
    };
  });
</script>

<section class="management-panel" aria-label={agentsOnly ? "Agent profiles" : "Models"}>
  {#if !agentsOnly}
  <div class="management-actions">
    <label>Search models <input type="search" bind:value={query} /></label>
    <label>Provider <select bind:value={provider}><option value="">All providers</option>
      {#each providers as name}<option value={name}>{name}</option>{/each}
    </select></label>
    {#if !choose}
      <button type="button" aria-pressed={favoritesOnly} onclick={() => favoritesOnly = !favoritesOnly}>Favorites</button>
      <button type="button" disabled={!!busy} onclick={() => request("list")}>Refresh status</button>
      <button type="button" disabled={!!busy} onclick={() => request("reload")}>Reload models from YAML</button>
    {/if}
  </div>
  {/if}
  {#if chooseAgent && (agentsOnly || agents.length)}
    <form class="management-actions" onsubmit={(event) => { event.preventDefault(); chooseAgent?.(agent); }}>
      <label>Reviewed agent <select bind:value={agent}>
        <option value="off">Default agent</option>
        {#each agents as profile}<option value={profile.id}>{profile.name}</option>{/each}
      </select></label>
      <button type="submit">Use agent</button>
    </form>
    {#if agentsOnly && !agents.length && !busy}<p>No reviewed agent profiles are configured.</p>{/if}
  {/if}

  {#if choose && !agentsOnly}
    {#if options.length}
      <ul class="model-options" aria-label="Configured models">
        {#each options as option (option.reference)}
          {@const status = statusFor(option.outcome)}
          <li>
            <button type="button" class="model-option"
              aria-pressed={activeReference === undefined ? option.current : activeReference === option.reference}
              disabled={chooseDisabled} title={status.label}
              onclick={() => {
                if (chooseDisabled || !permits(option.reference)) return;
                rememberRecentModel(option.reference.split("#", 1)[0]);
                choose?.(option.reference);
              }}>
              <StatusDot color={status.color} />
              <span>{option.reference}<span class="sr-only">, {status.label}</span></span>
            </button>
          </li>
        {/each}
      </ul>
    {:else if busy}
      <p role="status">Loading models…</p>
    {:else if !error}
      <p>{query.trim() || provider ? "No matching models." : "No configured models available."}</p>
    {/if}
  {:else if !agentsOnly}
  {#each shown as model (ref(model))}
    <article>
      <button type="button" aria-pressed={selected === ref(model)} onclick={() => pick(model)}>{ref(model)}</button>
      <button type="button" aria-pressed={favorites.includes(ref(model))} onclick={() => favorite(model)}>
        {favorites.includes(ref(model)) ? "Unfavorite" : "Favorite"}
      </button>
      {#if activeReference === undefined ? model.default : activeReference.split("#", 1)[0] === ref(model)}<span> Active</span>{/if}
      <span> · {model.lastCall ? `Last call ${model.lastCall.outcome} at ${new Date(model.lastCall.at).toLocaleString()}` : "No public calls recorded"}</span>
    </article>
  {:else}
    <p>No matching models.</p>
  {/each}

  {#if chosen}
    <h2>{ref(chosen)}</h2>
    {#if chosen.contextWindow}<p>Context window {chosen.contextWindow.toLocaleString()} tokens</p>{/if}
    {#if chosenVariants.length}
      <label>Variant <select bind:value={variant}>
        {#if permits(ref(chosen))}<option value="">Standard</option>{/if}
        {#each chosenVariants as id}<option value={id}>{id}</option>{/each}
      </select></label>
    {/if}
    {#if !choose}
      <p>Public calls over seven days used {chosen.usage.reduce((sum, day) => sum + day.inputTokens, 0).toLocaleString()} input tokens and {chosen.usage.reduce((sum, day) => sum + day.outputTokens, 0).toLocaleString()} output tokens.</p>
      {#if cached !== undefined}<p>Cached input tokens {cached.toLocaleString()}</p>{/if}
      {#if reasoning !== undefined}<p>Reasoning tokens {reasoning.toLocaleString()}</p>{/if}
      {#if reported !== undefined}<p>Provider-reported cost ${reported.toFixed(4)} USD</p>{/if}
    {/if}
    <div class="management-actions">
      <button type="button" disabled={!!busy} onclick={() => request("probe", { provider: chosen.provider, model: chosen.model })}>Test connection</button>
      {#if ["probe", "sign_in", "discover"].includes(busy)}<button type="button" onclick={() => request("cancel")}>Cancel</button>{/if}
      {#if chosen.provider !== "triggerfish"}
        {#if chosen.accountSignIn}
          {#if account}<span>{account}</span>{/if}
          <button type="button" disabled={!!busy} onclick={() => request("sign_in", { provider: chosen.provider })}>
            {chosen.accountSignIn === "chatgpt" ? "Continue with ChatGPT" : "Sign in with device code"}
          </button>
          <button type="button" disabled={!!busy} onclick={() => request("sign_out", { provider: chosen.provider })}>Sign out</button>
        {:else}
          <form class="management-actions" onsubmit={(event) => {
            event.preventDefault(); const apiKey = key; key = "";
            request("rotate", { provider: chosen.provider, apiKey });
          }}>
            <label>New API key <input type="password" autocomplete="off" maxlength="4096" bind:value={key} /></label>
            <button type="submit" disabled={!!busy || !key}>Verify and rotate key</button>
          </form>
        {/if}
        {#if chosen.discovery}
          <button type="button" disabled={!!busy} onclick={() => request("discover", { provider: chosen.provider })}>Discover models</button>
        {/if}
        {#if !chosen.default}
          <button type="button" disabled={!!busy} onclick={() => {
            if (confirm(`Disconnect ${chosen.provider}?`)) request("disconnect", { provider: chosen.provider });
          }}>Disconnect provider</button>
        {/if}
      {/if}
    </div>
  {/if}
  {#if authLink}<p><a href={authLink} target="_blank" rel="noopener noreferrer">Authorize Triggerfish with ChatGPT</a> on the machine running the gateway.</p>{/if}
  {#if device}<p><a href={device.url} target="_blank" rel="noopener noreferrer">Open provider sign-in</a> and enter <strong>{device.code}</strong>.</p>{/if}
  {#if chosen && discovered.length}
    <ul>{#each discovered as item}
      <li>{item.label}
        <button type="button" disabled={!!busy || models.some((model) => model.provider === chosen?.provider && model.model === item.id)}
          onclick={() => request("add_model", { provider: chosen?.provider, model: item.id })}>Add to configured models</button>
      </li>
    {/each}</ul>
  {/if}
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
</section>

<style>
  .model-options { list-style: none; margin: var(--space-2) 0 0; padding: 0; }
  .model-option {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    width: 100%;
    text-align: start;
    overflow-wrap: anywhere;
    border-color: transparent;
    background: transparent;
  }
  .model-option[aria-pressed="true"], .model-option:hover:enabled { background: var(--bg3); }
</style>
