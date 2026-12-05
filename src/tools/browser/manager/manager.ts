/**
 * Multi-agent Chromium lifecycle management for browser automation.
 *
 * Each agent gets an isolated browser profile with classification-aware
 * watermarking. A lower-tainted session cannot reuse a profile that has
 * been used at a higher classification level.
 *
 * Sub-modules:
 * - manager_detection.ts: Chrome binary detection, CDP/port helpers
 * - manager_launch.ts: Launch strategies (direct/flatpak) and stealth patches
 *
 * @module
 */

import type { Browser, Page } from "puppeteer-core";
import puppeteer from "puppeteer-core";
import type {
  ClassificationLevel,
  Result,
} from "../../../core/types/classification.ts";
import type { StorageProvider } from "../../../core/storage/provider.ts";
import type { DomainPolicy } from "../domains.ts";
import {
  canAccessProfile,
  escalateWatermark,
  retrieveWatermark,
} from "../executor/watermark.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import {
  DEFAULT_LAUNCH_TIMEOUT_MS,
  DEFAULT_VIEWPORT,
  detectChrome,
  findAppArmorSystemChrome,
  findFlatpakBin,
} from "./manager_detection.ts";
import type { ChromeDetection } from "./manager_detection.ts";
import {
  applyStealthPatches,
  closeOwnedBrowser,
  launchDirect,
  launchFlatpak,
} from "./manager_launch.ts";
import {
  createEgressProxy,
  resolveAndCheck,
} from "../../../core/security/mod.ts";
import type {
  EgressProxy,
  EgressResolver,
} from "../../../core/security/mod.ts";

// Re-export sub-module APIs for backward compatibility
export { applyStealthPatches, baseChromeArgs } from "./manager_launch.ts";
export {
  detectChrome,
  findFreePort,
  pollCdpReady,
  withTimeout,
} from "./manager_detection.ts";

import { eraseManagedProfile, profileEraseKey } from "./profile_cleanup.ts";

const log = createLogger("browser-manager");

// ─── Public types ────────────────────────────────────────────────────────────

/** A running browser instance for a specific agent. */
export interface BrowserInstance {
  /** The agent this instance belongs to. */
  readonly agentId: string;
  /** Filesystem path to the isolated profile directory. */
  readonly profilePath: string;
  /** Classification watermark after launch. */
  readonly watermark: ClassificationLevel;
  /** The puppeteer Page (opaque to consumers outside this module). */
  readonly page: unknown;
}

/** Configuration for the multi-agent browser manager. */
export interface BrowserManagerConfig {
  /** Internal launch transport, supplied by the manager after policy setup. */
  readonly egressProxyUrl?: string;
  /** Live classification used when checking outbound browser connections. */
  readonly getSessionTaint?: () => ClassificationLevel;
  /** Trusted resolver injection for transport integration tests. Not a YAML option. */
  readonly egressResolver?: EgressResolver;
  /** Path to Chromium executable. If not set, auto-detected. */
  readonly chromiumPath?: string;
  /** Base directory for per-agent browser profiles. */
  readonly profileBaseDir: string;
  /** Domain classification policy. */
  readonly domainPolicy: DomainPolicy;
  /** Storage provider for watermark persistence. */
  readonly storage: StorageProvider;
  /** Run headless (default true). */
  readonly headless?: boolean;
  /** Viewport dimensions. */
  readonly viewport?: { readonly width: number; readonly height: number };
  /** Extra Chromium launch arguments. */
  readonly launchArgs?: readonly string[];
  /** Whether credential autofill is enabled. Defaults to false. */
  readonly credentialAutofill?: boolean;
  /** Maximum time (ms) to wait for Chrome to launch. Default: 30 000. */
  readonly launchTimeoutMs?: number;
  /** Force a specific launch strategy; auto-detected if unset. */
  readonly launchStrategy?: "direct" | "flatpak";
}

/** Multi-agent browser manager interface. */
export interface BrowserManager {
  /** Launch (or reuse) a browser for an agent, checking watermark access. */
  launch(
    agentId: string,
    sessionTaint: ClassificationLevel,
  ): Promise<Result<BrowserInstance, string>>;
  /** Attach to an already-running browser through its CDP endpoint. */
  attachExternal?(
    agentId: string,
    sessionTaint: ClassificationLevel,
    endpoint: string,
  ): Promise<Result<BrowserInstance, string>>;
  /** Close the browser for a specific agent. */
  close(agentId: string): Promise<void>;
  /** Native lifecycle actions operate only on this manager's configured agent. */
  terminate?(
    agentId: string,
    taint: ClassificationLevel,
    current: () => boolean,
  ): Promise<void>;
  eraseProfile?(
    agentId: string,
    taint: ClassificationLevel,
    current: () => boolean,
  ): Promise<void>;
  /** Check whether an agent currently has a running browser. */
  isRunning(agentId: string): boolean;
  /** Observe one trusted agent's current session without launching a browser. */
  observeSession(agentId: string): {
    readonly id: string | null;
    readonly current: (taint: ClassificationLevel) => boolean;
  };
  /** Read the stored profile watermark for an agent (returns a Promise). */
  getProfileWatermark(agentId: string): Promise<ClassificationLevel | null>;
  /** The domain security policy. */
  readonly domainPolicy: DomainPolicy;
}

// ─── Internal types ──────────────────────────────────────────────────────────

/** Last registered session, retained across close to invalidate an earlier empty list. */
interface BrowserGeneration {
  readonly id: string;
  watermark: ClassificationLevel;
}

/** Internal state for a running browser instance. */
interface RunningBrowser {
  readonly direct: boolean;
  readonly owned: boolean;
  readonly launchId: string;
  readonly browser: Browser;
  readonly page: Page;
  readonly instance: BrowserInstance;
  readonly egressProxy: EgressProxy;
}

// ─── Public factory ──────────────────────────────────────────────────────────

/**
 * Create a multi-agent browser manager.
 *
 * Each agent gets an isolated Chromium profile under `profileBaseDir/<agentId>/profile/`.
 * Profile watermarks are persisted via StorageProvider and enforce escalation-only access.
 *
 * @param config - Browser manager configuration
 * @returns A BrowserManager instance
 */
/** Resolve Chrome binary detection, handling config overrides. */
async function resolveChromeDetection(
  config: BrowserManagerConfig,
): Promise<ChromeDetection | undefined> {
  if (config.chromiumPath && config.launchStrategy !== "flatpak") {
    return { kind: "direct", target: config.chromiumPath };
  }
  if (Deno.build.standalone && config.launchStrategy !== "flatpak") {
    const systemChrome = await findAppArmorSystemChrome();
    if (systemChrome) return { kind: "direct", target: systemChrome };
    const { bundledChromium } = await import("../../../core/runtime/chromium.ts");
    return { kind: "direct", target: await bundledChromium() };
  }
  let detection = await detectChrome();
  if (
    detection && config.launchStrategy === "flatpak" &&
    detection.kind === "direct"
  ) {
    const flatpakBinPath = await findFlatpakBin();
    if (flatpakBinPath) {
      detection = {
        kind: "flatpak",
        target: detection.target,
        flatpakBin: flatpakBinPath,
      };
    }
  }
  return detection;
}

/** Apply viewport, stealth patches, and register a browser instance. */
async function finalizeBrowserLaunch(
  agentId: string,
  profilePath: string,
  watermark: ClassificationLevel,
  browser: Browser,
  page: Page,
  instances: Map<string, RunningBrowser>,
  generations: Map<string, BrowserGeneration>,
  config: BrowserManagerConfig,
  strategy: string,
  launchId: string,
  egressProxy: EgressProxy,
  owned = true,
): Promise<BrowserInstance> {
  const vp = config.viewport ?? DEFAULT_VIEWPORT;
  await page.setViewport({ width: vp.width, height: vp.height });
  await applyStealthPatches(page);
  const instance: BrowserInstance = { agentId, profilePath, watermark, page };
  generations.set(agentId, { id: crypto.randomUUID(), watermark });
  instances.set(agentId, {
    browser,
    page,
    instance,
    egressProxy,
    direct: strategy === "direct",
    owned,
    launchId,
  });
  browser.on("disconnected", () => {
    if (instances.get(agentId)?.browser === browser) instances.delete(agentId);
    void egressProxy.close().catch((err) =>
      log.warn("Browser egress shutdown failed", {
        operation: "finalizeBrowserLaunch",
        agentId,
        err,
      })
    );
  });
  log.debug("browser launch success", { agentId, strategy, watermark });
  return instance;
}

export function createBrowserManager(
  config: BrowserManagerConfig,
): BrowserManager {
  const instances = new Map<string, RunningBrowser>();
  const generations = new Map<string, BrowserGeneration>();

  const launchKey = (id: string) => "browser:profile:" + id + ":process";
  async function recordExit(
    agent: string,
    running: Pick<RunningBrowser, "launchId" | "direct">,
    killedPid?: number,
  ) {
    if (!config.storage.compareAndSet) return;
    if (
      !await config.storage.compareAndSet(
        launchKey(agent),
        running.launchId,
        JSON.stringify({
          closed: true,
          ...(killedPid && running.direct && { pid: killedPid }),
        }),
      )
    ) throw new Error("Managed Chromium exit ownership changed");
  }
  const manager: BrowserManager = {
    get domainPolicy(): DomainPolicy {
      return config.domainPolicy;
    },

    async launch(
      agentId: string,
      sessionTaint: ClassificationLevel,
    ): Promise<Result<BrowserInstance, string>> {
      log.debug("browser launch start", { agentId, sessionTaint });
      const erase = await config.storage.get(profileEraseKey(agentId));
      if (erase !== null && erase !== "complete") {
        return {
          ok: false,
          error:
            "Finish the pending managed profile deletion before launching Chromium.",
        };
      }
      const currentWatermark = await retrieveWatermark(config.storage, agentId);
      if (
        currentWatermark !== null &&
        !canAccessProfile(currentWatermark, sessionTaint)
      ) {
        return {
          ok: false,
          error:
            `Profile watermark ${currentWatermark} exceeds session taint ${sessionTaint}`,
        };
      }
      const watermark = await escalateWatermark(
        config.storage,
        agentId,
        sessionTaint,
      );
      const existing = instances.get(agentId);
      if (existing) {
        const generation = generations.get(agentId)!;
        if (canAccessProfile(generation.watermark, watermark)) {
          generation.watermark = watermark;
        }
        return { ok: true, value: existing.instance };
      }
      const detection = await resolveChromeDetection(config);
      if (!detection) {
        return {
          ok: false,
          error:
            "No Chromium executable found. Set chromiumPath in config or install Chromium/Chrome.",
        };
      }
      const profilePath = `${config.profileBaseDir}/${agentId}/profile`;
      try {
        await Deno.mkdir(profilePath, { recursive: true, mode: 0o700 });
      } catch { /* may exist */ }
      const timeoutMs = config.launchTimeoutMs ?? DEFAULT_LAUNCH_TIMEOUT_MS;
      const permitted = (hostname: string, port: number) => {
        const host = hostname.includes(":") ? `[${hostname}]` : hostname;
        const url = `${port === 443 ? "https" : "http"}://${host}:${port}/`;
        return config.domainPolicy.isAllowed(url) &&
          (!config.getSessionTaint ||
            config.domainPolicy.getClassification(url) ===
              config.getSessionTaint());
      };
      const launchId = crypto.randomUUID();
      const egress = createEgressProxy(async (hostname, port) => {
        const blocked = {
          ok: false as const,
          error: "Browser connection blocked by domain policy",
        };
        if (!permitted(hostname, port)) return blocked;
        const resolved = await (config.egressResolver ?? resolveAndCheck)(
          hostname,
          port,
        );
        return permitted(hostname, port) ? resolved : blocked;
      }, permitted);
      if (!egress.ok) return egress;
      try {
        await config.storage.set(launchKey(agentId), launchId);
      } catch (error) {
        await egress.value.close();
        throw error;
      }
      const launchConfig = { ...config, egressProxyUrl: egress.value.url };
      const result = detection.kind === "flatpak"
        ? await launchFlatpak(launchConfig, detection, profilePath, timeoutMs)
        : await launchDirect(
          launchConfig,
          detection.target,
          profilePath,
          timeoutMs,
        );
      if (!result.ok) {
        await egress.value.close();
        return result;
      }
      try {
        const instance = await finalizeBrowserLaunch(
          agentId,
          profilePath,
          watermark,
          result.value.browser,
          result.value.page,
          instances,
          generations,
          config,
          detection.kind,
          launchId,
          egress.value,
        );
        return { ok: true, value: instance };
      } catch (err) {
        log.error("Browser initialization failed", {
          operation: "launchBrowser",
          agentId,
          err,
        });
        try {
          await closeOwnedBrowser(result.value.browser);
          await recordExit(agentId, {
            launchId,
            direct: detection.kind === "direct",
          }, result.value.browser.process()?.pid);
        } catch (closeError) {
          log.warn("Browser initialization cleanup failed", {
            operation: "launchBrowser",
            agentId,
            err: closeError,
          });
        }
        await egress.value.close();
        return { ok: false, error: "Browser initialization failed" };
      }
    },

    async attachExternal(
      agentId: string,
      sessionTaint: ClassificationLevel,
      endpoint: string,
    ): Promise<Result<BrowserInstance, string>> {
      const url = (() => {
        try {
          return new URL(endpoint);
        } catch {
          return undefined;
        }
      })();
      if (
        !url || (url.protocol !== "http:" && url.protocol !== "https:") ||
        url.username || url.password || url.search || url.hash ||
        endpoint.length > 2048
      ) {
        return { ok: false, error: "Use one exact HTTP(S) CDP endpoint." };
      }
      const currentWatermark = await retrieveWatermark(config.storage, agentId);
      if (
        currentWatermark !== null &&
        !canAccessProfile(currentWatermark, sessionTaint)
      ) {
        return {
          ok: false,
          error:
            `Profile watermark ${currentWatermark} exceeds session taint ${sessionTaint}`,
        };
      }
      const existing = instances.get(agentId);
      if (existing) return { ok: true, value: existing.instance };
      const watermark = await escalateWatermark(
        config.storage,
        agentId,
        sessionTaint,
      );
      let browser: Browser;
      let page: Page;
      try {
        browser = await puppeteer.connect({
          browserURL: endpoint,
          defaultViewport: null,
        });
        const pages = await browser.pages();
        page = pages[0] ?? await browser.newPage();
      } catch {
        return { ok: false, error: "Attach to the CDP endpoint failed." };
      }
      const noop = {
        url: "",
        stopAccepting: () => {},
        close: () => Promise.resolve(),
      };
      try {
        return {
          ok: true,
          value: await finalizeBrowserLaunch(
            agentId,
            `${config.profileBaseDir}/${agentId}/profile`,
            watermark,
            browser,
            page,
            instances,
            generations,
            config,
            "direct",
            crypto.randomUUID(),
            noop,
            false,
          ),
        };
      } catch {
        browser.disconnect();
        return { ok: false, error: "Browser initialization failed" };
      }
    },

    async close(agentId: string): Promise<void> {
      const running = instances.get(agentId);
      if (!running) return;

      try {
        if (running.owned) {
          await closeOwnedBrowser(running.browser);
          await recordExit(agentId, running, running.browser.process()?.pid);
        } else {
          running.browser.disconnect();
        }
      } finally {
        await running.egressProxy.close();
      }

      if (instances.get(agentId) === running) instances.delete(agentId);
    },

    async terminate(agentId, taint, current) {
      const running = instances.get(agentId);
      const floor = await retrieveWatermark(config.storage, agentId);
      if (
        !current() || instances.get(agentId) !== running ||
        (floor !== null && !canAccessProfile(floor, taint))
      ) throw new Error("Browser authority changed");
      if (!running) {
        const state = await config.storage.get(launchKey(agentId));
        if (state !== null && !state.startsWith("{")) {
          throw new Error(
            "No verified managed process exit; reopen and close the browser to recover",
          );
        }
        return;
      }
      if (!running.owned) {
        running.browser.disconnect();
        await running.egressProxy.close();
        if (instances.get(agentId) === running) instances.delete(agentId);
        return;
      }
      const child = running.browser.process();
      if (
        !floor || !child || child.exitCode !== null || child.signalCode !== null
      ) {
        throw new Error("Managed browser process is unavailable");
      }
      if (!current()) throw new Error("Browser authority changed");
      await closeOwnedBrowser(running.browser, true);
      await recordExit(agentId, running, child.pid);
      await running.egressProxy.close();
      if (instances.get(agentId) === running) instances.delete(agentId);
    },
    async eraseProfile(agentId, taint, current) {
      const floor = await retrieveWatermark(config.storage, agentId);
      if (
        !floor || !canAccessProfile(floor, taint) || instances.has(agentId) ||
        !current()
      ) {
        throw new Error(
          "Close the authorized managed browser before erasing its profile",
        );
      }
      const processState = await config.storage.get(launchKey(agentId));
      // A failed launch may still be shutting down in Puppeteer. Only a
      // verified owned process exit permits erasure. Relaunch/close recovers.
      const exit = processState && processState.startsWith("{")
        ? JSON.parse(processState)
        : undefined;
      if (processState !== null && exit?.closed !== true) {
        throw new Error(
          "Relaunch and close the managed browser to establish its exit before erasing",
        );
      }
      await eraseManagedProfile(
        config.profileBaseDir,
        agentId,
        current,
        config.storage,
        async () => {
          const floor = await retrieveWatermark(config.storage, agentId);
          return !!floor && canAccessProfile(floor, taint) && current() &&
            await config.storage.get(launchKey(agentId)) === processState;
        },
        exit?.pid,
      );
      generations.set(agentId, { id: crypto.randomUUID(), watermark: floor });
    },
    isRunning(agentId: string): boolean {
      return instances.has(agentId);
    },

    observeSession(agentId) {
      const generation = generations.get(agentId);
      const active = instances.has(agentId);
      return {
        id: active ? generation!.id : null,
        current(taint) {
          const live = instances.get(agentId);
          return generations.get(agentId) === generation && !!live === active &&
            (!live || live.browser.connected) &&
            (!generation || canAccessProfile(generation.watermark, taint));
        },
      };
    },

    getProfileWatermark(
      agentId: string,
    ): Promise<ClassificationLevel | null> {
      return retrieveWatermark(config.storage, agentId);
    },
  };
  // All mutation entry points share one queue per agent, including calls from
  // another executor using this manager.
  const pending = new Map<string, Promise<void>>();
  function serialize<T>(
    agent: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const task = (pending.get(agent) ?? Promise.resolve()).then(operation);
    const settled = task.then(() => {}, () => {});
    pending.set(agent, settled);
    void settled.then(() => {
      if (pending.get(agent) === settled) pending.delete(agent);
    });
    return task;
  }
  return {
    ...manager,
    launch: (id, level) => serialize(id, () => manager.launch(id, level)),
    attachExternal: (id, level, endpoint) =>
      serialize(id, () => manager.attachExternal!(id, level, endpoint)),
    close: (id) => serialize(id, () => manager.close(id)),
    terminate: (id, level, live) =>
      serialize(id, () => manager.terminate!(id, level, live)),
    eraseProfile: (id, level, live) =>
      serialize(id, () => manager.eraseProfile!(id, level, live)),
  };
}
