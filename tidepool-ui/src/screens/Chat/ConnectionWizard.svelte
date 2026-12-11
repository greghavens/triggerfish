<script lang="ts">
  import { onMount } from "svelte";
  import { isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type Field = { key: string; label: string };
  type Preset = { id: string; label: string; endpoint?: string; discoverModels?: boolean; account?: string; catalog?: boolean; fields?: Field[]; regions?: readonly Choice[] };
  type Configured = { provider: string; model: string; reference: string };
  type Choice = { id: string; label: string };
  type GenerationPurpose = "image_generation" | "mesh_generation";
  type GenerationConnection = {
    model?: string;
    endpoint?: string;
    protocol?: "meshy" | "glb" | "hunyuan3d" | "tencent-hunyuan";
    classification?: string;
    hasApiKey?: boolean;
    region?: string;
    hasTencentCredentials?: boolean;
  };
  let { initialProvider, close, useModel, allowed }: {
    initialProvider?: string;
    close: () => void;
    useModel: (reference: string, needsSignIn?: boolean, newlyConnected?: boolean) => void;
    allowed?: readonly string[];
  } = $props();

  let step = $state<"provider" | "credentials" | "model">("provider");
  let purpose = $state<"chat" | GenerationPurpose>("chat");
  let generationConnections = $state<Partial<Record<GenerationPurpose, GenerationConnection>>>({});
  let generationPresets = $state<Record<GenerationPurpose, Preset[]>>({image_generation: [], mesh_generation: []});
  let generationClassification = $state("PUBLIC");
  let generationSaved = $state(false);
  let provider = $state("");
  let connectionName = $state("");
  let email = $state("");
  let endpoint = $state("");
  let credential = $state("");
  let tencentSecretId = $state("");
  let tencentSecretKey = $state("");
  let tencentRegion = $state("");
  let choices = $state<Preset[]>([]);
  let catalogAvailable = $state(true);
  let providerSearch = $state("");
  let settings = $state<Record<string, string>>({});
  let configured = $state<Configured[]>([]);
  const existing = $derived(allowed ? configured.filter(item => allowed.includes(item.reference)) : configured);
  let models = $state<Choice[]>([]);
  let model = $state("");
  let manualModel = $state(false);
  let search = $state("");
  let savedLicense = $state(false);
  let busy = $state("");
  let problem = $state("");
  let authLink = $state("");
  let waitingForEmail = $state(false);
  let deviceCode = $state("");
  let requestId = "";
  let initialized = false;
  const providerChoices = $derived(purpose === "chat" ? choices : generationPresets[purpose]);
  const selected = $derived(providerChoices.find((item) => item.id === provider));
  const isHunyuan = $derived(purpose === "mesh_generation" && provider === "hunyuan3d");
  const isTencent = $derived(purpose === "mesh_generation" && provider === "tencent-hunyuan");
  const hasTencentCredentials = $derived(generationConnections.mesh_generation?.hasTencentCredentials === true);
  const matchingProviders = $derived(providerChoices.filter(({ id, label }) =>
    (label + " " + id).toLowerCase().includes(providerSearch.trim().toLowerCase())
  ));
  const available = $derived(models.filter(({ id, label }) =>
    (label + " " + id).toLowerCase().includes(search.trim().toLowerCase())
  ).slice(0, 100));

  function request(action: string, args: Record<string, unknown> = {}) {
    if (!isConnected()) { problem = "The gateway is disconnected."; return; }
    if (busy) return;
    requestId = crypto.randomUUID();
    busy = action;
    generationSaved = false;
    problem = "";
    authLink = "";
    waitingForEmail = false;
    deviceCode = "";
    send({ topic: "models", action, requestId, ...args });
  }
  function enterCredentials() {
    if (!provider) return;
    const saved = purpose === "chat" ? undefined : generationConnections[purpose];
    const useSaved = saved && (purpose === "image_generation"
      ? provider === "custom-image" || !!saved.endpoint && (
        provider === "openai"
          ? new URL(saved.endpoint).origin === "https://api.openai.com"
          : ["127.0.0.1", "localhost", "[::1]"].includes(new URL(saved.endpoint).hostname)
      )
      : (saved.protocol ?? "meshy") === (provider === "custom-glb" ? "glb" : provider));
    const savedEndpoint = useSaved ? saved?.endpoint : undefined;
    endpoint = purpose === "image_generation" && savedEndpoint
      ? savedEndpoint.replace(/\/images\/generations$/, "")
      : isHunyuan && savedEndpoint ? savedEndpoint.replace(/\/generate$/, "") : savedEndpoint ?? selected?.endpoint ?? "";
    model = purpose === "chat" ? existing.find((item) => item.provider === provider)?.model ?? ""
      : useSaved ? saved?.model ?? "" : "";
    generationClassification = useSaved ? saved?.classification ?? "PUBLIC" : "PUBLIC";
    credential = "";
    clearTencentCredentials();
    tencentRegion = (useSaved ? saved?.region : undefined) ?? selected?.regions?.[0]?.id ?? "";
    email = "";
    connectionName = "";
    settings = {};
    step = "credentials";
  }
  function back() {
    if (busy) return;
    if (step === "model" && provider === "openrouter") send({ topic: "models", action: "setup_cancel" });
    if (step !== "model" || provider === "openrouter") {
      credential = "";
      clearTencentCredentials();
    }
    step = step === "model" ? "credentials" : "provider";
    models = []; model = ""; manualModel = false; search = ""; problem = ""; authLink = "";
  }
  function enterModelSelection() {
    step = "model";
    if (selected?.discoverModels) {
      request("setup_discover_models", {
        provider,
        purpose,
        catalog: selected?.catalog,
        baseURL: endpoint.trim() || undefined,
        apiKey: credential,
      });
    }
  }
  function save() {
    const name = provider === "custom" ? connectionName.trim() : provider;
    request("setup_save", {
      provider: name,
      purpose,
      classification: purpose === "chat" ? undefined : generationClassification,
      catalog: selected?.catalog,
      settings,
      model: provider === "triggerfish" ? undefined : model.trim(),
      baseURL: endpoint.trim() || undefined,
      apiKey: provider !== "openrouter" ? credential : undefined,
      ...(isTencent ? {
        secretId: tencentSecretId,
        secretKey: tencentSecretKey,
        region: tencentRegion,
      } : {}),
    });
  }
  function clearTencentCredentials() {
    tencentSecretId = "";
    tencentSecretKey = "";
  }
  function choosePurpose(next: "chat" | GenerationPurpose) {
    purpose = next;
    provider = "";
    providerSearch = "";
    problem = "";
    generationSaved = false;
    credential = "";
    clearTencentCredentials();
  }
  function receive(event: Record<string, unknown>) {
    if (event.requestId !== requestId) return;
    if (event.type === "setup_device_code") {
      authLink = String(event.url);
      deviceCode = String(event.code);
      return;
    }
    if (event.type === "setup_login") {
      authLink = String(event.url);
      return;
    }
    if (event.type === "setup_magic_link_sent") {
      waitingForEmail = true;
      return;
    }
    busy = "";
    authLink = "";
    waitingForEmail = false;
    deviceCode = "";
    if (event.type === "setup_catalog") {
      choices = [
        ...(event.presets as Preset[]),
        { id: "custom", label: "Custom OpenAI-compatible endpoint", discoverModels: true },
      ].sort((a, b) => a.label.localeCompare(b.label));
      catalogAvailable = event.catalogAvailable !== false;
      configured = event.configured as Configured[];
      savedLicense = event.savedLicense === true;
      generationConnections = (event.generation ?? {}) as typeof generationConnections;
      generationPresets = (event.generationPresets ?? {image_generation: [], mesh_generation: []}) as typeof generationPresets;
      if (!initialized && initialProvider) {
        for (const role of ["image_generation", "mesh_generation"] as const) {
          if (generationPresets[role].some(({ id }) => id === initialProvider) &&
              !choices.some(({ id }) => id === initialProvider)) {
            purpose = role;
            provider = initialProvider;
            enterCredentials();
            break;
          }
        }
      }
      if (!initialized && purpose === "chat" && initialProvider && choices.some(({ id }) => id === initialProvider)) {
        provider = initialProvider;
        enterCredentials();
      }
      initialized = true;
    } else if (event.type === "setup_models") {
      if (provider === "openrouter") credential = "";
      models = event.models as Choice[];
      if (provider === "openrouter" && !models.some(({ id }) => id === model)) model = "";
      step = "model";
    } else if (event.type === "setup_connected" && typeof event.reference === "string") {
      credential = "";
      useModel(event.reference, event.needsSignIn === true, true);
    } else if (event.type === "setup_generation_saved") {
      const connectionPurpose = event.purpose as GenerationPurpose;
      generationConnections[connectionPurpose] = event.connection as GenerationConnection;
      credential = "";
      clearTencentCredentials();
      generationSaved = true;
    } else if (event.type === "setup_error" || event.type === "error") {
      problem = String(event.message);
    }
  }

  onMount(() => {
    const handleSocket = (event: Record<string, unknown>) => {
      if (event.type === "ws_connected") request("setup_catalog");
      if (event.type === "ws_disconnected") {
        const interruptedSignup = provider === "triggerfish" && busy === "setup_triggerfish_account" && !!authLink && !deviceCode;
        busy = ""; authLink = ""; waitingForEmail = false; deviceCode = ""; credential = ""; models = [];
        clearTencentCredentials();
        generationSaved = false;
        if (provider === "openrouter") step = "credentials";
        problem = interruptedSignup ? "The gateway disconnected during checkout. If you completed payment, sign in to your existing account." : "The gateway disconnected during setup.";
      }
    };
    onTopic("models", receive);
    onTopic("shell", handleSocket);
    if (isConnected()) request("setup_catalog");
    return () => {
      send({ topic: "models", action: "setup_cancel" });
      offTopic("models", receive);
      offTopic("shell", handleSocket);
    };
  });
</script>

<section class="wizard" aria-label="Connect a model provider">
  <header><h2>Connect a model provider</h2><button type="button" onclick={close}>Close</button></header>
  {#if step === "provider"}
    <div>
      <label>Connection purpose
        <select name="purpose" value={purpose}
          onchange={(event) => choosePurpose(event.currentTarget.value as "chat" | GenerationPurpose)}>
          <option value="chat">Chat</option>
          <option value="image_generation">Image generation</option>
          <option value="mesh_generation">Mesh generation</option>
        </select>
      </label>
    </div>
    <form onsubmit={(event) => { event.preventDefault(); enterCredentials(); }}>
      <label>Search providers <input type="search" bind:value={providerSearch} /></label>
      <label>Provider
        <select name="provider" bind:value={provider} required>
          <option value="">Choose a provider</option>
          {#if selected && !matchingProviders.some(({ id }) => id === provider)}
            <option value={provider}>{selected.label}</option>
          {/if}
          {#each matchingProviders as item (item.id)}<option value={item.id}>{item.label}</option>{/each}
        </select>
      </label>
      {#if providerChoices.length && !matchingProviders.length}<p>No matching providers.</p>{/if}
      {#if purpose === "chat" && !catalogAvailable}<p role="status">The OpenCode catalog is unavailable. Try again or use a preset.</p>{/if}
      {#if purpose === "chat" && !catalogAvailable}
        <button type="button" disabled={!!busy} onclick={() => request("setup_catalog")}>Try again</button>
      {/if}
      <button class="primary" type="submit" disabled={!provider || !!busy}>Continue</button>
    </form>
    {#if purpose === "chat" && existing.length}
      <label>Configured models
        <select value="" onchange={(event) => {
          if (event.currentTarget.value) useModel(event.currentTarget.value);
        }}>
          <option value="">Choose a configured model</option>
          {#each existing as item}<option value={item.reference}>{item.reference}</option>{/each}
        </select>
      </label>
    {/if}
  {:else if step === "credentials"}
    <h3>{selected?.label ?? provider}</h3>
    {#if provider === "triggerfish"}
      <form onsubmit={(event) => {
        event.preventDefault();
        request("setup_triggerfish_account", { method: "magic_link", email: email.trim() });
      }}>
        <label>Triggerfish account email
          <input type="email" bind:value={email} autocomplete="email" maxlength="254" required />
        </label>
        <button class="primary" type="submit" disabled={!!busy}>Send sign-in link</button>
      </form>
      <button type="button" disabled={!!busy} onclick={() => request("setup_triggerfish_account", { method: "device" })}>Sign in on another device</button>
      {#if deviceCode}
        <p>Open <a href={authLink} target="_blank" rel="noopener noreferrer">{authLink}</a> on your device and enter <strong>{deviceCode}</strong>.</p>
      {:else if authLink}
        <a href={authLink} target="_blank" rel="noopener noreferrer">Continue to Triggerfish signup</a>
      {:else}
        <button type="button" disabled={!!busy} onclick={() => request("setup_triggerfish_account", { method: "signup" })}>Create a Triggerfish account</button>
      {/if}
      {#if savedLicense}
        <button type="button" disabled={!!busy} onclick={() => request("setup_save", { provider })}>Use saved license</button>
      {/if}
      <details>
        <summary>Enter a license key</summary>
        <form onsubmit={(event) => { event.preventDefault(); save(); }}>
          <label>Triggerfish Gateway license
            <input type="password" bind:value={credential} maxlength="4096" autocomplete="off" required />
          </label>
          <button type="submit" disabled={!!busy}>Verify and use in chat</button>
        </form>
      </details>
    {:else if provider === "openrouter"}
      <button type="button" disabled={!!busy} onclick={() => request("setup_openrouter", { browser: true })}>Sign in with OpenRouter</button>
      <form onsubmit={(event) => {
        event.preventDefault();
        const apiKey = credential;
        credential = "";
        request("setup_openrouter", { apiKey });
      }}>
        <label>OpenRouter API key <input type="password" bind:value={credential} autocomplete="off" maxlength="4096" required /></label>
        <button class="primary" type="submit" disabled={!credential.trim() || !!busy}>Verify key and find models</button>
      </form>
      {#if authLink}<a href={authLink} target="_blank" rel="noopener noreferrer">Continue sign-in in your browser</a>{/if}
    {:else}
      <form onsubmit={(event) => {
        event.preventDefault();
        enterModelSelection();
      }}>
        {#if provider === "custom"}
          <label>Connection name <input bind:value={connectionName} pattern={"[a-z0-9][a-z0-9_.\\-]{0,63}"} required /></label>
        {/if}
        {#if !selected?.account && provider !== "claude-agent" && provider !== "meshy" && !isTencent}
          <label>{provider === "custom-glb" ? "Generation endpoint URL" : "API base URL"}
            <input type="url" bind:value={endpoint} placeholder="Provider default"
              required={["custom", "custom-image", "custom-glb"].includes(provider)} />
          </label>
        {/if}
        {#if purpose !== "chat"}
          <label>Maximum classification
            <select name="classification" bind:value={generationClassification}>
              <option>PUBLIC</option>
              <option>INTERNAL</option>
              <option>CONFIDENTIAL</option>
              <option>RESTRICTED</option>
            </select>
          </label>
        {/if}
        {#each selected?.fields ?? [] as field (field.key)}
          <label>{field.label}<input bind:value={settings[field.key]} maxlength="256" placeholder="Use configured settings" /></label>
        {/each}
        {#if isTencent}
          <label>Tencent Cloud region
            <select name="region" bind:value={tencentRegion} required>
              {#each selected?.regions ?? [] as region (region.id)}
                <option value={region.id}>{region.label}</option>
              {/each}
            </select>
          </label>
          <label>Tencent Cloud SecretId
            <input name="secretId" type="password" bind:value={tencentSecretId} maxlength="256" autocomplete="off"
              placeholder={hasTencentCredentials ? "Use saved credentials" : undefined}
              required={!hasTencentCredentials || !!tencentSecretKey.trim()} />
          </label>
          <label>Tencent Cloud SecretKey
            <input name="secretKey" type="password" bind:value={tencentSecretKey} maxlength="256" autocomplete="off"
              placeholder={hasTencentCredentials ? "Use saved credentials" : undefined}
              required={!hasTencentCredentials || !!tencentSecretId.trim()} />
          </label>
        {:else if selected?.account !== "chatgpt" && provider !== "claude-agent"}
          <label>
            API key
            <input type="password" bind:value={credential} maxlength="4096" autocomplete="off"
              placeholder={purpose !== "chat" && generationConnections[purpose]?.hasApiKey
                ? "Use saved key for the same endpoint" : "Use configured credentials or leave blank"} />
          </label>
        {/if}
        <button class="primary" type="submit" disabled={!!busy}>Continue to model selection</button>
      </form>
    {/if}
    <button type="button" disabled={!!busy} onclick={back}>Back</button>
  {:else}
    <h3>{selected?.label ?? provider}</h3>
    <form onsubmit={(event) => { event.preventDefault(); save(); }}>
      {#if models.length && !manualModel}
        <label>Search models <input type="search" bind:value={search} /></label>
        <label>Model
          <select bind:value={model} required>
            <option value="">Choose a model</option>
            {#if model && !available.some(({ id }) => id === model)}<option value={model}>{model}</option>{/if}
            {#each available as option (option.id)}
              <option value={option.id}>{option.label === option.id ? option.id : option.label + " · " + option.id}</option>
            {/each}
          </select>
        </label>
        {#if !available.length}<p>No matching models.</p>{/if}
      {:else if !isHunyuan}
        <label>Model ID <input bind:value={model} maxlength="256" required /></label>
      {/if}
      {#if models.length && provider !== "openrouter" && !selected?.catalog && !isHunyuan && !isTencent}
        <button type="button" onclick={() => { manualModel = !manualModel; }}>
          {manualModel ? "Choose from discovered models" : "Enter a model ID"}
        </button>
      {/if}
      <button class="primary" type="submit" disabled={!model.trim() || !!busy || (isHunyuan && !models.some(({ id }) => id === model))}>
        {purpose !== "chat" || selected?.account === "chatgpt" ? "Save connection" : "Verify and use in chat"}
      </button>
    </form>
    <button type="button" disabled={!!busy} onclick={back}>Back</button>
  {/if}
  {#if busy}
    <p role="status">
      {#if waitingForEmail}Open the emailed sign-in link on the computer running the Triggerfish gateway.
      {:else if deviceCode}Waiting for device sign-in…
      {:else if authLink && provider === "triggerfish"}Finish checkout on the computer running the Triggerfish gateway. If payment is complete, you can close setup and sign in to your existing account.
      {:else if authLink}Waiting for OpenRouter authorization…
      {:else}Working…
      {/if}
    </p>
  {/if}
  {#if generationSaved}<p role="status">Connection saved.</p>{/if}
  {#if problem}<p role="alert">{problem}</p>{/if}
</section>

<style>
  .wizard { display: grid; gap: 1rem; }
  header { display: flex; justify-content: space-between; align-items: center; gap: .75rem; padding-bottom: .75rem; border-bottom: 1px solid var(--border); }
  h2 { font-size: var(--text-section); margin: 0; }
  h3 { font-size: var(--text-section); }
  form { display: grid; gap: .85rem; }
  label { display: grid; min-width: 0; gap: .35rem; }
  select, input { width: 100%; min-width: 0; }
  button { justify-self: start; }
  .wizard .primary { background-color: var(--accent); color: var(--bg); border-color: var(--accent); font-weight: 600; }
  .wizard :is(select, input) { background-color: var(--bg3); padding-block: .55rem; }
  .wizard :is(select, input):focus { border-color: var(--accent); }
  a { color: var(--accent); }
  .wizard p { overflow-wrap: anywhere; }
  [role=alert] { color: var(--status-red); }
</style>
