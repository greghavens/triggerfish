/**
 * Local TCP egress mediation. Resolve, validate, then connect to the literal IP.
 * @module
 */

import type { Result } from "../types/classification.ts";
import { createLogger } from "../logger/mod.ts";
import { isOnionHostname, resolveAndCheck } from "./ssrf.ts";
import { readEgressTarget, replyEgressTarget } from "./egress_protocol.ts";
import { getEgressUpstream } from "./egress_upstream.ts";

const log = createLogger("egress-proxy");
const HANDSHAKE_TIMEOUT_MS = 15_000;
const MAX_CONNECTIONS = 128;

/** Trusted policy callback returning a validated literal IP, never a hostname. */
export type EgressResolver = (
  hostname: string,
  port: number,
) => Promise<Result<string, string>>;

/** A local SOCKSv5 proxy whose TCP destinations are policy checked and pinned. */
export interface EgressProxy {
  readonly url: string;
  /** Stop new connections while allowing existing response bodies to drain. */
  readonly stopAccepting: () => void;
  /** Close the listener and every pending/active tunnel. */
  readonly close: () => Promise<void>;
}

/** Accept only literal addresses so a policy result cannot trigger a second DNS lookup. */
function normalizeLiteralAddress(address: string): string | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    return address.split(".").every((part) =>
        Number(part) <= 255 && (part === "0" || !part.startsWith("0"))
      )
      ? address
      : null;
  }
  if (!address.includes(":")) return null;
  try {
    return new URL(`http://[${address.replace(/^\[|\]$/g, "")}]`).hostname
      .slice(1, -1);
  } catch {
    return null;
  }
}

/** Close a socket, tolerating a peer or sibling pipe that already closed it. */
function closeConnection(conn: Deno.Conn): void {
  try {
    conn.close();
  } catch (err) {
    if (!(err instanceof Deno.errors.BadResource)) {
      log.debug("Egress socket already closed", {
        operation: "closeConnection",
        err,
      });
    }
  }
}

/** Copy opaque application bytes. TLS stays end-to-end between the client and origin. */
async function forwardTunnel(
  client: Deno.Conn,
  upstream: Deno.Conn,
  lifecycle: AbortController,
  isCurrent?: () => boolean,
): Promise<void> {
  const forward = async (from: Deno.Conn, to: Deno.Conn) => {
    try {
      const readable = isCurrent
        ? from.readable.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            transform(bytes, stream) {
              if (!isCurrent()) {
                lifecycle.abort();
                return;
              }
              stream.enqueue(bytes);
            },
          }),
          { signal: lifecycle.signal },
        )
        : from.readable;
      await readable.pipeTo(to.writable, { signal: lifecycle.signal });
    } catch (err) {
      log.debug("Egress tunnel stream ended", {
        operation: "forwardTunnel",
        err,
      });
    } finally {
      closeConnection(client);
      closeConnection(upstream);
    }
  };
  await Promise.all([forward(client, upstream), forward(upstream, client)]);
}

/** Validate a target and open only the exact returned IP address. */
async function connectApprovedTarget(
  conn: Deno.Conn,
  resolver: EgressResolver,
  signal: AbortSignal,
  isAuthorized?: (hostname: string, port: number) => boolean,
): Promise<{ socket: Deno.TcpConn; isCurrent?: () => boolean } | null> {
  const target = await readEgressTarget(conn);
  if (!target) {
    log.warn(
      "Egress request denied: unsupported or malformed SOCKSv5 request",
      { operation: "connectApprovedTarget" },
    );
    return null;
  }
  let denied = false;
  const isCurrent = isAuthorized
    ? () => {
      if (denied || signal.aborted) return false;
      if (isAuthorized(target.hostname, target.port)) return true;
      denied = true;
      log.warn("Egress destination authorization denied", {
        operation: "connectApprovedTarget",
        hostname: target.hostname,
        port: target.port,
      });
      return false;
    }
    : undefined;
  if (isCurrent && !isCurrent()) {
    await replyEgressTarget(conn, false);
    return null;
  }
  // Onion labels are self-authenticating keys carried inside the Tor
  // network: regular DNS cannot resolve them and literal-IP pinning does
  // not apply, so the hostname goes to the upstream dialer for remote
  // (Tor) resolution instead of the local resolver.
  const dialer = getEgressUpstream();
  const onion = isOnionHostname(target.hostname);
  if (onion && !dialer) {
    await replyEgressTarget(conn, false);
    return null;
  }
  const resolved = await resolver(target.hostname, target.port);
  const dialTarget = !resolved.ok ? null
    : onion && resolved.value === target.hostname ? target.hostname
    : normalizeLiteralAddress(resolved.value);
  if (!dialTarget) {
    log.warn("Outbound connection blocked by egress policy", {
      operation: "connectApprovedTarget", hostname: target.hostname, port: target.port,
      reason: resolved.ok ? "Policy returned an invalid destination" : resolved.error,
    });
    await replyEgressTarget(conn, false);
    return null;
  }
  if (isCurrent && !isCurrent()) {
    await replyEgressTarget(conn, false);
    return null;
  }
  if (dialer !== getEgressUpstream()) {
    await replyEgressTarget(conn, false);
    return null;
  }
  let socket: Deno.TcpConn;
  try {
    socket = dialer
      ? await dialer(dialTarget, target.port, signal)
      : await Deno.connect({
        hostname: dialTarget,
        port: target.port,
        signal,
      });
  } catch (err) {
    // Upstream tunnel failure (e.g. Tor down in fail-closed mode) is a
    // policy-level refusal: reply DENIED so clients see a clean failure.
    log.warn("Egress upstream tunnel failed", {
      operation: "connectApprovedTarget",
      hostname: target.hostname,
      port: target.port,
      err,
    });
    await replyEgressTarget(conn, false);
    return null;
  }
  try {
    if (isCurrent && !isCurrent()) {
      closeConnection(socket);
      await replyEgressTarget(conn, false);
      return null;
    }
    await replyEgressTarget(conn, true);
    return { socket, isCurrent };
  } catch (err) {
    closeConnection(socket);
    throw err;
  }
}

/** Create an ephemeral loopback-only proxy with bounded handshakes and connection count. */
export function createEgressProxy(
  resolver: EgressResolver = resolveAndCheck,
  /** Recheck live browser authority on established connections without resolving DNS again. */
  isAuthorized?: (hostname: string, port: number) => boolean,
  options?: {
    /**
     * Loopback address to bind. The tool egress proxy uses 127.0.0.2 so
     * sealed network namespaces can route it over their veth while keeping
     * the ordinary 127.0.0.1 plane unreachable from inside. Linux treats
     * every 127/8 address as local, so no explicit address assignment is
     * required on the host loopback interface.
     */
    bindHostname?: string;
  },
): Result<EgressProxy, string> {
  const hostname = options?.bindHostname ?? "127.0.0.1";
  let listener: Deno.TcpListener;
  try {
    listener = Deno.listen({ hostname, port: 0 });
  } catch (err) {
    log.error("Egress proxy listener failed", {
      operation: "createEgressProxy",
      err,
    });
    return { ok: false, error: "Egress proxy could not start" };
  }
  const controllers = new Set<AbortController>();
  const tasks = new Set<Promise<void>>();
  let accepting = true;
  const stopAccepting = () => {
    if (!accepting) return;
    accepting = false;
    listener.close();
  };
  const serve = async (client: Deno.TcpConn, controller: AbortController) => {
    const timeout = setTimeout(() => controller.abort(), HANDSHAKE_TIMEOUT_MS);
    let upstream: Deno.TcpConn | null = null;
    const abort = () => {
      // Shutdown the write halves so both peers observe EOF even with outstanding reads.
      void client.closeWrite().catch(() => {});
      if (upstream) void upstream.closeWrite().catch(() => {});
      closeConnection(client);
      if (upstream) closeConnection(upstream);
    };
    controller.signal.addEventListener("abort", abort, { once: true });
    try {
      const target = await connectApprovedTarget(
        client,
        resolver,
        controller.signal,
        isAuthorized,
      );
      clearTimeout(timeout);
      if (target) {
        upstream = target.socket;
        await forwardTunnel(client, upstream, controller, target.isCurrent);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        log.debug("Egress connection cancelled", {
          operation: "serveEgressConnection",
          err,
        });
      } else {
        log.warn("Egress connection refused", {
          operation: "serveEgressConnection",
          err,
        });
      }
    } finally {
      clearTimeout(timeout);
      controller.signal.removeEventListener("abort", abort);
      controller.abort();
      closeConnection(client);
      if (upstream) closeConnection(upstream);
      controllers.delete(controller);
    }
  };
  const acceptTask = (async () => {
    try {
      for await (const client of listener) {
        if (controllers.size >= MAX_CONNECTIONS) {
          log.warn("Egress connection denied: connection limit reached", {
            operation: "createEgressProxy",
          });
          closeConnection(client);
          continue;
        }
        const controller = new AbortController();
        controllers.add(controller);
        const task = serve(client, controller);
        tasks.add(task);
        void task.then(() => tasks.delete(task));
      }
    } catch (err) {
      if (accepting) {
        log.error("Egress proxy accept failed", {
          operation: "createEgressProxy",
          err,
        });
      }
      stopAccepting();
    }
  })();
  return {
    ok: true,
    value: {
      url: `socks5h://${hostname}:${listener.addr.port}`,
      stopAccepting,
      close: async () => {
        stopAccepting();
        for (const controller of controllers) controller.abort();
        await acceptTask;
        await Promise.all(tasks);
      },
    },
  };
}
