/**
 * Orchestrator factory infrastructure — shared setup utilities.
 *
 * Initializes provider registry, policy engine, web tools, and
 * skill discovery for the orchestrator factory.
 *
 * @module
 */

import { configSliceChanged, subscribeConfig } from "../services/config_bus.ts";
import { stageModelsChange } from "../services/config_reload_models.ts";
import type { LlmProviderRegistry } from "../../../core/types/llm.ts";
import {
  createLiveRepoClassifier,
  subscribeIntegrationClassifications,
  subscribeRepoClassificationOverrides,
} from "../services/integration_reload.ts";
import { monitorProviderRegistry } from "../../../agent/providers/monitoring.ts";
import { createApprovalAdvisor } from "../../../core/policy/approval_advice.ts";
import { withReviewedToolRules } from "../../../core/policy/reviewed_tool_rules.ts";
import { enableLiveProviderRoutes } from "../../../agent/providers/live_routes.ts";
import { join } from "@std/path";
import { createToolApprovalService } from "../../../core/tool_approval_service.ts";
import type { TriggerFishConfig } from "../../../core/config.ts";
import { createProviderRegistry } from "../../../agent/llm.ts";
import {
  createLiveVisionResolver,
  loadProvidersFromConfig,
  resolveVisionProvider,
} from "../../../agent/providers/config.ts";
import type { ModelsConfig } from "../../../agent/providers/config.ts";
import { mapToolPrefixClassifications } from "../../../agent/orchestrator/orchestrator_types.ts";
import { createPolicyEngine } from "../../../core/policy/engine.ts";
import {
  createDefaultRules,
  createHookRunner,
} from "../../../core/policy/hooks/hooks.ts";
import { createKeychain } from "../../../core/secrets/keychain/keychain.ts";
import { installToolApprovalRules } from "../infra/tool_approval_reload.ts";
import type { PolicyEngine } from "../../../core/policy/engine.ts";
import { buildSkillsSystemPrompt } from "../../../tools/skills/prompts.ts";
import { buildWebTools } from "./web_tools.ts";
import type { FactoryInfra } from "../tools/scheduler_tool_assembly.ts";
import { buildSchedulerSkillLoader } from "../tools/scheduler_tool_assembly.ts";
import { createLogger } from "../../../core/logger/logger.ts";

const log = createLogger("orchestrator-factory");

/** Symlink SPINE.md into a workspace directory. */
export async function symlinkSpineToWorkspace(
  spinePath: string,
  workspacePath: string,
): Promise<void> {
  try {
    const workspaceSpine = join(workspacePath, "SPINE.md");
    try {
      await Deno.remove(workspaceSpine);
    } catch (err: unknown) {
      log.debug("Workspace SPINE.md symlink not present for removal", {
        operation: "symlinkSpineToWorkspace",
        workspacePath,
        err,
      });
    }
    await Deno.symlink(spinePath, workspaceSpine);
  } catch (err: unknown) {
    log.debug("SPINE.md symlink to workspace skipped", {
      operation: "symlinkSpineToWorkspace",
      spinePath,
      workspacePath,
      err,
    });
  }
}

/** Lazily discover skills and build a system prompt from them. */
export async function discoverSkillsOnce(
  loader: ReturnType<typeof buildSchedulerSkillLoader>,
  state: { discovered: boolean; prompt: string },
): Promise<void> {
  if (state.discovered) return;
  state.discovered = true;
  try {
    const skills = await loader.discover();
    state.prompt = buildSkillsSystemPrompt(skills);
  } catch (err: unknown) {
    log.warn("Skill discovery failed during orchestrator creation", {
      operation: "discoverSkillsOnce",
      err,
    });
  }
}

/**
 * Keep the factory's provider registry (scheduler, trigger and delegated
 * runs) in step with the live models section. Runs already started keep the
 * snapshot they took; the next run uses the new providers.
 */
function subscribeFactoryModels(
  config: TriggerFishConfig,
  baseDir: string,
  providers: LlmProviderRegistry,
): void {
  subscribeConfig(config, {
    name: "models.factory",
    stage(previous, next) {
      if (!configSliceChanged(previous, next, (c) => c.models)) return;
      const staged = stageModelsChange(
        baseDir,
        providers,
        previous.models,
        next.models,
      );
      return { commit: () => staged.commit() };
    },
  });
}

/** Initialize shared factory infrastructure from config. */
export function initializeFactoryInfra(
  config: TriggerFishConfig,
  baseDir: string,
): FactoryInfra & {
  readonly hookRunner: ReturnType<typeof createHookRunner>;
  readonly spinePath: string;
  /** The factory's policy engine; config reload swaps its tool-approval rules. */
  readonly policyEngine: PolicyEngine;
} {
  const { registry: providers, retryPolicy } = monitorProviderRegistry(
    createProviderRegistry(),
    baseDir,
  );
  const models = config.models as ModelsConfig;
  loadProvidersFromConfig(models, providers, retryPolicy);
  subscribeFactoryModels(config, baseDir, providers);
  const registry = enableLiveProviderRoutes(
    providers,
    baseDir,
    () => config.models.live_route_allowlists,
  );

  const engine = createPolicyEngine();
  for (const rule of createDefaultRules()) engine.addRule(rule);
  installToolApprovalRules(engine, config.tool_approval);

  const { searchProvider, webFetcher, domainClassifier } = buildWebTools(
    config,
    baseDir,
  );

  return {
    registry,
    policyEngine: engine,
    hookRunner: {
      ...withReviewedToolRules(createHookRunner(engine), baseDir),
      reviewApprovalAdvice: createApprovalAdvisor(
        baseDir,
        registry,
        () => config.models.live_route_allowlists,
      ),
      toolApprovalInbox: createToolApprovalService(
        join(baseDir, "tool-approvals.db"),
      ),
    },
    spinePath: join(baseDir, "SPINE.md"),
    searchProvider,
    webFetcher,
    domainClassifier,
    keychain: createKeychain(),
    ...(() => {
      const { all, integrations } = mapToolPrefixClassifications(config);
      subscribeIntegrationClassifications(config, { all, integrations });
      return {
        toolClassifications: all,
        integrationClassifications: integrations,
      };
    })(),
    classifyGitHubRepo: (() => {
      subscribeRepoClassificationOverrides(config);
      return createLiveRepoClassifier(config);
    })(),
    visionProvider: resolveVisionProvider(config.models as ModelsConfig),
    getVisionProvider: createLiveVisionResolver(() =>
      config.models as ModelsConfig
    ),
    skillLoader: buildSchedulerSkillLoader(
      baseDir,
      import.meta.dirname ?? ".",
    ),
  };
}
