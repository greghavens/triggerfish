/**
 * The authenticated chat endpoint and session that received a socket message.
 * @module
 */

import { AsyncLocalStorage } from "node:async_hooks";

const route = new AsyncLocalStorage<{
  session: object;
  endpoint: object;
  current: () => boolean;
  supportsInteractiveCredentials: boolean;
}>();
const inProcess = () => true;
const otherSession = () => false;
const sessionBindings = new WeakMap<object, object>();

/** Network adapters keep the owner binding of the session they wrap. */
export function preserveChatSocketBinding<T extends object>(
  session: object,
  adapter: T,
): T {
  sessionBindings.set(adapter, sessionBindings.get(session) ?? session);
  return adapter;
}

export function withChatSocket<T>(
  session: object,
  authenticated: boolean,
  connected: () => boolean,
  handle: () => T,
  endpoint: object = connected,
  supportsInteractiveCredentials = false,
): T {
  return route.run(
    {
      session: sessionBindings.get(session) ?? session,
      endpoint,
      current: () => authenticated && connected(),
      supportsInteractiveCredentials,
    },
    handle,
  );
}

/** In-process callers have their own trusted session binding; socket callers also need an authenticated route. */
export function socketPermitsOwnerTools(session?: object): boolean {
  return captureOwnerSocket(session)();
}

/** Capture the initiating endpoint so asynchronous delivery cannot inherit a different socket. */
export function captureOwnerSocket(session?: object): () => boolean {
  const bound = route.getStore();
  if (!bound) return inProcess;
  if (session && (sessionBindings.get(session) ?? session) !== bound.session) {
    return otherSession;
  }
  return bound.current;
}

const scopedEndpoints = new WeakMap<object, WeakMap<object, object>>();
/** Return only an opaque identity. A browser implementation never receives the socket itself. */
export function ownerEndpointIdentity(
  session: object,
  lifetime: object,
): object | undefined {
  const bound = route.getStore();
  const identity = sessionBindings.get(session) ?? session;
  if (bound && (identity !== bound.session || !bound.current())) return;
  const endpoint = bound?.endpoint ?? identity;
  let endpoints = scopedEndpoints.get(lifetime);
  if (!endpoints) {
    endpoints = new WeakMap();
    scopedEndpoints.set(lifetime, endpoints);
  }
  let token = endpoints.get(endpoint);
  if (!token) {
    token = Object.freeze({});
    endpoints.set(endpoint, token);
  }
  return token;
}

/** Compare endpoints across authenticated messages without exposing the socket. */
export function authenticatedChatEndpoint(): object | undefined {
  const bound = route.getStore();
  return bound?.current() ? bound.endpoint : undefined;
}

export function chatSupportsInteractiveCredentials(): boolean {
  return route.getStore()?.supportsInteractiveCredentials === true;
}
