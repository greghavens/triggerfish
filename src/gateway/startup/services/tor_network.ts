/**
 * Tor network controller — reconciles configured egress mode with the
 * live Tor transport and keeps every egress proxy pointed at it.
 *
 * The controller is the single place that:
 * - reads `network.egress` from the live config,
 * - starts/stops the managed tor process,
 * - installs or clears the egress upstream dialer (fail-closed aware),
 * - broadcasts `tor_status` events to Tidepool clients, and
 * - persists toggle decisions back to triggerfish.yaml.
 *
 * @module
 */

import { join } from "@std/path";
import type { Result } from "../../../core/types/classification.ts";
import { writeConfigValue } from "../../../core/config_io.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  createTorTransport,
  readTorSection,
  type TorStatus,
  type TorTransport,
} from "../../../core/network/tor_transport.ts";
import {
  createEgressProxy,
  type EgressProxy,
} from "../../../core/security/egress_proxy.ts";
import { isPrivateIp } from "../../../core/security/ssrf.ts";
import { setEgressUpstream } from "../../../core/security/egress_upstream.ts";
import {
  checkSocksProxy,
  resolveSocksAddress,
  socks5Connect,
} from "../../../core/security/socks5_client.ts";
import { setToolEgressProxyUrl } from "../../../core/security/tool_egress_proxy.ts";

const log = createLogger("tor-network");

/** Status view broadcast to and served by Tidepool clients. */
export interface TorStatusView {
  readonly topic: "network";
  readonly type: "tor_status";
  /** Whether network.egress.mode is "tor". */
  readonly enabled: boolean;
  readonly state: TorStatus["state"];
  readonly bootstrapPercent?: number;
  readonly exitFingerprint?: string;
  readonly circuitId?: number;
  readonly error?: string;
  readonly lastConnectedAt?: number;
  /** Outbound is blocked while Tor is down. */
  readonly failClosed: boolean;
}

/** Dependencies for the Tor network controller. */
export interface TorNetworkDeps {
  /** Live config object (mutated in place by config reload). */
  readonly config: Record<string, unknown>;
  /** Gateway base directory for the tor data directory. */
  readonly baseDir: string;
  /** Path to triggerfish.yaml for persisting toggles. */
  readonly configPath: string;
  /** Broadcast a tor_status payload to all connected clients. */
  readonly broadcast: (payload: TorStatusView) => void;
}

/** Controller interface consumed by topic handlers and config reload. */
export interface TorNetworkController {
  /** Reconcile the live transport with the configured mode. */
  applyConfig(): Promise<void>;
  /** Enable Tor mode: verify the binary, persist, and let reload apply. */
  enable(): Promise<Result<void, string>>;
  /** Disable Tor mode: persist and stop the transport. */
  disable(): Promise<Result<void, string>>;
  /** Current status view for UI and CLI. */
  statusView(): TorStatusView;
  /** Request a fresh exit circuit. */
  newnym(): Promise<Result<void, string>>;
  /** Stop the transport and clear the upstream (shutdown path). */
  shutdown(): Promise<void>;
}

/** Create the Tor network controller. */
export function createTorNetworkController(
  deps: TorNetworkDeps,
): TorNetworkController {
  let transport: TorTransport | null = null;
  let unsubscribe: (() => void) | null = null;
  let generation = 0;
  let managedConfig = "";
  let externalState: TorStatus["state"] = "starting";
  /** Shared egress proxy exported to tool subprocesses while Tor is on. */
  let toolProxy: EgressProxy | null = null;

  function section() {
    return readTorSection(deps.config);
  }

  function publish(): TorStatusView {
    const { mode, failClosed } = section();
    const status: TorStatus | null = transport?.getStatus() ?? null;
    const view: TorStatusView = {
      topic: "network",
      type: "tor_status",
      enabled: mode === "tor",
      state: mode === "tor" && !section().managed
        ? externalState
        : status?.state ?? "disabled",
      bootstrapPercent: status?.bootstrapPercent,
      exitFingerprint: status?.exitFingerprint,
      circuitId: status?.circuitId,
      error: status?.error,
      lastConnectedAt: status?.lastConnectedAt,
      failClosed,
    };
    deps.broadcast(view);
    return view;
  }

  function installUpstream(): void {
    const { mode, socksPort, failClosed } = section();
    if (mode !== "tor") {
      setEgressUpstream(null);
      return;
    }
    const endpoint = { hostname: "127.0.0.1", port: socksPort ?? 9050 };
    const available = () => !section().managed || transport?.isReady() === true;
    setEgressUpstream(async (hostname, connectPort, signal) => {
      if (available()) {
        return await socks5Connect(hostname, connectPort, endpoint, signal);
      }
      if (!failClosed && !isPrivateIp(hostname)) {
        return await Deno.connect({ hostname, port: connectPort, signal });
      }
      throw new Error("Tor egress unavailable");
    }, async (hostname) => {
      if (!available()) throw Error("Protected DNS resolution is unavailable.");
      return await resolveSocksAddress(hostname, endpoint);
    });
  }

  async function stopTransport(): Promise<void> {
    unsubscribe?.();
    unsubscribe = null;
    const current = transport;
    transport = null;
    if (current) await current.stop();
  }

  async function startTransport(): Promise<void> {
    const { binary, socksPort, controlPort, bootstrapTimeoutMs } = section();
    const created = createTorTransport({
      torPath: binary ?? "tor",
      socksPort,
      controlPort,
      dataDir: join(deps.baseDir, "tor-data"),
      bootstrapTimeoutMs,
    });
    transport = created;
    unsubscribe = created.onStatusChange(() => {
      publish();
    });
    await created.start();
    log.info("Tor egress active", { socksUrl: created.socksUrl });
  }

  /**
   * Run a shared egress proxy for tool subprocesses while Tor mode is on.
   * Tool shells export it as their HTTP(S)/SOCKS proxy and are isolated in
   * a network namespace, so nothing a command does can leave the host
   * directly — including DNS. The proxy binds 127.0.0.2: sealed children
   * route that address over their veth to this listener; the ordinary
   * 127.0.0.1 plane stays unreachable from inside the namespace.
   */
  function reconcileToolProxy(): void {
    const { mode } = section();
    if (mode === "tor") {
      setToolEgressProxyUrl(toolProxy?.url, section().failClosed);
      if (toolProxy) return;
      const created = createEgressProxy(undefined, undefined, {
        bindHostname: "127.0.0.2",
      });
      if (!created.ok) {
        log.error("Tool egress proxy failed to start", {
          operation: "reconcileToolProxy",
          err: created.error,
        });
        return;
      }
      toolProxy = created.value;
      setToolEgressProxyUrl(toolProxy.url, section().failClosed);
      log.info("Tool egress proxy active", { url: toolProxy.url });
    } else {
      setToolEgressProxyUrl(undefined);
      if (!toolProxy) return;
      const closing = toolProxy;
      toolProxy = null;
      void closing.close().catch((err: unknown) =>
        log.warn("Tool egress proxy close failed", { err })
      );
    }
  }

  async function applyConfig(): Promise<void> {
    const epoch = ++generation;
    const config = section();
    // Set the policy before any await, including bootstrap and old-child teardown.
    installUpstream();
    reconcileToolProxy();
    const nextManagedConfig = config.mode === "tor" && config.managed
      ? JSON.stringify([
        config.binary,
        config.socksPort,
        config.controlPort,
        config.bootstrapTimeoutMs,
      ])
      : "";
    if (transport && nextManagedConfig !== managedConfig) await stopTransport();
    if (epoch !== generation) return;
    managedConfig = nextManagedConfig;
    if (config.mode === "tor" && !config.managed) {
      externalState = "starting";
      publish();
      try {
        await checkSocksProxy({
          hostname: "127.0.0.1",
          port: config.socksPort ?? 9050,
        });
        if (epoch === generation) externalState = "connected";
      } catch {
        if (epoch === generation) externalState = "degraded";
      }
    } else if (nextManagedConfig && !transport) {
      try {
        await startTransport();
      } catch (err) {
        log.error("Tor egress failed to start", { err });
        throw err;
      }
    }
    if (epoch === generation) publish();
  }

  /** Best-effort binary check so the UI gets an error before persisting. */
  async function verifyBinary(): Promise<string | undefined> {
    const { binary } = section();
    try {
      const command = new Deno.Command(binary ?? "tor", {
        args: ["--version"],
        stdout: "piped",
        stderr: "piped",
      });
      const result = await command.output();
      if (result.code !== 0) {
        return `${binary ?? "tor"} --version exited with code ${result.code}`;
      }
      return undefined;
    } catch {
      return `tor binary not found (${
        binary ?? "tor"
      }). Install Tor or set network.egress.tor.binary.`;
    }
  }

  async function enable(): Promise<Result<void, string>> {
    const missing = section().managed ? await verifyBinary() : undefined;
    if (missing) return { ok: false, error: missing };
    const written = await writeConfigValue(
      deps.configPath,
      "network.egress.mode",
      "tor",
    );
    if (!written.ok) return written;
    // The config watcher reconciles the live transport; publish the
    // pending state immediately so the UI can show "Tor connecting…".
    publish();
    return { ok: true, value: undefined };
  }

  async function disable(): Promise<Result<void, string>> {
    const written = await writeConfigValue(
      deps.configPath,
      "network.egress.mode",
      "direct",
    );
    if (!written.ok) return written;
    // The watcher applies the persisted mode and switches policy atomically.
    return { ok: true, value: undefined };
  }

  function statusView(): TorStatusView {
    return publish();
  }

  async function newnym(): Promise<Result<void, string>> {
    if (!transport || !transport.isReady()) {
      return { ok: false, error: "Tor is not connected." };
    }
    try {
      await transport.newnym();
      publish();
      return { ok: true, value: undefined };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async function shutdown(): Promise<void> {
    ++generation;
    if (section().mode === "tor") {
      setEgressUpstream(() =>
        Promise.reject(Error("Gateway is shutting down."))
      );
      setToolEgressProxyUrl(undefined, true);
    }
    if (toolProxy) {
      const closing = toolProxy;
      toolProxy = null;
      await closing.close().catch(() => {});
    }
    await stopTransport();
    setEgressUpstream(null);
    setToolEgressProxyUrl(undefined);
  }

  return {
    applyConfig,
    enable,
    disable,
    statusView,
    newnym,
    shutdown,
  };
}
