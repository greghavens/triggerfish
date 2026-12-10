/**
 * Maps editable classification selectors to their configuration paths.
 *
 * @module
 */

import type { RuleSelector } from "../types/classification_settings.ts";
import { type ClassificationLevel } from "../types/classification.ts";
import { HARDCODED_TOOL_FLOORS } from "./constants.ts";

import {
  type ClassificationConfig,
  isAbsolutePattern,
  isConfigSection,
  isDirectoryPattern,
  readConfigValue,
} from "./classification_config_values.ts";

export interface ClassificationInventory {
  channels?: Record<string, ClassificationLevel>;
  integrations?: readonly string[];
  contacts?: Record<string, readonly string[]>;
  tools?: readonly string[];
  installedPlugins?: readonly string[];
  plugins?: Record<string, ClassificationLevel>;
}

export interface Binding extends RuleSelector {
  live?: boolean;
  path: string[];
  list?: readonly [string, string];
  suffix?: string;
  matches?: (key: string) => boolean;
  valid?: (key: string) => boolean;
  normalize?: (key: string) => string;
}

const sourceKinds = {
  directory: "Directory",
  file: "File",
  networkAddress: "Network address",
  channel: "Channel",
  contact: "Contact",
  pairingDefault: "Pairing default",
  channelGroup: "Channel group",
  toolFloor: "Tool floor",
  plugin: "Plugin",
  pluginFolder: "Plugin folder",
  integration: "Integration",
  githubRepository: "GitHub repository",
  mcpServer: "MCP server",
  filesystemDefault: "Filesystem default",
  secretDefault: "Secret default",
  secretPath: "Secret path",
  triggerCeiling: "Trigger ceiling",
  webhook: "Webhook",
  codingProject: "Coding project",
  operatorWorkflow: "Operator workflow",
} as const;

type SourceKind = typeof sourceKinds[keyof typeof sourceKinds];

/** List every source kind label in declaration order as a fresh array. */
export function listSourceKindLabels(): SourceKind[] {
  return Object.values(sourceKinds);
}

/** Test whether a kind is a live-reloaded directory, file, or network address source. */
export function isLiveSourceKind(kind: string): boolean {
  return kind === sourceKinds.directory || kind === sourceKinds.file ||
    kind === sourceKinds.networkAddress;
}

const personalLevels = ["PUBLIC", "INTERNAL"] as const;

const forbiddenConfigKeys = new Set(["__proto__", "constructor", "prototype"]);

/** Reject keys that can traverse or overwrite the object prototype. */
export function isForbiddenConfigKey(key: string): boolean {
  return forbiddenConfigKeys.has(key);
}

function keys(config: ClassificationConfig, path: string[]): string[] {
  const value = readConfigValue(config, path);
  return isConfigSection(value)
    ? Object.keys(value).filter((key) => !isForbiddenConfigKey(key))
    : [];
}

/** One binding describes how to enumerate, select, validate, and persist a kind of rule. */
export function buildClassificationBindings(
  config: ClassificationConfig,
  inventory: ClassificationInventory,
): Binding[] {
  const result: Binding[] = [];
  function scalar(
    kind: SourceKind,
    scope: string,
    path: string[],
    extra: Partial<Binding> = {},
  ) {
    result.push({ kind, scope, path, ...extra });
  }
  function targets(
    kind: SourceKind,
    scope: string,
    path: string[],
    field: string,
    extra: Partial<Binding> = {},
  ) {
    result.push({ kind, scope, path, field, free: true, ...extra });
  }
  const fs = ["filesystem", "paths"];
  targets(sourceKinds.directory, "", fs, sourceKinds.directory, {
    live: true,
    matches: isDirectoryPattern,
    normalize: (k) => k && !k.endsWith("*") ? k.replace(/\/$/, "") + "/**" : k,
    valid: (k) => isAbsolutePattern(k) && isDirectoryPattern(k),
  });
  targets(sourceKinds.file, "", fs, "File path", {
    live: true,
    matches: (k) => !isDirectoryPattern(k),
    valid: (k) => isAbsolutePattern(k) && !k.endsWith("*"),
  });
  targets(
    sourceKinds.networkAddress,
    "",
    ["web", "domains", "classifications"],
    "Host or address",
    {
      live: true,
      valid: (key) =>
        key.length <= 255 &&
        /^(?:\*\.)?[a-z0-9][a-z0-9.-]*$|^\[[a-f0-9:]+\]$/i.test(key),
      list: ["pattern", "classification"],
    },
  );
  for (const name of keys(config, ["channels"])) {
    if (!isConfigSection(readConfigValue(config, ["channels", name]))) continue;
    const channel = ["channels", name];
    scalar(sourceKinds.channel, name, [...channel, "classification"], {
      scopeLabel: sourceKinds.channel,
      initialLevel: inventory.channels?.[name],
    });
    if (
      ["discord", "telegram", "signal", "whatsapp", "googlechat"].includes(
        name,
      ) || readConfigValue(config, [...channel, "user_classifications"])
    ) {
      targets(
        sourceKinds.contact,
        name,
        [...channel, "user_classifications"],
        "User ID",
        {
          scopeLabel: sourceKinds.channel,
          choices: [
            ...new Set([
              ...keys(config, [...channel, "user_classifications"]),
              ...inventory.contacts?.[name] ?? [],
            ]),
          ].sort(),
        },
      );
    }
    if (["signal", "whatsapp", "googlechat"].includes(name)) {
      scalar(sourceKinds.pairingDefault, name, [
        ...channel,
        "pairing_classification",
      ], {
        scopeLabel: sourceKinds.channel,
        initialLevel: "INTERNAL",
      });
    }
    if (name === "signal" && keys(config, [...channel, "groups"]).length) {
      targets(sourceKinds.channelGroup, name, [...channel, "groups"], "Group", {
        scopeLabel: sourceKinds.channel,
        free: false,
        choices: keys(config, [...channel, "groups"]),
        suffix: "classification",
      });
    }
  }
  targets(sourceKinds.toolFloor, "", ["tools", "floors"], "Tool", {
    choices: [
      ...new Set([
        ...(inventory.tools ?? []),
        ...HARDCODED_TOOL_FLOORS.keys(),
        ...keys(config, ["tools", "floors"]),
      ]),
    ].sort(),
    free: !inventory.tools?.length,
    minimums: Object.fromEntries(HARDCODED_TOOL_FLOORS),
    valid: (k) => /^[a-zA-Z0-9_.:-]+$/.test(k),
  });
  for (
    const name of new Set([
      ...keys(config, ["plugins"]),
      ...Object.keys(inventory.plugins ?? {}),
      ...inventory.installedPlugins ?? [],
    ])
  ) {
    if (isForbiddenConfigKey(name)) continue;
    scalar(sourceKinds.plugin, name, ["plugins", name, "classification"], {
      initialLevel: inventory.plugins?.[name],
      minimums: inventory.plugins?.[name]
        ? { "": inventory.plugins[name] }
        : {},
    });
    if (name === "obsidian") {
      targets(sourceKinds.pluginFolder, name, [
        "plugins",
        name,
        "folder_classifications",
      ], "Vault folder");
    }
  }
  for (
    const [name, key] of [
      ["google", "classification"],
      ["github", "classification"],
      ["x", "classification"],
      ["notion", "classification_floor"],
      ["caldav", "classification"],
    ]
  ) {
    if (
      name === "google" || name === "github" ||
      inventory.integrations?.includes(name) ||
      isConfigSection(readConfigValue(config, [name]))
    ) scalar(sourceKinds.integration, name, [name, key]);
  }
  targets(
    sourceKinds.githubRepository,
    "",
    ["github", "classification_overrides"],
    "Owner/repository",
    { valid: (k) => /^[\w.-]+\/[\w.-]+$/.test(k) },
  );
  const mcp = isConfigSection(readConfigValue(config, ["mcp", "servers"]))
    ? ["mcp", "servers"]
    : ["mcp_servers"];
  for (const name of keys(config, mcp)) {
    scalar(sourceKinds.mcpServer, name, [...mcp, name, "classification"]);
  }
  scalar(sourceKinds.filesystemDefault, "", ["filesystem", "default"]);
  scalar(sourceKinds.secretDefault, "", [
    "secrets",
    "classification",
    "default_level",
  ]);
  targets(
    sourceKinds.secretPath,
    "",
    ["secrets", "classification", "mappings"],
    "Secret path or pattern",
    { list: ["path", "level"] },
  );
  scalar(sourceKinds.triggerCeiling, "", [
    "scheduler",
    "trigger",
    "classification_ceiling",
  ]);
  for (const name of keys(config, ["scheduler", "webhooks", "sources"])) {
    scalar(sourceKinds.webhook, name, [
      "scheduler",
      "webhooks",
      "sources",
      name,
      "classification",
    ], { required: true });
  }
  for (const name of keys(config, ["coding_projects"])) {
    scalar(
      sourceKinds.codingProject,
      name,
      ["coding_projects", name, "classification"],
      { required: true, levels: personalLevels },
    );
  }
  const workflows = config.operator_workflows;
  if (Array.isArray(workflows)) {
    targets(
      sourceKinds.operatorWorkflow,
      "",
      ["operator_workflows"],
      "Workflow",
      {
        choices: workflows.filter(isConfigSection).map((w) => w.id).filter((
          id,
        ): id is string => typeof id === "string"),
        free: false,
        required: true,
        levels: personalLevels,
        list: ["id", "classification"],
      },
    );
  }
  return result;
}
