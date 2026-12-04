<script lang="ts">
  import { managementView } from "../../lib/stores/nav.svelte.js";
  import { onMount } from "svelte";
  import { managementCall, stageProposal } from "../../lib/management.js";
  import { isConnected, offTopic, onTopic } from "../../lib/stores/websocket.svelte.js";

  type Binding = { name: string; component: string };
  type Operation = { tool: string; args: { components: string[] }; description: string };
  type Review = { revision: string; draftDigest: string; binding: Binding; previous?: Binding };
  type Definition = { name: string; description: string };
  let bindings = $state<Binding[]>([]);
  let operations = $state<Operation[]>([]);
  let definitions = $state<Definition[]>([]);

  let name = $state("");
  let component = $state("config");
  let review = $state<Review>();
  let retirement = $state<{ name: string; revision: string }>();
  let notice = $state("");
  let error = $state("");
  let busy = $state(false);
  const query = $derived(managementView.catalogSearch.trim().toLowerCase());
  const visibleBindings = $derived(bindings.filter((row) => `${row.name} ${row.component}`.toLowerCase().includes(query)));
  const visibleOperations = $derived(operations.filter((row) => `${row.tool} ${row.description}`.toLowerCase().includes(query)));
  const visibleDefinitions = $derived(definitions.filter((row) => `${row.name} ${row.description}`.toLowerCase().includes(query)));

  async function load() {
    const system = await managementCall<{ tools: Definition[] }>("tools", "system_catalog");
    definitions = system.tools;
    const active = await managementCall<{ bindings: Binding[] }>("tools", "list");
    const catalog = await managementCall<{ operations: Operation[] }>("tools", "catalog");
    bindings = active.bindings;
    operations = catalog.operations;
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

  function inspect() {
    review = undefined;
    void act(async () => {
      review = await managementCall<Review>("tools", "inspect", { name: name.trim() });
      component = review.binding.component;
    });
  }

  function stage() {
    const id = name.trim();
    if (!id) return;
    void act(async () => {
      await stageProposal("tools", id, { component, expected: review?.draftDigest });
      review = await managementCall<Review>("tools", "inspect", { name: id });
      notice = "Draft saved for review.";
    });
  }

  function reviewAction(action: "test" | "apply") {
    const selected = review;
    if (!selected) return;
    void act(async () => {
      const actionName = name.trim();
      notice = "Review the exact request in the approval inbox.";
      await managementCall("tools", action, { name: actionName, revision: selected.revision });
      notice = action === "test" ? "Diagnostic test finished." : "Binding applied.";
      if (action === "apply") { review = undefined; await load(); }
    });
  }

  function selectRetirement(binding: Binding) {
    void act(async () => { retirement = await managementCall("tools", "status", { name: binding.name }); });
  }

  function retire() {
    const selected = retirement;
    if (!selected) return;
    void act(async () => {
      notice = "Review the retirement request in the approval inbox.";
      await managementCall("tools", "retire", { name: selected.name, revision: selected.revision });
      retirement = undefined;
      await load();
      notice = "Binding retired.";
    });
  }

  onMount(() => {
    const ready = (event: Record<string, unknown>) => { if (event.type === "ws_connected") void act(load); };
    onTopic("shell", ready);
    if (isConnected()) void act(load);
    return () => offTopic("shell", ready);
  });
</script>

<section aria-label="Tool catalog" class="management-panel">
  <div class="management-actions">
    <label>Search tools <input type="search" bind:value={managementView.catalogSearch} /></label>
    <button type="button" disabled={busy} onclick={() => act(load)}>Refresh tools</button>
  </div>
  <details>
    <summary>Registered tools ({visibleDefinitions.length})</summary>
    {#each visibleDefinitions as definition (definition.name)}
      <article><strong>{definition.name}</strong><p>{definition.description}</p></article>
    {:else}<p>No matching registered tools.</p>{/each}
  </details>
  <h2>Bindable system operations</h2>
  {#each visibleOperations as operation (operation.args.components[0])}
    <article><strong>{operation.args.components[0]}</strong><p>{operation.description}</p></article>
  {:else}<p>No matching operations.</p>{/each}
  <h2>Custom bindings</h2>
  {#each visibleBindings as binding (binding.name)}
    <article><strong>{binding.name}</strong> · {binding.component}
      <button type="button" disabled={busy} onclick={() => selectRetirement(binding)}>Review retirement</button>
    </article>
  {:else}<p>No matching bindings.</p>{/each}
  {#if retirement}
    <p>Retire <strong>{retirement.name}</strong></p>
    <button type="button" disabled={busy} onclick={retire}>Request retirement</button>
    <button type="button" disabled={busy} onclick={() => retirement = undefined}>Cancel</button>
  {/if}
  <form class="management-actions" onsubmit={(event) => { event.preventDefault(); inspect(); }}>
    <label>Binding name <input maxlength="56" placeholder="custom_example" required bind:value={name} disabled={busy} oninput={() => review = undefined} /></label>
    <label>Diagnostic component <select bind:value={component} disabled={busy}>
      <option value="config">Configuration</option><option value="providers">Model providers</option><option value="skills">Skills</option>
    </select></label>
    <button type="submit" disabled={busy}>Review binding</button>
    <button type="button" disabled={busy || !name.trim()} onclick={stage}>Save binding draft</button>
  </form>
  {#if review}
    <p>Revision <code>{review.revision}</code></p>
    <p>Diagnostic <strong>{review.binding.component}</strong>{review.previous ? ` · Replaces ${review.previous.component}` : ""}</p>
    <button type="button" disabled={busy} onclick={() => reviewAction("test")}>Request test</button>
    <button type="button" disabled={busy} onclick={() => reviewAction("apply")}>Request activation</button>
  {/if}
  {#if notice}<p role="status">{notice}</p>{/if}
  {#if error}<p role="alert">{error}</p>{/if}
</section>
