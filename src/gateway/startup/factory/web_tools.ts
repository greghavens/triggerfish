/**
 * Web search and fetch infrastructure builder.
 *
 * Assembles a SearchProvider, WebFetcher, and DomainClassifier
 * from the application config's web section.
 * @module
 */

import { createSentinelEgressChecker } from "../../../sentinel/egress.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import { canFlowTo } from "../../../core/types/classification.ts";
import { readTorSection } from "../../../core/network/tor_transport.ts";
import {
  getToolEgressProxyUrl,
  toolIsolationRequired,
} from "../../../core/security/tool_egress_proxy.ts";
import { publishSentinelWebCapture } from "../../../sentinel/native_capture.ts";
import { liveSentinelCaptureOrigins } from "../live_config/sentinel/capture_origins.ts";
import {
  sentinelContainmentPath,
  sentinelNativeCapturePath,
  sentinelSnapshotPath,
} from "../../../sentinel/paths.ts";
import { resolveConfigPath } from "../../../cli/config/paths.ts";
import { loadConfig, type TriggerFishConfig } from "../../../core/config.ts";
import {
  createKeychain,
  type SecretStore,
} from "../../../core/secrets/keychain/keychain.ts";
import { resolveSecretRef } from "../../../core/secrets/resolver.ts";
import {
  createLiveSearchProvider,
  liveDomainClassifications,
  subscribeWebValidation,
} from "./web_config_reload.ts";
import { resolveAndCheck } from "../../../core/security/ssrf.ts";
import type { DnsChecker } from "../../../tools/web/mod.ts";
import {
  createBraveSearchProvider,
  createCloudSearchProvider,
  createDomainClassifier,
  createDomainPolicy,
  createDuckDuckGoSearchProvider,
  createRateLimitedSearchProvider,
  createWebFetcher,
} from "../../../tools/web/mod.ts";
import type {
  DomainClassifier,
  DomainSecurityConfig,
  SearchProvider,
  WebFetcher,
} from "../../../tools/web/mod.ts";

/** Result of building web tools from config. */
export interface WebToolsResult {
  readonly searchProvider: SearchProvider | undefined;
  readonly webFetcher: WebFetcher;
  readonly domainClassifier: DomainClassifier;
}

/**
 * Build domain security config that reads the live `web.domains` section on
 * every check, so a reload applies to the next request.
 */
export function buildDomainSecurityConfig(
  config: TriggerFishConfig,
): DomainSecurityConfig {
  return {
    get allowlist() {
      return config.web?.domains?.allowlist ?? [];
    },
    get denylist() {
      return config.web?.domains?.denylist ?? [];
    },
    get classificationMap() {
      return liveDomainClassifications(config);
    },
  };
}

/**
 * The SSRF check for web fetches. Every request resolves DNS and checks the
 * address against the hardcoded denylist; while the live configuration turns
 * Sentinel containment on, the containment policy is checked as well.
 */
function buildLiveDnsChecker(
  config: TriggerFishConfig,
  baseDir: string,
): DnsChecker {
  const contained = createSentinelEgressChecker(
    sentinelContainmentPath(baseDir),
  );
  return (hostname) =>
    config.web?.domains?.sentinel_containment === true
      ? contained(hostname)
      : resolveAndCheck(hostname);
}

/** Build the configured (non-Tor) search provider from config. */
function buildConfiguredSearchProvider(
  config: TriggerFishConfig,
  baseDir: string,
  secrets?: SecretStore,
): SearchProvider | undefined {
  const searchConfig = config.web?.search;

  // Honor an explicit cloud search selection made while the executor is running.
  if (
    searchConfig?.provider === "cloud" ||
    (!searchConfig?.provider && !searchConfig?.api_key)
  ) {
    const path = resolveConfigPath(baseDir);
    return createCloudSearchProvider(async () => {
      const current = loadConfig(path);
      if (!current.ok || current.value.web?.search?.provider !== "cloud") {
        return;
      }
      const tfProvider = current.value.models.providers?.triggerfish;
      const credential = await resolveSecretRef(
        tfProvider?.licenseKey,
        secrets ??= createKeychain(),
      );
      if (!credential.ok) return;
      return {
        gatewayUrl: tfProvider?.gatewayUrl,
        licenseKey: typeof credential.value === "string"
          ? credential.value
          : undefined,
      };
    });
  }

  if (!searchConfig?.api_key) return undefined;

  const provider = createBraveSearchProvider({
    apiKey: searchConfig.api_key,
  });

  if (searchConfig.rate_limit) {
    return createRateLimitedSearchProvider(provider, searchConfig.rate_limit);
  }
  return provider;
}

/**
 * Build search provider from config, applying rate limiting if configured.
 *
 * Tor egress mode swaps the provider at query time: while the tool egress
 * proxy is published, searches run through the keyless DuckDuckGo provider
 * over Tor. If Tor mode is configured but the proxy never came up, the
 * search fails closed instead of falling back to a direct connection.
 * Direct mode behaves exactly as before.
 */
function buildSearchProvider(
  config: TriggerFishConfig,
  baseDir: string,
  secrets?: SecretStore,
): SearchProvider | undefined {
  const liveConfigured = createLiveSearchProvider(
    config,
    () => buildConfiguredSearchProvider(config, baseDir, secrets),
  );
  const duckDuckGo = createDuckDuckGoSearchProvider();
  return {
    id: "gateway",
    name: "Web search",

    async search(query, options) {
      if (toolIsolationRequired() || getToolEgressProxyUrl() !== undefined) {
        return await duckDuckGo.search(query, options);
      }
      // No published proxy: distinguish "Tor mode on but proxy down" (fail
      // closed) from direct mode (configured provider, unchanged behavior).
      const current = loadConfig(resolveConfigPath(baseDir));
      if (current.ok && readTorSection(current.value).mode === "tor") {
        return {
          ok: false,
          error:
            "Tor egress is active but no egress proxy is available; web_search refuses to connect directly.",
        };
      }
      const configured = liveConfigured();
      if (!configured) {
        return {
          ok: false,
          error:
            "Web search is not configured. Set up a search provider in triggerfish.yaml.",
        };
      }
      return await configured.search(query, options);
    },
  };
}

/**
 * Build web search/fetch infrastructure from config.
 *
 * Returns a SearchProvider (if configured) and a WebFetcher.
 */
export function buildWebTools(
  config: TriggerFishConfig,
  baseDir: string,
  secrets?: SecretStore,
): WebToolsResult {
  subscribeWebValidation(config);
  const domainSecConfig = buildDomainSecurityConfig(config);
  const domainPolicy = createDomainPolicy(domainSecConfig);
  const dnsChecker = buildLiveDnsChecker(config, baseDir);
  // sentinel.capture_origins is live: each fetch reads the accepted set once.
  const captureOrigins = liveSentinelCaptureOrigins(config);
  const webFetcher = createWebFetcher({ domainPolicy, dnsChecker });
  const capturePath = sentinelNativeCapturePath(sentinelSnapshotPath(baseDir));
  const log = createLogger("sentinel.web");
  return {
    searchProvider: buildSearchProvider(config, baseDir, secrets),
    webFetcher: {
      async fetch(url, options) {
        const origins = captureOrigins();
        if (origins.size === 0) return await webFetcher.fetch(url, options);
        const startedAt = new Date().toISOString();
        const result = await webFetcher.fetch(url, options);
        if (
          !result.ok || !options?.stageSentinelCapture ||
          result.value.directResponse !== true
        ) return result;
        const requested = URL.parse(url);
        const response = URL.parse(result.value.url);
        if (
          requested && response && origins.has(requested.origin) &&
          origins.has(response.origin) &&
          canFlowTo(domainPolicy.getClassification(url), "INTERNAL") &&
          canFlowTo(
            domainPolicy.getClassification(result.value.url),
            "INTERNAL",
          )
        ) {
          const observation = {
            origin: response.origin,
            method: "GET" as const,
            status: result.value.statusCode,
            startedAt,
          };
          await options.stageSentinelCapture(observation, async (isCurrent) => {
            try {
              await publishSentinelWebCapture(
                capturePath,
                observation.origin,
                observation.status,
                observation.startedAt,
                isCurrent,
                (origin) =>
                  origins.has(origin) && domainPolicy.isAllowed(origin) &&
                  canFlowTo(domainPolicy.getClassification(origin), "INTERNAL"),
              );
            } catch {
              log.warn("Sentinel could not publish web fetch metadata");
            }
          });
        }
        return result;
      },
    },
    domainClassifier: createDomainClassifier(domainPolicy),
  };
}
