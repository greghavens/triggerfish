/**
 * Configuration management executor — dispatcher.
 *
 * Routes config_manage tool calls to individual action handlers
 * in executor_config_actions.ts.
 *
 * @module
 */

import {
  executeConfigAddChannel,
  executeConfigGet,
  executeConfigListChannels,
  executeConfigRemoveChannel,
  executeConfigSet,
  executeConfigSetModels,
  executeConfigSetSearch,
  executeConfigShow,
} from "./executor_config_actions.ts";
import {
  executeConfigSetDomainClassification,
  executeConfigSetFilesystemPath,
  executeConfigSetIntegration,
  executeConfigSetLogging,
  executeConfigSetToolFloor,
} from "./executor_config_security.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";
import type { PendingRestartSections } from "../../startup/services/config_reload_sections.ts";
import {
  changedConfigSections,
  type ConfigApprovalContext,
  confirmOwnerConfigChange,
  OPERATOR_SENTINEL_GRANTS,
  ownerApprovedChanges,
  refuseOwnerOnlyChange,
} from "./executor_config_approval.ts";
import {
  commitStagedWrite,
  parseConfigText,
  stageConfigWrite,
  type StagedConfigWrite,
} from "./executor_config_staged_write.ts";

const log = createLogger("config-manage");

/** Parameters that must be strings when present (as the tool schema declares). */
const STRING_PARAMETERS: readonly string[] = [
  "action",
  "key",
  "value",
  "channel_type",
  "channel_config",
  "provider",
  "model",
  "api_key_secret",
  "integration",
  "classification",
  "domain_pattern",
  "tool_prefix",
  "path",
  "level",
];

/** Parameters naming a config path, checked for prototype traversal. */
const PATH_PARAMETERS: readonly string[] = [
  "key",
  "channel_type",
  "integration",
  "tool_prefix",
  "domain_pattern",
  "path",
];

/** Actions that only read the configuration. */
const READ_ACTIONS: ReadonlySet<string> = new Set([
  "get",
  "show",
  "list_channels",
]);

/** Reject a parameter whose type is not the declared string (or flag). */
function rejectNonStringParameters(
  input: Record<string, unknown>,
): string | null {
  const field =
    STRING_PARAMETERS.find((name) =>
      input[name] !== undefined && typeof input[name] !== "string"
    ) ?? (input.enabled !== undefined &&
        !["string", "boolean"].includes(typeof input.enabled)
      ? "enabled"
      : undefined);
  if (field === undefined) return null;
  log.warn("Config tool input blocked: parameter is not a string", {
    operation: "enforceConfigToolInput",
    field,
  });
  return `Error: config_manage parameter '${field}' must be a string.`;
}

/** Reject config paths that traverse object prototypes. */
function rejectPrototypeTraversal(
  input: Record<string, unknown>,
): string | null {
  const field = PATH_PARAMETERS.find((name) =>
    typeof input[name] === "string" &&
    (input[name] as string).split(".").some((part) =>
      ["__proto__", "prototype", "constructor"].includes(part)
    )
  );
  if (field === undefined) return null;
  log.warn("Config tool input blocked: prototype traversal", {
    operation: "enforceConfigToolInput",
    field,
  });
  return "Error: Config paths cannot traverse object prototypes.";
}

/** Point the agent at the right tool or the operator for owner-only keys. */
function rejectOwnerOnlyInput(input: Record<string, unknown>): string | null {
  const target = input.action === "set"
    ? input.key
    : input.action === "set_integration"
    ? input.integration
    : undefined;
  if (typeof target !== "string") return null;
  const [section, setting] = target.split(".");
  if (section === "mcp" || section === "mcp_servers") {
    return "Error: Use mcp_manage for managed MCP connector changes.";
  }
  if (section === "plugins") {
    return "Error: Plugin execution grants must be configured directly by the user in triggerfish.yaml.";
  }
  if (
    section === "agent_recovery" ||
    (section === "sentinel" &&
      (setting === undefined || OPERATOR_SENTINEL_GRANTS.has(setting)))
  ) {
    return "Error: Recovery and Sentinel evidence grants must be configured directly by the operator in triggerfish.yaml.";
  }
  return null;
}

/**
 * Check a tool input before anything runs. What a write actually changes is
 * checked again on its staged result, whatever the input's shape.
 */
function enforceConfigToolInput(input: Record<string, unknown>): string | null {
  return rejectNonStringParameters(input) ?? rejectPrototypeTraversal(input) ??
    rejectOwnerOnlyInput(input);
}

/** Context required by the config_manage executor. */
export interface ConfigManageContext extends ConfigApprovalContext {
  readonly configPath: string;
  /** Startup-bound changes already saved that wait for a gateway restart. */
  readonly pendingRestart?: Pick<PendingRestartSections, "list">;
}

/**
 * Add the startup-only sections still waiting for a restart to a write
 * result, so `restart_needed` for this change and any earlier pending change
 * are both reported accurately.
 */
function withPendingRestart(
  result: string,
  pendingRestart: ConfigManageContext["pendingRestart"],
): string {
  const pending = pendingRestart?.list() ?? [];
  const parsed = pending.length ? parseToolResultObject(result) : null;
  if (!parsed || !("restart_needed" in parsed)) return result;
  return JSON.stringify({
    ...parsed,
    pending_restart_sections: pending.map(({ section }) => section),
  });
}

/** A tool result's JSON object, or null when it is not one. */
function parseToolResultObject(
  result: string,
): Record<string, unknown> | null {
  if (!result.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(result);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch (err: unknown) {
    log.debug("Config tool result is not a JSON object; left as is", {
      operation: "parseToolResultObject",
      err,
    });
    return null;
  }
}

/**
 * Create a SubsystemExecutor for config_manage.
 *
 * Returns null for non-matching tool names so the dispatch chain
 * continues to the next executor.
 */
export function createConfigManageExecutor(
  ctx: ConfigManageContext,
): (
  name: string,
  input: Record<string, unknown>,
  context?: ToolExecutionContext,
) => Promise<string | null> {
  return (name, input, context) =>
    name === "config_manage"
      ? runConfigManage(ctx, input, context)
      : Promise.resolve(null);
}

/** Check, gate and run one config_manage call; report pending restarts. */
async function runConfigManage(
  ctx: ConfigManageContext,
  input: Record<string, unknown>,
  context: ToolExecutionContext | undefined,
): Promise<string> {
  const blocked = enforceConfigToolInput(input);
  if (blocked) return blocked;
  const action = input.action as string | undefined;
  if (!action) return "Error: config_manage requires an 'action' parameter.";
  if (READ_ACTIONS.has(action)) {
    return await dispatchConfigAction(ctx, action, input);
  }
  return withPendingRestart(
    await runConfigWrite({ ctx, action, input, context }),
    ctx.pendingRestart,
  );
}

/** Input parameters recorded in the audit log; never values or secrets. */
const AUDITED_PARAMETERS: readonly string[] = [
  "key",
  "channel_type",
  "provider",
  "model",
  "integration",
  "enabled",
  "domain_pattern",
  "tool_prefix",
  "path",
  "classification",
  "level",
];

/** Where a config_manage write stopped without being written. */
type WriteStage = "stage" | "gate" | "commit";

/** A write that was not committed, with the tool result explaining why. */
interface UncommittedWrite {
  readonly stage: WriteStage;
  readonly result: string;
  /** The logged reason, when the result text must not be logged. */
  readonly reason?: string;
}

/** The audited parameters of a config_manage call. */
function auditedInput(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    AUDITED_PARAMETERS.filter((name) => input[name] !== undefined)
      .map((name) => [name, input[name]]),
  );
}

/** One config_manage write call. */
interface ConfigWriteCall {
  readonly ctx: ConfigManageContext;
  readonly action: string;
  readonly input: Record<string, unknown>;
  readonly context?: ToolExecutionContext;
}

/** Log a write that was not committed, at WARN with its stage and reason. */
function logUncommittedWrite(
  call: ConfigWriteCall,
  refused: UncommittedWrite,
): void {
  log.warn("Config change not committed via config_manage", {
    operation: "runConfigWrite",
    action: call.action,
    stage: refused.stage,
    reason: refused.reason ?? refused.result.replace(/^Error: /, ""),
    ...auditedInput(call.input),
  });
}

/** Log a committed write at INFO with the sections it changed. */
function logCommittedWrite(
  call: ConfigWriteCall,
  sections: readonly string[],
): void {
  log.info("Config change committed via config_manage", {
    operation: "runConfigWrite",
    action: call.action,
    sections,
    ...auditedInput(call.input),
  });
}

/**
 * Run a write against a private copy, gate it on what it changes, and write
 * exactly that result to the real config. Only a committed write is logged as
 * made; a staged run logs at DEBUG and a refused one at WARN.
 */
async function runConfigWrite(call: ConfigWriteCall): Promise<string> {
  const { ctx, action, input } = call;
  const staged = await stageConfigWrite(
    ctx.configPath,
    (configPath) => dispatchConfigAction({ ...ctx, configPath }, action, input),
  );
  if (!staged.ok) {
    const result = `Error: ${staged.error}`;
    logUncommittedWrite(call, { stage: "stage", result });
    return result;
  }
  return await gateAndCommitWrite(call, staged.value);
}

/**
 * The tool result for a write whose resulting config is semantically
 * identical: nothing is written and the file is left byte-identical.
 */
function unchangedWriteResult(call: ConfigWriteCall, result: string): string {
  log.debug("Config write changes nothing; nothing to commit", {
    operation: "runConfigWrite",
    action: call.action,
  });
  const parsed = parseToolResultObject(result);
  if (!parsed) return result;
  return JSON.stringify({
    ...parsed,
    changed: false,
    restart_needed: false,
    message:
      "This change leaves the configuration unchanged; nothing was written.",
  });
}

/**
 * Refuse an owner-only change, or ask the owner to approve an owner-approved
 * one. Returns the refusal tool result, or null when the write may proceed.
 */
async function gateStagedWrite(
  call: ConfigWriteCall,
  was: Record<string, unknown>,
  will: Record<string, unknown>,
): Promise<string | null> {
  return refuseOwnerOnlyChange(was, will) ??
    await confirmOwnerConfigChange(call, ownerApprovedChanges(was, will));
}

/**
 * The tool result when the config before or after the write is not a map:
 * nothing is written. The action's own error is returned when it reported
 * one; it is not logged, since a YAML error quotes the source line.
 */
function unpreparedWriteResult(call: ConfigWriteCall, result: string): string {
  const refused: UncommittedWrite = {
    stage: "stage",
    result: result.startsWith("Error:")
      ? result
      : "Error: The configuration update could not be prepared.",
    reason: "configuration does not parse to a map",
  };
  logUncommittedWrite(call, refused);
  return refused.result;
}

/** Gate a staged write on what it changes, commit it, and log the outcome. */
async function gateAndCommitWrite(
  call: ConfigWriteCall,
  staged: StagedConfigWrite,
): Promise<string> {
  const was = parseConfigText(staged.before);
  const will = parseConfigText(staged.after);
  if (!was || !will) return unpreparedWriteResult(call, staged.result);
  const sections = changedConfigSections(was, will);
  if (!sections.length) return unchangedWriteResult(call, staged.result);
  const refused = await gateStagedWrite(call, was, will);
  const uncommitted: UncommittedWrite | null = refused
    ? { stage: "gate", result: refused }
    : await commitWrite(call.ctx.configPath, staged);
  if (uncommitted) {
    logUncommittedWrite(call, uncommitted);
    return uncommitted.result;
  }
  logCommittedWrite(call, sections);
  return staged.result;
}

/** Commit a staged write; the refusal when it could not be written. */
async function commitWrite(
  configPath: string,
  staged: StagedConfigWrite,
): Promise<UncommittedWrite | null> {
  const failed = await commitStagedWrite(configPath, staged);
  return failed ? { stage: "commit", result: failed } : null;
}

/** Run one config_manage action against the config file. */
async function dispatchConfigAction(
  ctx: ConfigManageContext,
  action: string,
  input: Record<string, unknown>,
): Promise<string> {
  switch (action) {
    case "get": {
      const key = input.key as string | undefined;
      if (!key) {
        return "Error: config_manage(get) requires a 'key' parameter.";
      }
      return executeConfigGet(ctx.configPath, key);
    }
    case "set": {
      const key = input.key as string | undefined;
      const value = input.value as string | undefined;
      if (!key) {
        return "Error: config_manage(set) requires a 'key' parameter.";
      }
      if (value === undefined) {
        return "Error: config_manage(set) requires a 'value' parameter.";
      }
      return await executeConfigSet(ctx.configPath, key, value);
    }
    case "show":
      return executeConfigShow(ctx.configPath);
    case "add_channel": {
      const channelType = input.channel_type as string | undefined;
      const channelConfig = input.channel_config as string | undefined;
      if (!channelType) {
        return "Error: config_manage(add_channel) requires a 'channel_type' parameter.";
      }
      if (!channelConfig) {
        return "Error: config_manage(add_channel) requires a 'channel_config' parameter (JSON).";
      }
      return await executeConfigAddChannel(
        ctx.configPath,
        channelType,
        channelConfig,
      );
    }
    case "remove_channel": {
      const channelType = input.channel_type as string | undefined;
      if (!channelType) {
        return "Error: config_manage(remove_channel) requires a 'channel_type' parameter.";
      }
      return await executeConfigRemoveChannel(ctx.configPath, channelType);
    }
    case "list_channels":
      return executeConfigListChannels(ctx.configPath);
    case "set_search": {
      const provider = input.provider as string | undefined;
      if (!provider) {
        return "Error: config_manage(set_search) requires a 'provider' parameter.";
      }
      return await executeConfigSetSearch(
        ctx.configPath,
        provider,
        input.api_key_secret as string | undefined,
      );
    }
    case "set_models": {
      const provider = input.provider as string | undefined;
      const model = input.model as string | undefined;
      if (!provider || !model) {
        return "Error: config_manage(set_models) requires 'provider' and 'model' parameters.";
      }
      return await executeConfigSetModels(ctx.configPath, provider, model);
    }
    case "set_integration": {
      const integration = input.integration as string | undefined;
      if (!integration) {
        return "Error: config_manage(set_integration) requires an 'integration' parameter.";
      }
      return await executeConfigSetIntegration(
        ctx.configPath,
        integration,
        input,
      );
    }
    case "set_domain_classification": {
      const domainPattern = input.domain_pattern as string | undefined;
      const classification = input.classification as string | undefined;
      if (!domainPattern || !classification) {
        return "Error: config_manage(set_domain_classification) requires 'domain_pattern' and 'classification'.";
      }
      return await executeConfigSetDomainClassification(
        ctx.configPath,
        domainPattern,
        classification,
      );
    }
    case "set_tool_floor": {
      const toolPrefix = input.tool_prefix as string | undefined;
      const classification = input.classification as string | undefined;
      if (!toolPrefix || !classification) {
        return "Error: config_manage(set_tool_floor) requires 'tool_prefix' and 'classification'.";
      }
      return await executeConfigSetToolFloor(
        ctx.configPath,
        toolPrefix,
        classification,
      );
    }
    case "set_filesystem_path": {
      const path = input.path as string | undefined;
      const classification = input.classification as string | undefined;
      if (!path || !classification) {
        return "Error: config_manage(set_filesystem_path) requires 'path' and 'classification'.";
      }
      return await executeConfigSetFilesystemPath(
        ctx.configPath,
        path,
        classification,
      );
    }
    case "set_logging": {
      const level = input.level as string | undefined;
      if (!level) {
        return "Error: config_manage(set_logging) requires a 'level' parameter.";
      }
      return await executeConfigSetLogging(ctx.configPath, level);
    }
    default:
      return `Error: Unknown action "${action}". Valid actions: get, set, show, add_channel, remove_channel, list_channels, set_search, set_models, set_integration, set_domain_classification, set_tool_floor, set_filesystem_path, set_logging.`;
  }
}
