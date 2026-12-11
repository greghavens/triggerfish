<script lang="ts">
  import { onMount, untrack } from "svelte";
  import { Terminal } from "@xterm/xterm";
  import { FitAddon } from "@xterm/addon-fit";
  import "@xterm/xterm/css/xterm.css";
  import { tidepoolSocketUrl } from "../../lib/stores/websocket.svelte.js";

  type InitialInput = Input & { current: () => boolean };
  let selection: {
    project: string;
    worktree: string;
    session?: string;
    launchId?: number;
    takeInitialInput?: (id: number) => InitialInput | undefined;
  } = $props();
  // The keyed panel owns this scope through teardown, including its final close.
  const { project, worktree, session = "", launchId } = untrack(() => ({
    project: selection.project, worktree: selection.worktree, session: selection.session,
    launchId: selection.launchId,
  }));

  type Action = "terminal_open" | "terminal_read" | "terminal_write" | "terminal_resize" | "terminal_close" | "terminal_list";
  type Listed = { terminal: string; running: boolean; idleMs?: number };
  type TerminalResult = {
    terminal: string; running: boolean; output?: string; cursor?: number; more?: boolean; exitCode?: number;
    lost?: boolean; terminals?: Listed[];
  };
  type Input = { input: string; clipboard?: true };
  const inputLimit = 16_384;
  const initialPollInterval = 500;
  let pollInterval = initialPollInterval;
  const frameTimeout = 45_000;
  const encoder = new TextEncoder();

  let surface: HTMLDivElement;
  let view: Terminal | undefined;
  let fit: FitAddon | undefined;
  let socket: WebSocket | undefined;
  let terminalId = $state<string>();
  // "" attaches to the session's most recent PTY, "new" opens one, otherwise an exact PTY ID.
  let attachTarget = "";
  let listRequested = false;
  let inventory = $state<Listed[]>([]);
  let cursor = 0;
  let sentSize: { rows: number; cols: number } | undefined;
  let pending: Action | undefined;
  let result: TerminalResult | undefined;
  let failure = "";
  let poll: ReturnType<typeof setTimeout> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let closeAfterReconnect = false;
  let disposing = false;
  let paste = false;
  const inputQueue: Input[] = [];
  let initialInput: InitialInput | undefined;
  let phase = $state<"opening" | "running" | "reconnecting" | "closing" | "closed">("opening");
  let status = $state("Opening terminal…");
  let problem = $state("");

  function fitView() {
    const size = fit?.proposeDimensions();
    if (!view || !size || !surface.clientWidth || !surface.clientHeight) return;
    view.resize(Math.max(2, Math.min(240, size.cols)), Math.max(2, Math.min(100, size.rows)));
  }

  function sendSize() {
    if (!view || phase !== "running" || pending || socket?.readyState !== WebSocket.OPEN ||
        (sentSize?.rows === view.rows && sentSize.cols === view.cols)) return false;
    sentSize = { rows: view.rows, cols: view.cols };
    dispatch("terminal_resize", sentSize);
    return true;
  }

  function disconnect() {
    clearTimeout(poll);
    clearTimeout(timeout);
    clearTimeout(reconnect);
    poll = timeout = reconnect = undefined;
    pending = undefined;
    sentSize = undefined;
    if (socket) {
      socket.onclose = null;
      socket.close();
      socket = undefined;
    }
  }

  function closed(message: string, error = "") {
    disconnect();
    terminalId = undefined;
    initialInput = undefined;
    inputQueue.length = 0;
    phase = "closed";
    status = message;
    problem = error;
    if (view) view.options.disableStdin = true;
  }

  function connect(recovering = false) {
    if (socket) return;
    const connection = new WebSocket(tidepoolSocketUrl());
    socket = connection;
    timeout = setTimeout(() => {
      closed("Terminal disconnected.", "The gateway did not open the terminal connection.");
    }, frameTimeout);
    connection.onopen = () => {
      clearTimeout(timeout);
      if (phase === "closing") dispatch("terminal_close");
      else if (recovering) dispatch("terminal_read", { cursor });
      else if (session && attachTarget !== "new") dispatch("terminal_list");
      else if (view) {
        fitView();
        sentSize = { rows: view.rows, cols: view.cols };
        dispatch("terminal_open", sentSize);
      }
    };
    connection.onmessage = ({ data }) => {
      if (typeof data !== "string" || !pending) return;
      try {
        const event = JSON.parse(data) as Record<string, unknown>;
        if (event.topic !== "coding") return;
        if (event.type === "coding_result") result = JSON.parse(String(event.text)) as TerminalResult;
        if (event.type === "error") failure = String(event.message);
        if (event.type === "turn_end") settle();
      } catch {
        closed("Terminal disconnected.", "The gateway sent an invalid terminal response.");
      }
    };
    connection.onclose = ({ code }) => {
      disconnect();
      initialInput = undefined;
      inputQueue.length = 0;
      if (code === 4401 || code === 4410 || !terminalId) {
        closed("Terminal disconnected.", phase === "closing" ? "" : "The gateway connection closed.");
        return;
      }
      if (view) view.options.disableStdin = true;
      if (phase === "closing") {
        if (!closeAfterReconnect) {
          closeAfterReconnect = true;
          connect(true);
        } else closed("Terminal disconnected.", "The gateway connection closed before the terminal stopped.");
        return;
      }
      phase = "reconnecting";
      status = "Reconnecting terminal…";
      reconnect = setTimeout(() => {
        reconnect = undefined;
        connect(true);
      }, 1000);
    };
  }

  function dispatch(action: Action, options: Record<string, unknown> = {}) {
    if (pending || socket?.readyState !== WebSocket.OPEN) return;
    clearTimeout(poll);
    pending = action;
    result = undefined;
    failure = "";
    socket.send(JSON.stringify({
      topic: "chat",
      type: "coding",
      request: {
        action, project, worktree, ...(session && { session }),
        ...(action !== "terminal_list" && { terminal: terminalId }), ...options,
      },
    }));
    timeout = setTimeout(() => closed("Terminal disconnected.", "The gateway did not answer the terminal request."), frameTimeout);
  }

  function settle() {
    clearTimeout(timeout);
    const action = pending;
    const reply = result;
    pending = undefined;
    if (action === "terminal_list") {
      listed(reply);
      return;
    }
    if (!reply || typeof reply.terminal !== "string" ||
      terminalId && reply.terminal !== terminalId || typeof reply.running !== "boolean") {
      if (action === "terminal_write" && failure && phase === "running") {
        problem = failure;
        inputQueue.length = 0;
        dispatch("terminal_read", { cursor });
      } else closed("Terminal closed.", failure || "The terminal returned no result.");
      return;
    }
    const forget = () => inventory = inventory.filter(entry => entry.terminal !== reply.terminal);
    if (reply.lost === true) {
      // The PTY no longer exists; a dropped socket instead resumes in "reconnecting".
      forget();
      closed("Terminal lost.", "The terminal process is no longer available.");
      return;
    }
    terminalId = reply.terminal;
    if (action === "terminal_open" && session &&
        !inventory.some(entry => entry.terminal === reply.terminal)) {
      inventory = [...inventory, { terminal: reply.terminal, running: true }];
    }
    // Each read rechecks repository access. Back off when the shell is idle.
    pollInterval = action === "terminal_read" && !reply.output
      ? Math.min(15_000, 2 * pollInterval) : initialPollInterval;
    if (typeof reply.output === "string") view?.write(reply.output);
    if (typeof reply.cursor === "number") cursor = reply.cursor;
    const controlReply = action === "terminal_write" || action === "terminal_resize";
    if (action === "terminal_close" || (!reply.running && !reply.more && !controlReply)) {
      forget();
      closed(reply.exitCode === undefined ? "Terminal closed." : `Terminal exited (${reply.exitCode}).`);
      return;
    }
    if (phase === "closing") {
      dispatch("terminal_close");
      return;
    }
    if (!reply.running && reply.more) {
      dispatch("terminal_read", { cursor });
      return;
    }
    if (phase !== "running") {
      phase = "running";
      status = "";
      if (view) view.options.disableStdin = false;
      if (action === "terminal_open" && initialInput) {
        const { current, ...input } = initialInput;
        initialInput = undefined;
        if (disposing || !current()) {
          stop();
          return;
        }
        // The newly opened shell receives this input once. Writes are never replayed.
        dispatch("terminal_write", input);
        view?.focus();
        return;
      }
      if (action === "terminal_open" && !disposing) view?.focus();
    }
    if (controlReply) dispatch("terminal_read", { cursor });
    else if (sendSize()) return;
    else if (inputQueue.length) sendInput();
    else if (reply.more) dispatch("terminal_read", { cursor });
    else if (listRequested) refresh();
    else poll = setTimeout(() => dispatch("terminal_read", { cursor }), pollInterval);
  }

  function listed(reply: TerminalResult | undefined) {
    const terminals = reply?.terminals;
    if (!Array.isArray(terminals) || terminals.some(entry =>
      typeof entry?.terminal !== "string" || typeof entry.running !== "boolean")) {
      listRequested = false;
      // A failed refresh leaves the attached terminal running.
      if (phase === "running") {
        problem = failure || "The terminal list is unavailable.";
        poll = setTimeout(() => dispatch("terminal_read", { cursor }), pollInterval);
      } else closed("Terminal closed.", failure || "The terminal list is unavailable.");
      return;
    }
    listRequested = false;
    inventory = terminals.map(({ terminal, running, idleMs }) => ({ terminal, running, idleMs }));
    if (phase === "running") {
      poll = setTimeout(() => dispatch("terminal_read", { cursor }), pollInterval);
      return;
    }
    if (phase === "closing") {
      if (terminalId) dispatch("terminal_close");
      else closed("Terminal closed.");
      return;
    }
    const recent = [...terminals].filter(entry => entry.running)
      .sort((a, b) => (a.idleMs ?? 0) - (b.idleMs ?? 0))[0];
    const target = attachTarget ? terminals.find(entry => entry.terminal === attachTarget) : recent;
    if (attachTarget && !target) {
      closed("Terminal lost.", "The terminal process is no longer available.");
      return;
    }
    if (target) {
      // Attach by replaying retained output from the start; shell input is never replayed.
      terminalId = target.terminal;
      cursor = 0;
      status = "Attaching terminal…";
      view?.reset();
      dispatch("terminal_read", { cursor });
    } else if (view) {
      fitView();
      sentSize = { rows: view.rows, cols: view.cols };
      dispatch("terminal_open", sentSize);
    }
  }

  function refresh() {
    if (!session) return;
    listRequested = true;
    if (phase === "running" && !pending && socket?.readyState === WebSocket.OPEN) dispatch("terminal_list");
  }

  function sendInput() {
    if (phase !== "running" || pending || socket?.readyState !== WebSocket.OPEN) return;
    const next = inputQueue.shift();
    if (next) dispatch("terminal_write", next);
  }

  function queueInput(data: string) {
    if (phase !== "running" || !data) return;
    if (encoder.encode(data).length > inputLimit) {
      problem = "Terminal input is limited to 16 KiB per entry.";
      return;
    }
    const clipboard = paste ? true : undefined;
    const last = inputQueue.at(-1);
    if (last && last.clipboard === clipboard && encoder.encode(last.input + data).length <= inputLimit) {
      last.input += data;
    } else if (inputQueue.length < 16) inputQueue.push({ input: data, clipboard });
    else {
      problem = "Wait for pending terminal input before sending more.";
      return;
    }
    problem = "";
    sendInput();
  }

  function pasteInput(event: ClipboardEvent) {
    event.preventDefault();
    event.stopImmediatePropagation();
    const text = event.clipboardData?.getData("text/plain");
    if (!text || !view || phase !== "running") return;
    paste = true;
    try { view.paste(text); }
    finally { paste = false; }
  }

  function start(target = "") {
    // Switching only detaches this client; the previous PTY keeps running.
    disconnect();
    terminalId = undefined;
    attachTarget = target;
    listRequested = false;
    inputQueue.length = 0;
    cursor = 0;
    closeAfterReconnect = false;
    problem = "";
    phase = "opening";
    status = "Opening terminal…";
    if (view) view.options.disableStdin = true;
    view?.reset();
    connect();
  }

  function choose(event: Event) {
    const id = (event.currentTarget as HTMLSelectElement).value;
    if (id && id !== terminalId && phase !== "closing") start(id);
  }

  function stop() {
    clearTimeout(poll);
    clearTimeout(reconnect);
    inputQueue.length = 0;
    if (view) view.options.disableStdin = true;
    phase = "closing";
    status = "Closing terminal…";
    if (pending) return;
    if (!terminalId) closed("Terminal closed.");
    else if (!socket) {
      closeAfterReconnect = true;
      connect(true);
    } else dispatch("terminal_close");
  }

  onMount(() => {
    const css = getComputedStyle(surface);
    const token = (name: string) => css.getPropertyValue(name).trim();
    const emulator = new Terminal({
      fontFamily: token("--font-mono"),
      fontSize: parseFloat(token("--text-control")),
      theme: {
        background: token("--bg"),
        foreground: token("--fg"),
        cursor: token("--accent"),
      },
      scrollback: 1000,
      screenReaderMode: true,
      disableStdin: true,
      linkHandler: { activate: () => {} },
    });
    view = emulator;
    fit = new FitAddon();
    emulator.loadAddon(fit);
    emulator.open(surface);
    emulator.textarea?.setAttribute("aria-label", "Workspace terminal input");
    emulator.parser.registerOscHandler(8, () => true);
    emulator.parser.registerOscHandler(52, () => true);
    emulator.attachCustomKeyEventHandler(event =>
      !(event.key === "Tab" && event.shiftKey) &&
      !(event.key.toLowerCase() === "c" && (event.ctrlKey || event.metaKey) && emulator.hasSelection())
    );
    emulator.onData(queueInput);
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(resizeFrame);
      resizeFrame = requestAnimationFrame(() => { fitView(); sendSize(); });
    });
    observer.observe(surface);
    surface.addEventListener("paste", pasteInput, true);
    if (session && launchId !== undefined) initialInput = selection.takeInitialInput?.(launchId);
    start(initialInput ? "new" : "");
    return () => {
      observer.disconnect();
      cancelAnimationFrame(resizeFrame);
      disposing = true;
      // An unsubmitted composer command is discarded. Session PTYs that
      // already received input can be reopened like any other session PTY.
      if (initialInput) {
        initialInput = undefined;
        stop();
      } else if (session && phase !== "closing") disconnect();
      else if (phase !== "closed") stop();
      surface.removeEventListener("paste", pasteInput, true);
      emulator.dispose();
      view = undefined;
      fit = undefined;
    };
  });
</script>

<section class="terminal" aria-label="Workspace terminal">
  <div class="terminal-controls">
    {#if phase === "closed"}
      <button class="btn" type="button" onclick={() => start()}>Start</button>
    {:else}
      <button class="btn" type="button" onclick={stop} disabled={phase === "closing"}>Stop</button>
    {/if}
    {#if session}
      {#if inventory.length}
        <select aria-label="Terminals" value={terminalId ?? ""} onchange={choose} disabled={phase === "closing"}>
          {#if !terminalId}<option value="" disabled>—</option>{/if}
          {#each inventory as entry, index (entry.terminal)}
            <option value={entry.terminal} title={entry.terminal}>{index + 1}</option>
          {/each}
        </select>
      {/if}
      <button class="btn" type="button" onclick={() => start("new")} disabled={phase === "closing" || phase === "opening"}>New</button>
      <button class="btn" type="button" onclick={refresh} disabled={phase !== "running"}>Refresh</button>
    {/if}
    {#if status}<span class="row-meta" role="status">{status}</span>{/if}
  </div>
  <div class="terminal-screen" bind:this={surface}></div>
  {#if problem}<p role="alert">{problem}</p>{/if}
</section>

<style>
  .terminal {
    min-width: 0;
    padding: var(--space-2);
    margin-block-end: var(--space-2);
    background: var(--bg2);
    border: 1px solid var(--border);
    border-radius: var(--radius);
  }
  .terminal-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    margin-block-end: var(--space-2);
  }
  .terminal-screen {
    height: var(--code-terminal-height);
    overflow: auto;
    background: var(--bg);
  }
  .terminal-screen:focus-within {
    outline: 1px solid var(--accent);
    outline-offset: 2px;
  }
</style>
