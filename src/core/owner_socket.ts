/** The authenticated chat endpoint and session that received a socket message. */
import { AsyncLocalStorage } from "node:async_hooks";

const route = new AsyncLocalStorage<{
  session: object;
  endpoint: object;
  current: () => boolean;
}>();
const inProcess = () => true;
const otherSession = () => false;

export function withChatSocket<T>(
  session: object,
  authenticated: boolean,
  connected: () => boolean,
  handle: () => T,
  endpoint: object = connected,
): T {
  return route.run(
    { session, endpoint, current: () => authenticated && connected() },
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
  if (session && session !== bound.session) return otherSession;
  return bound.current;
}

const scopedEndpoints = new WeakMap<object, WeakMap<object, object>>();
/** Return only an opaque identity. A browser implementation never receives the socket itself. */
export function ownerEndpointIdentity(
  session: object,
  lifetime: object,
): object | undefined {
  const bound = route.getStore();
  if (bound && (session !== bound.session || !bound.current())) return;
  const endpoint = bound?.endpoint ?? session;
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
