/**
 * Owner approval for agent-made config changes, decided from what a write
 * actually changes rather than from the shape of the tool input.
 *
 * A config_manage write is first run against a private copy of the config.
 * The parsed configuration before and after (YAML aliases resolved) is then
 * compared section by section:
 *
 * - `models` and `tool_approval` decide where credentials go and which tools
 *   run without approval, and take effect live. A change to either is applied
 *   only after the owner confirms it in the active owner session, as
 *   `daemon_manage restart` does.
 * - Plugin, MCP, recovery and Sentinel evidence grants are configured by the
 *   owner directly in triggerfish.yaml; a write that would change them is
 *   refused whatever input produced it.
 *
 * The owner editing triggerfish.yaml directly is not gated here.
 *
 * @module
 */

import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../../../core/logger/mod.ts";
import type { ToolExecutionContext } from "../../../core/types/tool.ts";

const log = createLogger("config-manage-approval");

/** Sections an agent may change only with the owner's approval. */
const OWNER_APPROVED_SECTIONS: readonly string[] = ["models", "tool_approval"];

/** Sections only the owner may change, by editing triggerfish.yaml. */
const OWNER_ONLY_SECTIONS: readonly string[] = [
  "plugins",
  "mcp",
  "mcp_servers",
  "agent_recovery",
];

/** Sentinel settings that grant evidence reads; owner-only. */
export const OPERATOR_SENTINEL_GRANTS: ReadonlySet<string> = new Set([
  "scheduled_observation_reads",
  "team_observation_reads",
  "delegated_observation_reads",
  "github_workflow_reads",
  "github_repository_visibility_reads",
]);

/** Final key segments whose values are credentials. */
const SECRET_KEY_PATTERN = /(?:api_?key|secret|token|password|license)/i;

/** Control, format and line-separator characters that could forge prompt text. */
const UNSAFE_PROMPT_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** A parsed configuration, by top-level section. */
type ParsedConfig = Readonly<Record<string, unknown>>;

/** Owner confirmation available to the config_manage executor. */
export interface ConfigApprovalContext {
  /** Out-of-band owner confirmation prompt (CLI or Tidepool). */
  readonly getConfirmPrompt?: () => (message: string) => Promise<boolean>;
}

/** Top-level sections from `sections` whose value differs. */
function changedSections(
  before: ParsedConfig,
  after: ParsedConfig,
  sections: readonly string[],
): string[] {
  return sections.filter((section) =>
    !isDeepStrictEqual(before[section], after[section])
  );
}

/** A Sentinel section's value for one grant, or undefined. */
function sentinelGrant(config: ParsedConfig, grant: string): unknown {
  const sentinel = config.sentinel;
  return sentinel && typeof sentinel === "object"
    ? (sentinel as Record<string, unknown>)[grant]
    : undefined;
}

/** Owner-only sections and Sentinel grants a write would change. */
export function ownerOnlyChanges(
  before: ParsedConfig,
  after: ParsedConfig,
): string[] {
  const grants = [...OPERATOR_SENTINEL_GRANTS].filter((grant) =>
    !isDeepStrictEqual(
      sentinelGrant(before, grant),
      sentinelGrant(after, grant),
    )
  ).map((grant) => `sentinel.${grant}`);
  return [...changedSections(before, after, OWNER_ONLY_SECTIONS), ...grants];
}

/** Every top-level section a write changes, for the audit log. */
export function changedConfigSections(
  before: ParsedConfig,
  after: ParsedConfig,
): string[] {
  const sections = [
    ...new Set([...Object.keys(before), ...Object.keys(after)]),
  ];
  return changedSections(before, after, sections).sort();
}

/** Owner-approved sections a write would change. */
export function ownerApprovedChanges(
  before: ParsedConfig,
  after: ParsedConfig,
): string[] {
  return changedSections(before, after, OWNER_APPROVED_SECTIONS);
}

/** Text as shown to the owner: control characters escaped, length bounded. */
function promptText(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value) ?? "";
  const safe = text.replace(
    UNSAFE_PROMPT_CHARS,
    (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
  return safe.length > 200 ? safe.slice(0, 200) + "…" : safe;
}

/**
 * A value as shown to the owner. A `secret:` reference is shown by its
 * reference name; any other value of a credential key is hidden. Secrets are
 * never resolved here.
 */
function displayedValue(key: string, value: unknown): string {
  if (typeof value === "string" && value.startsWith("secret:")) {
    return promptText(value);
  }
  const last = key.split(".").at(-1) ?? key;
  return SECRET_KEY_PATTERN.test(last) ? "(hidden)" : promptText(value);
}

/** The change described to the owner in the approval prompt. */
function describeConfigChange(input: Record<string, unknown>): string {
  if (input.action === "set") {
    const key = promptText(input.key);
    return `set ${key} = ${displayedValue(String(input.key), input.value)}`;
  }
  if (input.action === "set_models") {
    return `set the primary model to ${promptText(input.provider)}/${
      promptText(input.model)
    }`;
  }
  if (input.action === "set_integration") {
    return `change config section ${promptText(input.integration)}`;
  }
  return `run config_manage ${promptText(input.action)}`;
}

/**
 * Refuse a write that would change owner-only configuration. Returns the
 * tool result to return instead, or null when the write may proceed.
 */
export function refuseOwnerOnlyChange(
  before: ParsedConfig,
  after: ParsedConfig,
): string | null {
  const sections = ownerOnlyChanges(before, after);
  if (!sections.length) return null;
  log.warn("Config change blocked: owner-only configuration", {
    operation: "refuseOwnerOnlyChange",
    sections,
  });
  return "Error: Plugin, MCP, recovery and Sentinel evidence grants must be configured directly by the operator in triggerfish.yaml.";
}

/** One config_manage call waiting on the owner's approval. */
export interface ConfigApprovalRequest {
  readonly ctx: ConfigApprovalContext;
  readonly input: Record<string, unknown>;
  readonly context?: ToolExecutionContext;
}

/** Log fields for an approval decision: never the value being set. */
interface ApprovalLogFields {
  readonly operation: string;
  readonly action: unknown;
  readonly key?: string;
  readonly sections: readonly string[];
}

/** The approval log fields for a call; the value stays in the prompt only. */
function approvalLogFields(
  input: Record<string, unknown>,
  sections: readonly string[],
): ApprovalLogFields {
  return {
    operation: "confirmOwnerConfigChange",
    action: input.action,
    ...(typeof input.key === "string" ? { key: input.key } : {}),
    sections,
  };
}

/**
 * Ask the owner to approve a write that changes owner-approved sections.
 * Returns null when the write may proceed (approved, or nothing gated
 * changes), or the tool result to return instead when it is refused.
 */
export async function confirmOwnerConfigChange(
  request: ConfigApprovalRequest,
  sections: readonly string[],
): Promise<string | null> {
  if (!sections.length) return null;
  const fields = approvalLogFields(request.input, sections);
  if (
    request.context?.isCurrentInteractiveOwner?.() !== true ||
    !request.ctx.getConfirmPrompt
  ) {
    log.warn("Config change blocked: owner approval unavailable", fields);
    return `Error: Changes to ${
      sections.join(", ")
    } require the owner's approval in the active owner session.`;
  }
  const prompt = request.ctx.getConfirmPrompt();
  return await askOwner(prompt, describeConfigChange(request.input), fields);
}

/** Ask the owner; null when approved, else the refusal tool result. */
async function askOwner(
  prompt: (message: string) => Promise<boolean>,
  change: string,
  fields: ApprovalLogFields,
): Promise<string | null> {
  const approved = await prompt(
    `Allow the agent to ${change}? This changes ${
      fields.sections.join(", ")
    } and applies from the next turn.`,
  );
  if (!approved) {
    log.warn("Config change denied by the owner", fields);
    return "Configuration change cancelled by the owner.";
  }
  log.info("Config change approved by the owner", fields);
  return null;
}
