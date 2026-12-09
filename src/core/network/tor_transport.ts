/**
 * Tor transport — lifecycle management for a managed or external Tor process.
 *
 * Spawns and supervises a tor binary, gates readiness on bootstrap
 * completion, exposes the SOCKSv5 listen URL for egress upstreaming, and
 * reports a state machine suitable for UI indicators:
 *
 * ```
 * disabled → starting → bootstrapping → connected
 *              ↓             ↓             ↓
 *           failed ←──── degraded (auto-retry with backoff)
 * ```
 *
 * The control port is used best-effort for circuit info and NEWNYM; when it
 * is unavailable the transport still reports bootstrap state parsed from the
 * tor notice log on stderr.
 *
 * @module
 */

import { join } from "@std/path";
import { createLogger } from "../logger/logger.ts";

const log = createLogger("tor-transport");

/** Tor state machine states. */
export type TorState =
  | "disabled"
  | "starting"
  | "bootstrapping"
  | "connected"
  | "degraded"
  | "failed";

/** Tor status snapshot for UI display and health reporting. */
export interface TorStatus {
  readonly state: TorState;
  /** 0–100 while bootstrapping, undefined otherwise. */
  readonly bootstrapPercent?: number;
  /** Exit relay fingerprint from the control port, when available. */
  readonly exitFingerprint?: string;
  readonly circuitId?: number;
  /** Last error text while degraded or failed. */
  readonly error?: string;
  readonly lastConnectedAt?: number;
  /** Epoch ms of the last state transition. */
  readonly changedAt: number;
}

/** Options for creating a Tor transport instance. */
export interface TorTransportOptions {
  /** Path to the tor binary (default: "tor" on PATH). */
  readonly torPath?: string;
  /** SOCKSv5 listen port (default 9050). Bound to loopback only. */
  readonly socksPort?: number;
  /** Control port for bootstrap/circuit queries and NEWNYM (default 9051). */
  readonly controlPort?: number;
  /** Data directory for tor state; created with mode 0700 if missing. */
  readonly dataDir?: string;
  /** Bootstrap wait budget in ms (default 90s). */
  readonly bootstrapTimeoutMs?: number;
  /** Maximum backoff between respawn attempts in ms (default 60s). */
  readonly maxRestartBackoffMs?: number;
}

/** Tor transport instance with lifecycle control. */
export interface TorTransport {
  /** SOCKSv5 URL suitable as an egress upstream proxy. */
  readonly socksUrl: string;
  /** Whether the SOCKS port is currently usable. */
  readonly isReady: () => boolean;
  /** Spawn (or re-attach) and wait for bootstrap to complete. */
  start(): Promise<void>;
  /** Terminate the managed process and stop supervision. */
  stop(): Promise<void>;
  /** Current status snapshot. */
  getStatus(): TorStatus;
  /** Subscribe to status changes; returns an unsubscribe function. */
  onStatusChange(callback: (status: TorStatus) => void): () => void;
  /** Request a fresh circuit (control-port SIGNAL NEWNYM). */
  newnym(): Promise<void>;
}

const DEFAULT_BOOTSTRAP_TIMEOUT_MS = 90_000;
const DEFAULT_MAX_RESTART_BACKOFF_MS = 60_000;
const MIN_RESTART_BACKOFF_MS = 1_000;
const CONTROL_REPLY_TIMEOUT_MS = 5_000;

/** Parse a "Bootstrapped N%" tor log line. */
export function parseBootstrapPercent(line: string): number | undefined {
  const match = /Bootstrapped (\d+)%/.exec(line);
  if (!match) return undefined;
  const percent = Number(match[1]);
  return Number.isFinite(percent)
    ? Math.min(100, Math.max(0, percent))
    : undefined;
}

/** Extract an exit relay fingerprint from a tor log line, when present. */
export function parseExitFingerprint(
  line: string,
): string | undefined {
  const match = /fingerprint=([A-F0-9]{40})/i.exec(line);
  return match ? match[1] : undefined;
}

/** Send control-port commands and collect reply lines until terminators. */
async function controlPortQuery(
  port: number,
  commands: readonly string[],
  cookiePath?: string,
): Promise<string[]> {
  const conn = await Deno.connect({ hostname: "127.0.0.1", port });
  try {
    const writer = conn.writable.getWriter();
    const reader = conn.readable.getReader();
    const decoder = new TextDecoder();
    const reply: string[] = [];
    const send = async (line: string) => {
      await writer.write(new TextEncoder().encode(line + "\r\n"));
    };
    const readWithTimeout = async (): Promise<
      ReadableStreamReadResult<Uint8Array>
    > => {
      // Cancel the reader on timeout so a wedged control connection
      // resolves the read as done instead of hanging the caller.
      const timeout = setTimeout(
        () => {
          void reader.cancel().catch(() => {});
        },
        CONTROL_REPLY_TIMEOUT_MS,
      );
      try {
        return await reader.read();
      } finally {
        clearTimeout(timeout);
      }
    };
    const readResponse = async (): Promise<string[]> => {
      // A control reply ends with a "." data terminator or a final
      // status line ("250 OK", "512 ..."); single-line replies like the
      // SIGNAL NEWNYM ack must not wait for more data.
      const lines: string[] = [];
      let buffer = "";
      while (true) {
        const { value, done } = await readWithTimeout();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split("\r\n");
        buffer = parts.pop() ?? "";
        for (const part of parts) {
          if (part === ".") continue; // data terminator; final line still follows
          lines.push(part);
          if (/^(250|5\d\d) /.test(part)) return lines;
        }
      }
      return lines;
    };
    // CookieAuthentication: tor 0.4.9+ rejects unauthenticated commands
    // with 514 even on loopback, so present the cookie file as hex when
    // the managed daemon wrote one. Best-effort — queries still run
    // unauthenticated against daemons that permit it.
    if (cookiePath) {
      try {
        const cookie = await Deno.readFile(cookiePath);
        if (cookie.length > 0) {
          let hex = "";
          for (const byte of cookie) hex += byte.toString(16).padStart(2, "0");
          await send(`AUTHENTICATE ${hex}`);
          reply.push(...await readResponse());
        }
      } catch {
        // Cookie file absent or unreadable — fall through unauthenticated.
      }
    }
    await send("GETINFO status/bootstrap-phase");
    reply.push(...await readResponse());
    for (const command of commands) {
      await send(command);
      reply.push(...await readResponse());
    }
    return reply;
  } finally {
    try {
      conn.close();
    } catch { /* best effort */ }
  }
}

/** Create a Tor transport that supervises one tor process. */
export function createTorTransport(
  options: TorTransportOptions = {},
): TorTransport {
  const torPath = options.torPath ?? "tor";
  const socksPort = options.socksPort ?? 9050;
  const controlPort = options.controlPort ?? 9051;
  const dataDir = options.dataDir ?? join(
    Deno.env.get("TRIGGERFISH_DATA_DIR") ?? "/tmp",
    "tor",
  );
  // Deterministic CookieAuthentication file: tor 0.4.9+ requires control
  // port auth, and the controller presents this cookie to query circuits.
  const cookieAuthFile = join(dataDir, "control_auth_cookie");
  const bootstrapTimeoutMs = options.bootstrapTimeoutMs ??
    DEFAULT_BOOTSTRAP_TIMEOUT_MS;
  const maxBackoffMs = options.maxRestartBackoffMs ??
    DEFAULT_MAX_RESTART_BACKOFF_MS;

  let state: TorState = "disabled";
  let changedAt = Date.now();
  let bootstrapPercent: number | undefined;
  let exitFingerprint: string | undefined;
  let circuitId: number | undefined;
  let lastError: string | undefined;
  let lastConnectedAt: number | undefined;

  let proc: Deno.ChildProcess | null = null;
  let desiredRunning = false;
  let starting: Promise<void> | undefined;
  let backoffMs = MIN_RESTART_BACKOFF_MS;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new Set<(status: TorStatus) => void>();

  function snapshot(): TorStatus {
    return {
      state,
      bootstrapPercent: state === "bootstrapping"
        ? bootstrapPercent
        : undefined,
      exitFingerprint,
      circuitId,
      error: lastError,
      lastConnectedAt,
      changedAt,
    };
  }

  function setState(next: TorState): void {
    if (state === next) return;
    state = next;
    changedAt = Date.now();
    const status = snapshot();
    for (const listener of listeners) {
      try {
        listener(status);
      } catch (err) {
        log.warn("Tor status listener failed", { err });
      }
    }
  }

  async function ensureDataDir(): Promise<void> {
    try {
      await Deno.mkdir(dataDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
    }
  }

  async function readCircuitInfo(): Promise<void> {
    try {
      const lines = await controlPortQuery(controlPort, [
        "GETINFO circuit-status",
      ], cookieAuthFile);
      // Control-port circuit lines look like:
      //   ~ circuit 3 PATH=$<fp>,<nick>;$<fp>,<nick>;$<fp>,<nick> ...
      // The last relay in PATH is the exit. Best-effort only.
      for (const line of lines) {
        const circuit = /^~?\s*circuit\s+(\d+)\b/i.exec(line);
        const relays = [...line.matchAll(/\$([A-F0-9]{40})/gi)];
        if (circuit && relays.length > 0) {
          circuitId = Number(circuit[1]);
          exitFingerprint = relays[relays.length - 1]![1];
          return;
        }
      }
    } catch {
      // Control port unavailable — bootstrap state still comes from stderr.
    }
  }

  function monitorProcess(process: Deno.ChildProcess): void {
    const stderr = process.stderr.getReader();
    const decoder = new TextDecoder();
    (async () => {
      let buffer = "";
      try {
        while (true) {
          const { value, done } = await stderr.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          if (process === proc) {
            for (const line of lines) handleLogLine(line);
          }
        }
      } catch {
        // Reader closed with the process.
      } finally {
        stderr.releaseLock();
      }
    })();

    void process.status.then(({ code, signal }) => {
      if (proc !== process) return;
      proc = null;
      if (!desiredRunning) {
        setState("disabled");
        return;
      }
      lastError = `tor exited unexpectedly (code=${code ?? "null"} signal=${
        signal ?? "null"
      })`;
      setState("degraded");
      if (!starting) scheduleRestart();
    });
  }

  function handleLogLine(line: string): void {
    const percent = parseBootstrapPercent(line);
    if (percent !== undefined) {
      bootstrapPercent = percent;
      if (percent >= 100) {
        if (state !== "connected") {
          lastConnectedAt = Date.now();
          lastError = undefined;
          backoffMs = MIN_RESTART_BACKOFF_MS;
          setState("connected");
          void readCircuitInfo();
        }
      } else if (state === "starting" || state === "bootstrapping") {
        setState("bootstrapping");
      }
      return;
    }
    const fingerprint = parseExitFingerprint(line);
    if (fingerprint) exitFingerprint = fingerprint;
    if (line.includes("[err]")) {
      lastError = line.trim();
      if (state === "bootstrapping" || state === "connected") {
        setState("degraded");
      }
    }
  }

  function scheduleRestart(): void {
    if (restartTimer !== undefined || !desiredRunning) return;
    restartTimer = setTimeout(() => {
      restartTimer = undefined;
      void start().catch((err) =>
        log.warn("Tor respawn failed", { err: String(err) })
      );
    }, backoffMs);
    backoffMs = Math.min(backoffMs * 2, maxBackoffMs);
  }

  async function startInternal(): Promise<void> {
    await ensureDataDir();
    if (!desiredRunning) throw Error("Tor startup stopped.");
    const command = new Deno.Command(torPath, {
      args: [
        "--SocksPort",
        `127.0.0.1:${socksPort}`,
        "--ControlPort",
        `127.0.0.1:${controlPort}`,
        "--DataDirectory",
        dataDir,
        "--CookieAuthentication",
        "1",
        "--CookieAuthFile",
        cookieAuthFile,
        "--Log",
        "notice stderr",
      ],
      stdout: "null",
      stderr: "piped",
    });
    const spawned = command.spawn();
    proc = spawned;
    bootstrapPercent = 0;
    setState("starting");
    monitorProcess(spawned);

    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          cleanup();
          reject(
            new Error(`tor bootstrap timeout after ${bootstrapTimeoutMs}ms`),
          );
        }, bootstrapTimeoutMs);
        const listener = (status: TorStatus): void => {
          if (status.state === "connected") {
            cleanup();
            resolve();
          } else if (
            status.state === "failed" || status.state === "degraded" ||
            status.state === "disabled"
          ) {
            cleanup();
            reject(new Error(status.error ?? `tor ${status.state}`));
          }
        };
        const cleanup = () => {
          clearTimeout(timeout);
          listeners.delete(listener);
        };
        listeners.add(listener);
      });
    } catch (error) {
      if (proc === spawned) {
        proc = null;
        await reap(spawned);
      }
      throw error;
    }
    backoffMs = MIN_RESTART_BACKOFF_MS;
  }

  async function start(): Promise<void> {
    if (starting) return await starting;
    if (proc) return;
    desiredRunning = true;
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    lastError = undefined;
    try {
      starting = startInternal();
      await starting;
    } catch (err) {
      if (!desiredRunning) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // A missing binary is terminal; timeouts and crashes retry via
      // scheduleRestart so the tunnel recovers without user action.
      if (/not found|No such file|os error 2\b/i.test(message)) {
        desiredRunning = false;
        lastError = `tor binary not found: ${message}`;
        setState("failed");
        throw err;
      }
      lastError = message;
      setState("degraded");
      scheduleRestart();
      throw err;
    } finally {
      starting = undefined;
    }
  }

  async function reap(child: Deno.ChildProcess): Promise<void> {
    try {
      child.kill("SIGTERM");
    } catch { /* already exited */ }
    const timeout = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch { /* already exited */ }
    }, 5000);
    try {
      await child.status;
    } finally {
      clearTimeout(timeout);
    }
  }

  async function stop(): Promise<void> {
    desiredRunning = false;
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer);
      restartTimer = undefined;
    }
    const current = proc;
    proc = null;
    setState("disabled");
    if (current) await reap(current);
    await starting?.catch(() => {});
    log.info("Tor transport stopped");
  }

  function getStatus(): TorStatus {
    return snapshot();
  }

  function onStatusChange(
    callback: (status: TorStatus) => void,
  ): () => void {
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
    };
  }

  async function newnym(): Promise<void> {
    if (state !== "connected") {
      throw new Error("Tor is not connected; cannot request a new circuit");
    }
    try {
      const lines = await controlPortQuery(
        controlPort,
        ["SIGNAL NEWNYM"],
        cookieAuthFile,
      );
      // controlPortQuery resolves even when tor replies with an error
      // status; surface it so callers do not treat a failed rotation as
      // success.
      const failure = lines.find((line) => /^5\d\d /.test(line));
      if (failure) throw new Error(failure);
      // A new circuit invalidates the cached exit identity.
      exitFingerprint = undefined;
      circuitId = undefined;
      log.info("Requested new Tor circuit");
    } catch (err) {
      throw new Error(
        `Control port unavailable for NEWNYM: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  return {
    get socksUrl() {
      return `socks5h://127.0.0.1:${socksPort}`;
    },
    isReady: () => state === "connected",
    start,
    stop,
    getStatus,
    onStatusChange,
    newnym,
  };
}

/** Read the Tor egress section from a parsed Triggerfish config. */
export function readTorSection(
  config: unknown,
): {
  readonly mode: "direct" | "tor";
  readonly managed: boolean;
  readonly binary?: string;
  readonly socksPort?: number;
  readonly controlPort?: number;
  readonly failClosed: boolean;
  readonly bootstrapTimeoutMs?: number;
} {
  const network = typeof config === "object" && config !== null
    ? (config as Record<string, unknown>).network as
      | Record<string, unknown>
      | undefined
    : undefined;
  const egress = network?.egress as Record<string, unknown> | undefined;
  const mode = egress?.mode === "tor" ? "tor" : "direct";
  const tor = egress?.tor as Record<string, unknown> | undefined;
  return {
    mode,
    managed: tor?.managed !== false,
    binary: typeof tor?.binary === "string" ? tor.binary : undefined,
    socksPort: typeof tor?.socks_port === "number" ? tor.socks_port : undefined,
    controlPort: typeof tor?.control_port === "number"
      ? tor.control_port
      : undefined,
    failClosed: tor?.fail_closed !== false,
    bootstrapTimeoutMs: typeof tor?.bootstrap_timeout_ms === "number"
      ? tor.bootstrap_timeout_ms
      : undefined,
  };
}
