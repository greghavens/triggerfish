import { isConnected, offTopic, onTopic, send } from "./websocket.svelte.js";

/** Open a selected conversation on the authenticated owner connection. */
export function requestConversationOpen(kind: "chat" | "code", location: Record<string, unknown>) {
  send({ topic: "chats", action: "open", ...(kind === "code" && { kind }), ...location });
}

type ConversationLocation = Readonly<Record<string, string | undefined>>;

/**
 * Conversations already opened on the current owner connection, shared by
 * Chat and Code. Entries never outlive that connection: a disconnect drops
 * them all, so nothing is shown across a reconnect or re-authorization.
 */
const openedConversations = new Map<string, { kind: "chat" | "code"; location: ConversationLocation; value: unknown }>();

function openedKey(kind: "chat" | "code", location: ConversationLocation) {
  return JSON.stringify([kind, ...Object.keys(location).sort().map(name => [name, location[name] ?? null])]);
}

/** Keep an authorized, opened conversation for reselection on this owner connection. */
export function rememberOpenedConversation(kind: "chat" | "code", location: ConversationLocation, value: unknown) {
  if (!isConnected()) return;
  const key = openedKey(kind, location);
  openedConversations.set(key, { kind, location: { ...location }, value });
}

export function forgetOpenedConversation(kind: "chat" | "code", location: ConversationLocation) {
  openedConversations.delete(openedKey(kind, location));
}

/** Drop opened conversations of one kind that are no longer authorized. */
export function retainOpenedConversations(kind: "chat" | "code", authorized: (location: ConversationLocation) => boolean) {
  for (const [key, entry] of openedConversations) {
    if (entry.kind === kind && !authorized(entry.location)) openedConversations.delete(key);
  }
}

/**
 * The one selection path for Chat and Code: a conversation this owner
 * connection already opened is shown immediately; otherwise it is opened.
 * Returns whether the opened copy was shown.
 */
export function selectConversation<T>(
  kind: "chat" | "code",
  location: ConversationLocation,
  show: (opened: T) => void,
  open: () => void,
): boolean {
  const key = openedKey(kind, location);
  const entry = isConnected() ? openedConversations.get(key) : undefined;
  if (!entry) {
    open();
    return false;
  }
  show(entry.value as T);
  return true;
}

onTopic("shell", event => {
  if (event.type === "ws_disconnected") openedConversations.clear();
});

export function openCodeConversation<T>(
  scope: { project: string; worktree: string; session: string; classification?: string },
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => fail(Error("The gateway did not answer.")), 45_000);
    function cleanup() {
      clearTimeout(timeout);
      offTopic("chats", receive);
      offTopic("shell", connection);
      signal.removeEventListener("abort", abort);
    }
    function fail(error: unknown) { cleanup(); reject(error); }
    function abort() { fail(signal.reason); }
    function connection(event: Record<string, unknown>) {
      if (event.type === "ws_disconnected") fail(Error("Gateway disconnected."));
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId !== requestId || event.kind !== "code" ||
        event.project !== scope.project || event.worktree !== scope.worktree ||
        event.session !== scope.session || event.classification !== scope.classification) return;
      if (event.type !== "opened" || !event.history || typeof event.history !== "object") {
        fail(Error(typeof event.message === "string" ? event.message : "The Code session could not be opened."));
        return;
      }
      cleanup();
      resolve(event.history as T);
    }
    onTopic("chats", receive);
    onTopic("shell", connection);
    signal.addEventListener("abort", abort, { once: true });
    if (isConnected()) requestConversationOpen("code", { ...scope, requestId });
    else fail(Error("Gateway disconnected."));
  });
}

/** Both sidebar catalogs use the owner socket's authenticated Chats list action. */
export function listConversations<T>(kind: "chat" | "code", signal: AbortSignal): Promise<readonly T[]> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const requestId = crypto.randomUUID();
    const timeout = setTimeout(() => fail(Error("The gateway did not answer.")), 45_000);
    function cleanup() {
      clearTimeout(timeout);
      offTopic("chats", receive);
      signal.removeEventListener("abort", abort);
    }
    function fail(error: unknown) {
      cleanup();
      reject(error);
    }
    function abort() {
      fail(signal.reason);
    }
    function receive(event: Record<string, unknown>) {
      if (event.requestId !== requestId ||
        (event.kind !== kind && !(kind === "chat" && event.kind === undefined))) return;
      if (event.type !== "list" || !Array.isArray(event.records)) {
        fail(Error(typeof event.message === "string" ? event.message : "The gateway sent an invalid conversation list."));
        return;
      }
      cleanup();
      resolve(event.records);
    }
    onTopic("chats", receive);
    signal.addEventListener("abort", abort, { once: true });
    send({ topic: "chats", action: "list", kind, requestId });
  });
}

/** Shared owner-connection lifecycle for sidebar conversation metadata. */
export function createConversationHistory<T>(
  load: (signal: AbortSignal) => Promise<readonly T[]>,
  onLoaded?: (rows: readonly T[]) => void,
) {
  let rows = $state.raw<readonly T[]>([]);
  let problem = $state("");
  let inFlight: AbortController | undefined;
  let loading: Promise<void> | undefined;
  let loaded = false;
  let connectionEpoch = 0;

  function replace(next: readonly T[]) {
    rows = next;
    problem = "";
    loaded = true;
  }

  function refresh() {
    if (!isConnected()) return;
    inFlight?.abort();
    const controller = new AbortController();
    inFlight = controller;
    loading = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).then(next => {
      if (controller.signal.aborted || !isConnected()) return;
      replace(next);
      onLoaded?.(next);
    }).catch(error => {
      if (controller.signal.aborted) return;
      rows = [];
      loaded = false;
      problem = error instanceof Error ? error.message : "Conversation history could not be loaded.";
    }).finally(() => {
      if (inFlight === controller) {
        inFlight = undefined;
        loading = undefined;
      }
    });
  }

  /** Reopening a saved conversation joins the sidebar load for this connection. */
  async function read(signal: AbortSignal): Promise<readonly T[]> {
    signal.throwIfAborted();
    const epoch = connectionEpoch;
    if (!isConnected()) {
      await new Promise<void>((resolve, reject) => {
        function cleanup() {
          offTopic("shell", connected);
          signal.removeEventListener("abort", abort);
        }
        function connected(event: Record<string, unknown>) {
          if (event.type !== "ws_connected" && event.type !== "ws_disconnected") return;
          cleanup();
          resolve();
        }
        function abort() {
          cleanup();
          reject(signal.reason);
        }
        onTopic("shell", connected);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
    signal.throwIfAborted();
    if (connectionEpoch !== epoch || !isConnected()) return [];
    if (!loaded && !loading) refresh();
    // An explicit refresh may replace an earlier request while this caller waits.
    while (loading && !signal.aborted && connectionEpoch === epoch && isConnected()) await loading;
    signal.throwIfAborted();
    return connectionEpoch === epoch && isConnected() ? rows : [];
  }

  onTopic("shell", event => {
    if (event.type === "ws_connected") refresh();
    else if (event.type === "ws_disconnected") {
      connectionEpoch++;
      inFlight?.abort();
      inFlight = undefined;
      loading = undefined;
      replace([]);
      loaded = false;
    }
  });

  return {
    get rows() { return rows; },
    get problem() { return problem; },
    replace,
    refresh,
    read,
  };
}
