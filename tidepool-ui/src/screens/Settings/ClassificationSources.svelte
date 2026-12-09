<script lang="ts">
  import { onMount, tick } from "svelte";
  import { send, onTopic, offTopic, getConnectionState } from "../../lib/stores/websocket.svelte.js";
  import type { ClassificationEditor, ClassificationRule, ClassificationSettings, RuleSelector } from "../../../../src/core/types/classification_settings.ts";
  import { CLASSIFICATION_ORDER, type ClassificationLevel } from "../../../../src/core/types/classification.ts";
  let { editor }: { editor: ClassificationEditor } = $props();
  const levels = (Object.keys(CLASSIFICATION_ORDER) as ClassificationLevel[]).sort((a,b) => CLASSIFICATION_ORDER[a]-CLASSIFICATION_ORDER[b]);
  const kinds = $derived(editor.kinds);
  let rows = $state<ClassificationRule[]>([]);
  let saved = $state<ClassificationSettings>();
  let form: HTMLFormElement;
  let clipboard = $state<string>("INTERNAL"), uploads = $state<string>("CONFIDENTIAL");
  let saving = $state(false), error = $state(""), notice = $state("");
  $effect(() => {
    saved = editor.settings;
    rows = editor.settings.rules.map(rule => ({...rule}));
    clipboard = editor.settings.clipboard;
    uploads = editor.settings.uploads;
  });
  const scopes = (kind: string) => editor.selectors.filter(binding => binding.kind === kind);
  const bindingFor = (row: ClassificationRule) => editor.selectors.find(binding => binding.kind === row.kind && binding.scope === row.scope)!;
  function permitted(binding: RuleSelector, target: string) {
    const minimum = binding.minimums && Object.hasOwn(binding.minimums,target) ? binding.minimums[target] : undefined;
    return (binding.levels ?? levels).filter(level => !minimum || levels.indexOf(level) >= levels.indexOf(minimum));
  }
  function selectBinding(row: ClassificationRule, binding: RuleSelector) {
    row.kind = binding.kind;
    row.scope = binding.scope;
    if (binding.initialLevel) row.level = binding.initialLevel;
    row.target = binding.field && !binding.free ? binding.choices?.[0] ?? "" : "";
    constrain(row);
  }
  function changeScope(row: ClassificationRule, scope: string) {
    selectBinding(row, scopes(row.kind).find(binding => binding.scope === scope)!);
  }
  function constrain(row: ClassificationRule) {
    const available = permitted(bindingFor(row),row.target);
    if (!available.some(level => level === row.level)) row.level = available[0];
  }
  async function add() {
    rows.push({kind:kinds[0],scope:scopes(kinds[0])[0].scope,target:"",level:"INTERNAL"});
    await tick();
    form.querySelectorAll<HTMLSelectElement>('select[aria-label="Source type"]').item(rows.length - 1)?.focus();
  }

  onMount(()=>{
    function result(msg:Record<string,unknown>) {
      if (msg.type!=="update_result" || msg.section!=="classification" || !saving) return;
      saving=false;
      if (msg.valid) {
        saved=msg.settings as ClassificationSettings;
        clipboard=saved.clipboard; uploads=saved.uploads;
        rows=saved.rules.map(row=>({...row}));
        notice=msg.restartRequired ? "Saved. Restart the gateway to apply startup policies." : "Changes saved.";
      } else error=(msg.errors as {message:string}[])?.[0]?.message ?? "Could not save changes.";
    }
    function connection(message: Record<string,unknown>) {
      if (saving && message.type === "ws_disconnected") {
        saving=false;
        error="Connection lost. Reopen Classification to check whether the changes were saved.";
      }
    }
    onTopic("settings",result);
    onTopic("shell",connection);
    return ()=>{offTopic("settings",result);offTopic("shell",connection);};
  });
  function save(event: SubmitEvent) {
    event.preventDefault();
    const submitted = {rules:rows,clipboard,uploads};
    saving=true; error=""; notice="";
    send({topic:"settings",action:"update",payload:{section:"classification",values:{settings:submitted,previous:saved}}});
  }
</script>

<form bind:this={form} onsubmit={save}>
  <fieldset disabled={saving}>
  <section>
    <h2>Input defaults</h2>
    <div class="default-row">
      <label for="clipboard-class">Clipboard</label>
      <select id="clipboard-class" bind:value={clipboard}>{#if !levels.some(level => level === clipboard)}<option value={clipboard}>{clipboard} (invalid)</option>{/if}{#each levels as value}<option>{value}</option>{/each}</select>
    </div>
    <div class="default-row">
      <label for="upload-class">Uploads with an unknown source directory</label>
      <select id="upload-class" bind:value={uploads}>{#if !levels.some(level => level === uploads)}<option value={uploads}>{uploads} (invalid)</option>{/if}{#each levels as value}<option>{value}</option>{/each}</select>
    </div>
  </section>
  <section>
    <header>
      <h2>Classification rules</h2>
      <button type="button" class="btn btn-ghost" onclick={add}>Add rule</button>
    </header>
    {#if rows.length}
      <div class="columns" aria-hidden="true"><span>Source</span><span>Target</span><span>Classification</span></div>
    {/if}
    {#each rows as row, index (row)}
      {@const binding = bindingFor(row)}
      <div class="rule">
        <select aria-label="Source type" value={row.kind} onchange={event => selectBinding(row, scopes(event.currentTarget.value)[0])}>
          {#each kinds as kind}<option value={kind} disabled={scopes(kind).length === 0}>{kind}</option>{/each}
        </select>
        <div class="target">
          {#if binding.scope}
            <select aria-label={binding.scopeLabel ?? row.kind} value={row.scope} onchange={event => changeScope(row,event.currentTarget.value)}>
              {#each scopes(row.kind) as source}<option value={source.scope}>{source.scope}</option>{/each}
            </select>
          {/if}
          {#if binding.field}
            {#if binding.free}
              <input aria-label={binding.field} placeholder={binding.field} required bind:value={row.target}
                oninput={() => queueMicrotask(() => constrain(row))}
                list={binding.choices?.length ? "rule-options-"+index : undefined} />
              {#if binding.choices?.length}
                <datalist id={"rule-options-"+index}>{#each binding.choices as choice}<option value={choice}></option>{/each}</datalist>
              {/if}
            {:else}
              <select aria-label={binding.field} required bind:value={row.target} onchange={() => queueMicrotask(() => constrain(row))}>
                {#if row.target && !binding.choices?.includes(row.target)}<option value={row.target}>{row.target}</option>{/if}
                {#each binding.choices ?? [] as choice}<option>{choice}</option>{/each}
              </select>
            {/if}
          {/if}
        </div>
        <select aria-label={'Classification for '+(row.target || row.scope || row.kind)} bind:value={row.level}>
          {#if !permitted(binding,row.target).some(level => level === row.level)}<option value={row.level}>{row.level} (invalid)</option>{/if}
          {#each permitted(binding,row.target) as value}<option>{value}</option>{/each}
        </select>
        <button type="button" class="remove" disabled={binding.required} aria-label={'Remove '+(row.target || row.scope || row.kind)+' rule'} title="Remove rule" onclick={()=>rows.splice(rows.indexOf(row),1)}>×</button>
      </div>
    {/each}
  </section>
  </fieldset>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if notice}<div role="status">{notice}</div>{/if}
  <button class="btn btn-primary save" disabled={saving || getConnectionState() !== "connected"}>{saving ? "Saving…" : "Save changes"}</button>
</form>
<style>
  form { width:100%;max-width:52rem;box-sizing:border-box;padding:var(--screen-inset);container-type:inline-size; }
  fieldset { border:0; margin:0; padding:0; min-width:0; }
  section { padding-block:var(--space-4);border-bottom:1px solid var(--border); }
  section:first-child { padding-top:0; }
  header,.default-row { display:flex;align-items:center;justify-content:space-between;gap:var(--space-3); }
  h2 { font-size:var(--text-section);font-weight:600; }
  .default-row,.columns,.rule { margin-top:var(--space-2); }
  .columns,.rule { display:grid;grid-template-columns:10rem minmax(0,1fr) 10rem 2rem;align-items:center;gap:var(--space-2); }
  .target { display:flex;flex-wrap:wrap;gap:var(--space-1);min-width:0; }
  .target > :is(input,select) { flex:1 1 8rem; }
  .columns { color:var(--fg2);font-size:var(--text-meta); }
  select,input { width:100%;min-width:0;min-height:36px;border:1px solid var(--border);border-radius:var(--radius);background:var(--bg2);color:var(--fg);padding:var(--space-1) var(--space-2); }
  .default-row select { flex:0 0 10rem; }
  .remove { color:var(--status-red);min-height:32px;border-radius:var(--radius-sm);font-size:var(--text-section); }
  .remove:hover { background:var(--surface-danger); }
  .save { margin-top:var(--space-4); }
  p { color:var(--status-red); }
  @container (max-width: 35rem) {
    .rule { grid-template-columns:minmax(0,1fr) minmax(0,1fr) 2rem; row-gap:var(--space-1); }
    .rule .target { grid-column:2/-1; }
    .rule select:nth-child(3) { grid-column:1/3; }
    .columns { display:none; }
    .default-row { align-items:start;flex-direction:column; }
    .default-row select { flex:auto; }
  }
</style>
