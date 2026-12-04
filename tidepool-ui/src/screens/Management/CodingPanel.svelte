<script lang="ts">
  import { onMount } from "svelte";
  import { isConnected, offTopic, onTopic, send } from "../../lib/stores/websocket.svelte.js";

  type Project = { id: string; classification: string };
  type Request = { action: string; [key: string]: unknown };
  let projects = $state<Project[]>([]);
  let project = $state("");
  let worktree = $state("main");
  let mode = $state("");
  let model = $state("");
  let directory = $state("");
  let prompt = $state("");
  let attachment = $state<{ name: string; contents: string }>();
  let session = $state("");
  let sessions = $state<string[]>([]);
  let snapshot = $state("");
  let snapshots = $state<string[]>([]);
  let response = $state("");
  let problem = $state("");
  let usage = $state("");
  let files = $state<string[]>([]);
  let path = $state("");
  let from = $state(1);
  let to = $state(50);
  let command = $state("");
  let availableCommands = $state<string[]>([]);
  let checks = $state<string[]>([]);
  let jobs = $state<{ id: string; status: string; result?: { text: string; snapshot?: string } }[]>([]);
  let patch = $state<unknown[]>();
  let argumentsJson = $state("{}");
  let pending = $state<Request>();
  let received = false;
  let queue = $state<Request[]>([]);

  function baseRequest(action: string, options: Record<string, unknown> = {}): Request {
    return { action, project, worktree, session: session || undefined, ...options };
  }
  function dispatch(request: Request) {
    if (!isConnected()) { problem = "Gateway disconnected."; return; }
    if (pending) return;
    pending = request;
    received = false;
    problem = "";
    send({ topic: "chat", type: "coding", request });
  }
  function request(action: string, options: Record<string, unknown> = {}) {
    dispatch(baseRequest(action, options));
  }
  function checkoutChanged() {
    session = "";
    sessions = [];
    snapshot = "";
    snapshots = [];
    files = [];
    availableCommands = [];
    checks = [];
    jobs = [];
    patch = undefined;
    response = "";
    usage = "";
  }
  function acceptPrompt(steer = false) {
    const text = prompt.trim();
    if (!text || !project || queue.length >= 10) return;
    const message = attachment
      ? `${text}\n\nAttached text file ${JSON.stringify(attachment.name)}\n\n${attachment.contents}`
      : text;
    if (steer && pending?.action === "run" && session && message.length <= 8000) {
      send({ topic: "chat", type: "coding", request: baseRequest("steer", { prompt: message }) });
      prompt = "";
      attachment = undefined;
      return;
    }
    const next = baseRequest("run", { prompt: message, mode: mode || undefined, model: model || undefined, directory: directory || undefined });
    prompt = "";
    attachment = undefined;
    if (pending) {
      queue = [...queue, next];
    } else dispatch(next);
  }
  function download(text: string) {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
    link.href = url;
    link.download = `triggerfish-session-${session}.json`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function readUpload(file: File | undefined, type: "transcript" | "patch" | "attachment") {
    if (!file) return;
    try {
      if (file.size > (type === "patch" ? 128000 : type === "transcript" ? 96000 : 24000)) throw new Error("File exceeds the project upload limit.");
      const contents = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
      if (type === "transcript") request("import", { transcript: JSON.parse(contents) });
      else if (type === "patch") {
        const files: unknown = JSON.parse(contents);
        if (!Array.isArray(files)) throw new Error("Supply an array of file edits.");
        patch = files;
      } else attachment = { name: file.name, contents };
    } catch (error) { problem = String(error); }
  }
  function receive(event: Record<string, unknown>) {
    const current = pending;
    if (!current) return;
    if (event.type === "error") { problem = String(event.message); received = true; }
    if (event.type === "coding_started" && typeof event.session === "string") {
      session = event.session;
      if (!sessions.includes(session)) sessions = [...sessions, session];
    }
    if (event.type === "coding_steered") usage = "Guidance queued for the next model step.";
    if (event.type === "coding_result") {
      received = true;
      const text = String(event.text ?? "");
      if (typeof event.snapshot === "string") snapshot = event.snapshot;
      if (event.usage) {
        const stats = event.usage as { inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; reasoningTokens?: number; reportedCostUsd?: number };
        usage = `${stats.inputTokens ?? 0} input · ${stats.outputTokens ?? 0} output`
          + (stats.cachedInputTokens === undefined ? "" : ` · ${stats.cachedInputTokens} cached`)
          + (stats.reasoningTokens === undefined ? "" : ` · ${stats.reasoningTokens} reasoning`)
          + (stats.reportedCostUsd === undefined ? "" : ` · $${stats.reportedCostUsd.toFixed(4)} reported`)
          + (typeof event.elapsedMs === "number" ? ` · ${(event.elapsedMs / 1000).toFixed(1)}s` : "");
      }
      switch (current.action) {
        case "list":
          projects = JSON.parse(text) as Project[];
          if (!project) project = projects[0]?.id ?? "";
          break;
        case "sessions":
          sessions = (JSON.parse(text) as { sessions: string[] }).sessions;
          break;
        case "import":
        case "fork": {
          session = (JSON.parse(text) as { session: string }).session;
          if (!sessions.includes(session)) sessions = [...sessions, session];
          response = current.action === "fork" ? "Session forked." : "Session imported.";
          break;
        }
        case "history":
          response = (JSON.parse(text) as { entries: { role: string; content: string }[] }).entries
            .map(({ role, content }) => `${role}\n${content}`).join("\n\n");
          break;
        case "export": download(text); break;
        case "files": files = JSON.parse(text) as string[]; break;
        case "commands": availableCommands = JSON.parse(text) as string[]; break;
        case "checks": checks = JSON.parse(text) as string[]; break;
        case "snapshots": snapshots = JSON.parse(text).snapshots; break;
        case "jobs":
        case "cancel_job": jobs = JSON.parse(text).jobs; break;
        case "command":
          if (current.background) response = `Background job ${(JSON.parse(text) as { job: string }).job}`;
          else response = text;
          break;
        case "usage": response = JSON.stringify(JSON.parse(text), null, 2); break;
        default: response = text;
      }
    }
    if (event.type === "turn_end") {
      if (!received && !queue.length) problem = "Project action ended without a result.";
      pending = undefined;
      const next = queue[0];
      if (next) {
        queue = queue.slice(1);
        dispatch({ ...next, session: next.session ?? (next.project === project && next.worktree === worktree ? session || undefined : undefined) });
      }
    }
  }

  onMount(() => {
    const socket = (event: Record<string, unknown>) => {
      if (event.type === "ws_connected") request("list");
      if (event.type === "ws_disconnected") { pending = undefined; queue = []; }
    };
    onTopic("coding", receive);
    onTopic("shell", socket);
    if (isConnected()) request("list");
    return () => {
      offTopic("coding", receive);
      offTopic("shell", socket);
    };
  });
</script>

<section class="management-panel" aria-label="Coding projects">
  <div class="management-actions">
    <label>Project
      <select bind:value={project} onchange={checkoutChanged} disabled={!!pending}>
        {#each projects as entry}<option value={entry.id}>{entry.id} · {entry.classification}</option>{/each}
      </select>
    </label>
    <label>Worktree <input bind:value={worktree} onchange={checkoutChanged} disabled={!!pending} maxlength="48" /></label>
    <button type="button" onclick={() => request("list")} disabled={!!pending}>Refresh projects</button>
    {#each ["prepare", "worktrees", "status", "diff"] as action}
      <button type="button" disabled={!!pending || !project} onclick={() => request(action)}>{action}</button>
    {/each}
    <button type="button" disabled={!!pending || !project || worktree === "main"} onclick={() => {
      if (confirm(`Remove clean worktree ${worktree}?`)) request("remove");
    }}>Remove worktree</button>
  </div>
  <div class="management-actions session-actions">
    <button type="button" disabled={!!pending || !project} onclick={() => request("sessions")}>Load sessions</button>
    <button type="button" disabled={!!pending || !project} aria-pressed={!session} onclick={() => { session = ""; response = ""; }}>New session</button>
    {#each sessions as id}
      <button type="button" disabled={!!pending} aria-pressed={session === id} title={id} onclick={() => { session = id; request("history"); }}>{id.slice(0, 8)}</button>
    {/each}
    <button type="button" disabled={!!pending || !session} onclick={() => request("fork")}>Fork session</button>
    <button type="button" disabled={!!pending || !project} onclick={() => request("usage")}>{session ? "Session usage" : "Worktree usage"}</button>
    <button type="button" disabled={!!pending || !session} onclick={() => request("export")}>Export sanitized</button>
    <button type="button" disabled={!!pending || !session} onclick={() => { if (confirm("Export the full transcript to this browser?")) request("export", { full: true }); }}>Export full</button>
    <label>Import transcript <input type="file" accept=".json,application/json" disabled={!!pending || !project} onchange={(event) => {
      void readUpload(event.currentTarget.files?.[0], "transcript"); event.currentTarget.value = "";
    }} /></label>
  </div>
  <div class="management-actions session-actions">
    <label>Repository path <input list="project-file-completions" bind:value={path} maxlength="1024" /></label>
    <datalist id="project-file-completions">{#each files as file}<option value={file}></option>{/each}</datalist>
    <button type="button" disabled={!!pending || !project} onclick={() => request("files", { prefix: path })}>Find paths</button>
    <label>First line <input type="number" min="1" bind:value={from} /></label>
    <label>Last line <input type="number" min="1" bind:value={to} /></label>
    <button type="button" disabled={!!pending || !path} onclick={() => request("preview", { path, start: from, end: to })}>Preview</button>
    <button type="button" disabled={!path} onclick={() => { prompt += ` @${JSON.stringify(path)}#L${from}-L${to}`; }}>Insert file reference</button>
    <button type="button" disabled={!path} onclick={() => void navigator.clipboard.writeText(`${path}:${from}`).catch(() => { problem = "Clipboard unavailable."; })}>Copy editor location</button>
  </div>
  <form class="session-actions" onsubmit={(event) => { event.preventDefault(); acceptPrompt(); }}>
    <div class="management-actions">
      <label>Agent mode <select bind:value={mode}><option value="">Project default</option><option value="build">Build</option><option value="plan">Plan</option></select></label>
      <label>Model <input bind:value={model} placeholder="Project default" /></label>
      <label>Instruction directory <input bind:value={directory} placeholder="Repository root" /></label>
      <label>Attach text <input type="file" onchange={(event) => { void readUpload(event.currentTarget.files?.[0], "attachment"); event.currentTarget.value = ""; }} /></label>
      {#if attachment}<button type="button" onclick={() => attachment = undefined}>Remove {attachment.name}</button>{/if}
    </div>
    <label>Project prompt <textarea rows="4" maxlength="75000" bind:value={prompt}></textarea></label>
    <div class="management-actions">
      <button type="submit" disabled={!project || !prompt.trim() || queue.length >= 10}>{pending ? "Queue prompt" : "Run prompt"}</button>
      {#if pending?.action === "run"}
        <button type="button" disabled={!session || !prompt.trim() || prompt.length > 8000 || !!attachment} onclick={() => acceptPrompt(true)}>Steer current turn</button>
        <button type="button" onclick={() => send({ topic: "chat", type: "cancel" })}>Cancel turn</button>
      {/if}
      {#if queue.length}
        <button type="button" onclick={() => queue = []}>Clear queued prompts ({queue.length})</button>
      {/if}
    </div>
  </form>
  <div class="management-actions session-actions">
    <button type="button" disabled={!!pending || !project} onclick={() => request("commands")}>Load commands</button>
    {#if availableCommands.length}
      <label>Project command <select bind:value={command}><option value="">Select</option>{#each availableCommands as name}<option value={name}>{name}</option>{/each}</select></label>
      <label>Arguments (JSON) <input bind:value={argumentsJson} /></label>
      <button type="button" disabled={!!pending || !command} onclick={() => {
        try { request("command", { command, arguments: JSON.parse(argumentsJson), mode: mode || undefined, model: model || undefined, directory: directory || undefined }); }
        catch { problem = "Enter a valid JSON argument object."; }
      }}>Run command</button>
      <button type="button" disabled={!!pending || !command} onclick={() => {
        try { request("command", { command, arguments: JSON.parse(argumentsJson), background: true, mode: mode || undefined, model: model || undefined, directory: directory || undefined }); }
        catch { problem = "Enter a valid JSON argument object."; }
      }}>Run in background</button>
    {/if}
    <button type="button" disabled={!!pending || !project} onclick={() => request("jobs")}>Load background jobs</button>
    {#each jobs as job}
      <span>{job.id.slice(0, 8)} · {job.status}</span>
      {#if job.status === "running"}
        <button type="button" disabled={!!pending} onclick={() => request("cancel_job", { job: job.id })}>Cancel job</button>
      {:else if job.result}
        <button type="button" onclick={() => { response = job.result?.text ?? ""; snapshot = job.result?.snapshot ?? ""; }}>View result</button>
      {/if}
    {/each}
  </div>
  <div class="management-actions session-actions">
    <button type="button" disabled={!!pending || !project} onclick={() => request("checks")}>Load project checks</button>
    {#each checks as check}<button type="button" disabled={!!pending} onclick={() => request("check", { check })}>Run {check} check</button>{/each}
    <label>Patch JSON <input type="file" accept=".json,application/json" disabled={!!pending || !project} onchange={(event) => {
      void readUpload(event.currentTarget.files?.[0], "patch"); event.currentTarget.value = "";
    }} /></label>
    {#if patch}
      <button type="button" disabled={!!pending} onclick={() => request("patch", { files: patch })}>Preview patch</button>
      <button type="button" disabled={!!pending} onclick={() => { if (confirm("Apply this patch to the current worktree?")) request("patch", { files: patch, apply: true }); }}>Apply patch</button>
    {/if}
  </div>
  <div class="management-actions session-actions">
    <label>Snapshot <input list="project-snapshot-options" bind:value={snapshot} /></label>
    <datalist id="project-snapshot-options">{#each snapshots as id}<option value={id}></option>{/each}</datalist>
    <button type="button" disabled={!!pending || !project} onclick={() => request("snapshots")}>Load snapshots</button>
    {#each ["undo", "redo"] as action}
      <button type="button" disabled={!!pending || !snapshot} onclick={() => request(action, { snapshot })}>Preview {action}</button>
      <button type="button" disabled={!!pending || !snapshot} onclick={() => { if (confirm(`Apply ${action} to the current worktree?`)) request(action, { snapshot, apply: true }); }}>Apply {action}</button>
    {/each}
  </div>
  {#if pending}<p role="status">Running {pending.action}…</p>{/if}
  {#if problem}<p role="alert">{problem}</p>{/if}
  {#if usage}<p>{usage}</p>{/if}
  {#if response}<pre>{response}</pre>{/if}
</section>

<style>
  .session-actions { margin-block: .75rem; }
  textarea { width: 100%; margin-bottom: .5rem; resize: vertical; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; padding: .8rem; background: var(--bg2); max-height: 34rem; overflow: auto; }
</style>
