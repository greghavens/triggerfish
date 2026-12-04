<script lang="ts">
  import { onMount, tick } from "svelte";
  import { send, onTopic, offTopic } from "../../lib/stores/websocket.svelte.js";
  import type { SourceSettings } from "../../../../src/core/types/source_settings.ts";
  import type { ClassificationLevel } from "../../lib/types.js";
  import { requestSection } from "../../lib/stores/settings.svelte.js";
  let { settings }: { settings: SourceSettings } = $props();
  const levels: ClassificationLevel[] = ["PUBLIC","INTERNAL","CONFIDENTIAL","RESTRICTED"];
  type Row = {kind:"Directory"|"Network address"; pattern:string; level: ClassificationLevel};
  let rows = $state<Row[]>([]);
  let form: HTMLFormElement;
  async function add() {
    rows.push({kind:"Directory", pattern:"", level:"INTERNAL"});
    await tick();
    form.querySelectorAll<HTMLSelectElement>(".rule select:first-child").item(rows.length - 1)?.focus();
  }
  let clipboard = $state<ClassificationLevel>("INTERNAL"), uploads = $state<ClassificationLevel>("CONFIDENTIAL");
  let saving = $state(false), error = $state("");
  $effect(() => {
    rows = [...Object.entries(settings.directories).map(([pattern,level]) => ({kind:"Directory" as const,pattern,level})),
      ...settings.addresses.map(a=>({kind:"Network address" as const,pattern:a.pattern,level:a.classification}))];
    clipboard=settings.clipboard; uploads=settings.uploads;
  });
  onMount(()=>{
    function result(msg:Record<string,unknown>) {
      if (msg.type!=="update_result" || msg.section!=="classification") return;
      saving=false;
      if (msg.valid) requestSection("classification");
      else error=(msg.errors as {message:string}[])?.[0]?.message ?? "Could not save changes.";
    }
    onTopic("settings",result);
    return ()=>offTopic("settings",result);
  });
  function save(event:SubmitEvent) {
    event.preventDefault();
    const directories:Record<string,ClassificationLevel>={}, addresses:SourceSettings["addresses"]=[];
    for (const row of rows) {
      let pattern=row.pattern.trim();
      if (!pattern) { error="Enter a directory or network address for each rule."; return; }
      if (row.kind==="Directory") {
        if (!Object.hasOwn(settings.directories,pattern) && !pattern.endsWith("*")) pattern=pattern.replace(/\/$/,"")+"/**";
        if (Object.hasOwn(directories,pattern)) { error="This directory is listed twice."; return; }
        directories[pattern]=row.level;
      } else {
        if (addresses.some(a=>a.pattern===pattern)) { error="This address is listed twice."; return; }
        addresses.push({pattern,classification:row.level});
      }
    }
    saving=true;error="";
    send({topic:"settings",action:"update",payload:{section:"classification",values:{sourceSettings:{clipboard,uploads,directories,addresses},previous:settings}}});
  }
</script>

<form bind:this={form} onsubmit={save}>
  <section>
    <h2>Input defaults</h2>
    <div class="default-row">
      <label for="clipboard-class">Clipboard</label>
      <select id="clipboard-class" bind:value={clipboard}>{#each levels as value}<option>{value}</option>{/each}</select>
    </div>
    <div class="default-row">
      <label for="upload-class">Uploads with an unknown source directory</label>
      <select id="upload-class" bind:value={uploads}>{#each levels as value}<option>{value}</option>{/each}</select>
    </div>
  </section>
  <section>
    <header>
      <h2>Directories and network addresses</h2>
      <button type="button" class="btn btn-ghost" onclick={add}>Add rule</button>
    </header>
    {#if rows.length}
      <div class="columns" aria-hidden="true"><span>Source</span><span>Path or address</span><span>Classification</span></div>
    {/if}
    {#each rows as row (row)}
      <div class="rule">
        <select aria-label="Source type" bind:value={row.kind}><option>Directory</option><option>Network address</option></select>
        <input aria-label={row.kind} bind:value={row.pattern} required placeholder={row.kind==="Directory"?"~/Downloads":"example.com"} />
        <select aria-label={'Classification for '+(row.pattern || row.kind)} bind:value={row.level}>{#each levels as value}<option>{value}</option>{/each}</select>
        <button type="button" class="remove" aria-label={'Remove '+(row.pattern || row.kind)+' rule'} title="Remove rule" onclick={()=>rows.splice(rows.indexOf(row),1)}>×</button>
      </div>
    {/each}
  </section>
  {#if error}<p role="alert">{error}</p>{/if}
  <button class="btn btn-primary save" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
</form>
<style>
  form { width:100%;max-width:52rem;box-sizing:border-box;padding:var(--screen-inset);container-type:inline-size; }
  section { padding-block:var(--space-4);border-bottom:1px solid var(--border); }
  section:first-child { padding-top:0; }
  header,.default-row { display:flex;align-items:center;justify-content:space-between;gap:var(--space-3); }
  h2 { font-size:var(--text-section);font-weight:600; }
  .default-row,.columns,.rule { margin-top:var(--space-2); }
  .columns,.rule { display:grid;grid-template-columns:10rem minmax(0,1fr) 10rem 2rem;align-items:center;gap:var(--space-2); }
  .columns { color:var(--fg2);font-size:var(--text-meta); }
  select,input { width:100%;min-width:0;min-height:36px;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg2);color:var(--fg);padding:var(--space-1) var(--space-2); }
  .default-row select { flex:0 0 10rem; }
  .remove { color:var(--status-red);min-height:32px;border-radius:var(--radius-sm);font-size:var(--text-section); }
  .remove:hover { background:var(--surface-danger); }
  .save { margin-top:var(--space-4); }
  p { color:var(--status-red); }
  @container (max-width: 35rem) {
    .rule { grid-template-columns:minmax(0,1fr) minmax(0,1fr) 2rem; row-gap:var(--space-1); }
    .rule input { grid-column:2/-1; }
    .rule select:nth-child(3) { grid-column:1/3; }
    .columns { display:none; }
    .default-row { align-items:start;flex-direction:column; }
    .default-row select { flex:auto; }
  }
</style>
