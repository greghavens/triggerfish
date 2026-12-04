<script lang="ts">
  import { onMount } from "svelte";
  import { managementCall, stageProposal } from "../../lib/management.js";
  import { isConnected, offTopic, onTopic } from "../../lib/stores/websocket.svelte.js";

  type Server = { id: string; enabled: boolean; classification?: string; transport?: string; tool_call_timeout_ms?: number; max_retries?: number };
  type Review = { server_id: string; lifecycle_revision: string; draft_digest?: string; enabled: boolean; proposal_action?: "replace"; transport?: string; classification?: string };
  type Tool = string | { name: string; description?: string };
  type ConnectorTools = { connected: boolean; tools: Tool[] };
  type ConnectorCatalog = { instructions?: string; resources?: { name?: string; uri?: string; description?: string }[]; prompts?: { name?: string; description?: string }[] };
  let servers = $state<Server[]>([]);
  let selected = $state<Server>();
  let tools = $state<ConnectorTools>();
  let catalog = $state<ConnectorCatalog>();
  let serverId = $state("");
  let source = $state("");
  let proposal = $state<Review>();
  let lifecycle = $state<Review>();
  let pendingSettings = $state<{ timeout: number | null; retries: number | null }>({ timeout: null, retries: null });
  let notice = $state("");
  let error = $state("");
  let busy = $state(false);

  async function load() {
    const page = await managementCall<{ servers: Server[] }>("connectors", "list");
    servers = page.servers;
  }

  async function act(operation: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    notice = "";
    try { await operation(); }
    catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
    finally { busy = false; }
  }

  async function readSelected(id: string) {
    const details = await managementCall<Server>("connectors", "status", { server_id: id });
    selected = details;
    pendingSettings = { timeout: details.tool_call_timeout_ms ?? null, retries: details.max_retries ?? null };
    tools = await managementCall("connectors", "tools", { server_id: id });
  }

  function open(server: Server) {
    tools = undefined;
    catalog = undefined;
    lifecycle = undefined;
    void act(() => readSelected(server.id));
  }

  function reviewProposal() {
    proposal = undefined;
    void act(async () => { proposal = await managementCall("connectors", "creation_status", { server_id: serverId.trim() }); });
  }

  function stage() {
    const id = serverId.trim();
    if (!id || !source.trim()) return;
    void act(async () => {
      await stageProposal("connectors", id, { source, expected: proposal?.draft_digest });
      proposal = await managementCall("connectors", "creation_status", { server_id: id });
      notice = "Draft saved for review.";
    });
  }

  function applyProposal() {
    const review = proposal;
    if (!review) return;
    void act(async () => {
      notice = "Review the connector proposal in the approval inbox.";
      await managementCall("connectors", review.proposal_action ?? "add", { server_id: review.server_id, lifecycle_revision: review.lifecycle_revision });
      proposal = undefined;
      await load();
      notice = "Connector saved in the disabled state.";
    });
  }

  function lifecycleAction(action: "enable" | "disable" | "remove") {
    const review = lifecycle;
    if (!review) return;
    void act(async () => {
      notice = "Review the requested change in the approval inbox.";
      await managementCall("connectors", action, { server_id: review.server_id, lifecycle_revision: review.lifecycle_revision });
      lifecycle = undefined;
      await load();
      if (action === "remove") { selected = undefined; tools = undefined; }
      else await readSelected(review.server_id);
      notice = "Connector change saved. Restart the gateway to apply saved configuration.";
    });
  }

  function saveSettings() {
    const id = selected?.id;
    if (!id) return;
    const { timeout, retries } = pendingSettings;
    void act(async () => {
      const result = await managementCall<{ restart_needed: boolean }>("connectors", "update", { server_id: id, ...(timeout != null && { tool_call_timeout_ms: timeout }), ...(retries != null && { max_retries: retries }) });
      await readSelected(id);
      notice = result.restart_needed ? "Settings saved. Restart the gateway to apply them." : "Settings are up to date.";
    });
  }

  onMount(() => {
    const ready = (event: Record<string, unknown>) => { if (event.type === "ws_connected") void act(load); };
    onTopic("shell", ready);
    if (isConnected()) void act(load);
    return () => offTopic("shell", ready);
  });
</script>

<section aria-label="MCP connectors" class="management-panel">
  <div class="management-actions"><h2>Configured connectors</h2><button type="button" disabled={busy} onclick={() => act(load)}>Refresh connectors</button></div>
  {#each servers as server (server.id)}
    <article><button type="button" disabled={busy} aria-pressed={selected?.id === server.id} onclick={() => open(server)}>{server.id}</button>
      · {server.enabled ? "Enabled" : "Disabled"} · {server.transport} · {server.classification}</article>
  {:else}<p>No configured connectors.</p>{/each}

  <form class="management-actions" onsubmit={(event) => { event.preventDefault(); reviewProposal(); }}>
    <label>Server ID <input maxlength="80" required bind:value={serverId} disabled={busy} oninput={() => { proposal = undefined; source = ""; }} /></label>
    <button type="submit" disabled={busy}>Review connector proposal</button>
  </form>
  <details>
    <summary>Edit connector draft</summary>
    <label>Connector YAML <textarea rows="7" cols="36" maxlength="32768" bind:value={source} disabled={busy}></textarea></label>
    <button type="button" disabled={busy || !serverId.trim() || !source.trim()} onclick={stage}>Save connector draft</button>
  </details>
  {#if proposal}
    <p><strong>{proposal.server_id}</strong> · {proposal.transport} · {proposal.classification}</p>
    <button type="button" disabled={busy} onclick={applyProposal}>{proposal.proposal_action === "replace" ? "Request replacement" : "Request creation"}</button>
  {/if}

  {#if selected}
    {@const id = selected.id}
    <section class="management-panel" aria-label={`Connector ${id}`}>
      <h2>{id}</h2>
      <p>{selected.enabled ? "Enabled" : "Disabled"} · {selected.transport} · {selected.classification}</p>
      <form class="management-actions" onsubmit={(event) => { event.preventDefault(); saveSettings(); }}>
        <label>Tool call timeout (ms) <input type="number" min="1000" max="60000" step="1" bind:value={pendingSettings.timeout} /></label>
        <label>Maximum retries <input type="number" min="1" max="10" step="1" bind:value={pendingSettings.retries} /></label>
        <button type="submit" disabled={busy || (pendingSettings.timeout == null && pendingSettings.retries == null)}>Save connector settings</button>
      </form>
      <button type="button" disabled={busy} onclick={() => act(async () => { lifecycle = await managementCall("connectors", "lifecycle_status", { server_id: id }); })}>Review lifecycle actions</button>
      {#if lifecycle?.server_id === id}
        <button type="button" disabled={busy} onclick={() => lifecycleAction(lifecycle?.enabled ? "disable" : "enable")}>{lifecycle.enabled ? "Request disable" : "Request enable"}</button>
        <button type="button" disabled={busy} onclick={() => lifecycleAction("remove")}>Request removal</button>
      {/if}
      <h2>Registered tools</h2>
      {#if tools}
        <p>{tools.connected ? "Connected" : "Disconnected"}</p>
        <ul>{#each tools.tools as tool}<li>{typeof tool === "string" ? tool : tool.name}</li>{:else}<li>No registered tools.</li>{/each}</ul>
        <button type="button" disabled={busy || !tools.connected} onclick={() => act(async () => {
          await managementCall("connectors", "refresh_tools", { server_id: id });
          tools = await managementCall("connectors", "tools", { server_id: id });
          notice = "Tool availability refreshed.";
        })}>Review tool refresh</button>
        <button type="button" disabled={busy || !tools.connected} onclick={() => act(async () => {
          catalog = await managementCall("connectors", "catalog", { server_id: id });
        })}>Discover resources and prompts</button>
        {#if catalog}
          {#if catalog.instructions}<p>{catalog.instructions}</p>{/if}
          <ul>
            {#each catalog.resources ?? [] as resource}<li>{resource.name ?? resource.uri}{resource.description ? " · " + resource.description : ""}</li>{/each}
            {#each catalog.prompts ?? [] as prompt}<li>{prompt.name}{prompt.description ? " · " + prompt.description : ""}</li>{/each}
          </ul>
          {#if !catalog.resources?.length && !catalog.prompts?.length}<p>No resources or prompts advertised.</p>{/if}
        {/if}
      {/if}
    </section>
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
</section>
