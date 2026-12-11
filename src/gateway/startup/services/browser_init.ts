/**
 * Browser, GitHub, MCP, and explore executor initialization.
 *
 * Builds browser domain policy, auto-launch browser executor,
 * GitHub client/executor, MCP server wiring, and explore executor.
 *
 * @module
 */

import { join } from "@std/path";
import type { ClassificationLevel } from "../../../core/types/classification.ts";
import type { TriggerFishConfig } from "../../../core/config.ts";
import type { createSession } from "../../../core/types/session.ts";
import { createSqliteStorage } from "../../../core/storage/sqlite.ts";
import {
  createAutoLaunchBrowserExecutor,
  createBrowserManager,
  createDomainPolicy as createBrowserDomainPolicy,
} from "../../../tools/browser/mod.ts";
import {
  createGitHubClient,
  createGitHubToolExecutor,
  resolveGitHubToken,
} from "../../../integrations/github/mod.ts";
import { createKeychain } from "../../../core/secrets/keychain/keychain.ts";
import { createExploreToolExecutor } from "../../../tools/explore/mod.ts";
import type { createHookRunner } from "../../../core/policy/hooks/hooks.ts";
import { wireMcpServers } from "../infra/mcp.ts";
import type { McpBroadcastRefs } from "../infra/mcp.ts";
import {
  configuredMcpServers,
  subscribeMcpServers,
} from "../infra/mcp_server_plan.ts";
import type { LineageStore } from "../../../core/session/lineage_types.ts";
import { enforceSkillDomainRestriction } from "../../../tools/web/tools.ts";
import { buildSubagentFactory } from "../factory/subagent.ts";
import { liveDomainClassifications } from "../factory/web_config_reload.ts";

/** The browser domain policy of the live `web.domains` section. */
function liveBrowserDomainPolicy(config: Pick<TriggerFishConfig, "web">) {
  return createBrowserDomainPolicy({
    allowList: (config.web?.domains?.allowlist ?? []) as string[],
    denyList: (config.web?.domains?.denylist ?? []) as string[],
    classifications: Object.fromEntries(
      liveDomainClassifications(config).map((
        c,
      ) => [c.pattern, c.classification]),
    ),
  });
}

/**
 * Build the browser domain policy. Each check reads the live `web.domains`
 * section, so a config reload applies to the next navigation.
 */
export function buildBrowserDomainPolicyFromConfig(
  config: Pick<TriggerFishConfig, "web">,
  getActiveSkillDomains?: () => readonly string[] | null,
) {
  return {
    getClassification(url: string) {
      return liveBrowserDomainPolicy(config).getClassification(url);
    },
    isAllowed(url: string) {
      return liveBrowserDomainPolicy(config).isAllowed(url) &&
        enforceSkillDomainRestriction(url, getActiveSkillDomains) === null;
    },
  };
}

/** Create auto-launch browser executor with domain policy. */
export function initializeBrowserExecutor(
  config: TriggerFishConfig,
  dataDir: string,
  storage: ReturnType<typeof createSqliteStorage>,
  getSessionTaint: () => ClassificationLevel,
  getActiveSkillDomains?: () => readonly string[] | null,
) {
  const browserDomainPolicy = buildBrowserDomainPolicyFromConfig(
    config,
    getActiveSkillDomains,
  );
  return createAutoLaunchBrowserExecutor({
    manager: createBrowserManager({
      profileBaseDir: join(dataDir, "browser-profiles"),
      domainPolicy: browserDomainPolicy,
      getSessionTaint,
      storage,
      headless: false,
    }),
    agentId: "main-session",
    getSessionTaint,
  });
}

/** Build GitHub client configuration from config. */
export function buildGitHubClientConfig(
  config: TriggerFishConfig,
  token: string,
) {
  return {
    token,
    baseUrl: config.github?.base_url,
    classificationConfig: config.github?.classification_overrides
      ? {
        overrides: config.github.classification_overrides as Readonly<
          Record<string, ClassificationLevel>
        >,
      }
      : undefined,
  };
}

/** Resolve GitHub token and create the executor. */
export function buildGitHubExecutor(
  config: TriggerFishConfig,
  getSession: () => Pick<ReturnType<typeof createSession>, "id" | "taint">,
  opts?: {
    readonly workspacePath?: string;
    readonly keychain?: ReturnType<typeof createKeychain>;
  },
) {
  const keychain = opts?.keychain ?? createKeychain();
  const executor = createGitHubToolExecutor(async () => {
    const token = await resolveGitHubToken({ secretStore: keychain });
    if (!token.ok) return;
    const session = getSession();
    return {
      client: createGitHubClient(buildGitHubClientConfig(config, token.value)),
      sessionTaint: session.taint,
      sourceSessionId: session.id,
      workspacePath: opts?.workspacePath,
    };
  });
  return { executor, keychain };
}

/**
 * Connect the configured MCP servers (non-blocking background connection)
 * and keep them in step with the live configuration. Wiring exists even with
 * no servers, so servers added by a later reload connect without a restart.
 */
export function initializeMcpServers(
  config: TriggerFishConfig,
  hookRunner: ReturnType<typeof createHookRunner>,
  getSession: () => ReturnType<typeof createSession>,
  toolClassifications: Map<string, ClassificationLevel>,
  integrationClassifications: Map<string, ClassificationLevel>,
  mcpBroadcastRefs: McpBroadcastRefs,
  keychain: ReturnType<typeof createKeychain>,
  lineageStore: LineageStore,
) {
  const mcpWiring = wireMcpServers(
    configuredMcpServers(config),
    hookRunner,
    getSession,
    toolClassifications,
    integrationClassifications,
    mcpBroadcastRefs,
    keychain,
    lineageStore,
  );
  subscribeMcpServers(config, mcpWiring);
  return { mcpExecutor: mcpWiring.executor, mcpWiring };
}

/** Build explore executor backed by a single subagent. */
export function buildExploreExecutor(
  subagentFactory: ReturnType<typeof buildSubagentFactory>,
  preflightListDirectory?: (path: string) => Promise<string | null>,
) {
  return createExploreToolExecutor({
    spawnSubagent: subagentFactory,
    preflightListDirectory,
  });
}
