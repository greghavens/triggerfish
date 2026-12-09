import { isAbsolute } from "@std/path";
import { isDeepStrictEqual } from "node:util";
import type {
  ClassificationRule,
  ClassificationSettings,
  RuleSelector,
} from "../types/classification_settings.ts";
import {
  canFlowTo,
  type ClassificationLevel,
  parseClassification,
} from "../types/classification.ts";
import { HARDCODED_TOOL_FLOORS } from "./constants.ts";



type Config = Record<string, unknown>;
export interface ClassificationInventory {
  channels?: Record<string, ClassificationLevel>;
  integrations?: readonly string[];
  contacts?: Record<string, readonly string[]>;
  tools?: readonly string[];
  installedPlugins?: readonly string[];
  plugins?: Record<string, ClassificationLevel>;
}
interface Binding extends RuleSelector {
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
const personalLevels = ["PUBLIC", "INTERNAL"] as const;
const forbidden = new Set(["__proto__", "constructor", "prototype"]);
const object = (value: unknown): value is Config =>
  !!value && typeof value === "object" && !Array.isArray(value);
function at(config: Config, path: string[]): unknown {
  let value: unknown = config;
  for (const key of path) {
    value = object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
  }
  return value;
}
function keys(config: Config, path: string[]): string[] {
  const value = at(config, path);
  return object(value)
    ? Object.keys(value).filter((key) => !forbidden.has(key))
    : [];
}
function write(config: Config, path: string[], value: unknown) {
  let parent = config;
  for (const key of path.slice(0, -1)) {
    if (!Object.hasOwn(parent, key)) parent[key] = {};
    const next = parent[key];
    if (!object(next)) throw Error("Invalid configuration section.");
    parent = next;
  }
  if (value === undefined) delete parent[path.at(-1)!];
  else parent[path.at(-1)!] = value;
}
function level(value: unknown): ClassificationLevel {
  const parsed = parseClassification(String(value));
  if (!parsed.ok) throw Error("Choose a valid classification.");
  return parsed.value;
}
const directory = (key: string) => /\/\*{1,2}$/.test(key);
const absolute = (key: string) => isAbsolute(key) || key.startsWith("~/");
const identity = (rule: ClassificationRule) =>
  JSON.stringify([rule.kind, rule.scope, rule.target]);

/** One binding describes how to enumerate, select, validate, and persist a kind of rule. */
function bindings(
  config: Config,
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
    matches: directory,
    normalize: (k) => k && !k.endsWith("*") ? k.replace(/\/$/, "") + "/**" : k,
    valid: (k) => absolute(k) && directory(k),
  });
  targets(sourceKinds.file, "", fs, "File path", {
    live: true,
    matches: (k) => !directory(k),
    valid: (k) => absolute(k) && !k.endsWith("*"),
  });
  targets(
    sourceKinds.networkAddress,
    "",
    ["web", "domains", "classifications"],
    "Host or address",
    { live: true, valid: (key) => key.length <= 255 && /^(?:\*\.)?[a-z0-9][a-z0-9.-]*$|^\[[a-f0-9:]+\]$/i.test(key), list: ["pattern", "classification"] },
  );
  for (const name of keys(config, ["channels"])) {
    if (!object(at(config, ["channels", name]))) continue;
    const channel = ["channels", name];
    scalar(sourceKinds.channel, name, [...channel, "classification"], {
      scopeLabel: sourceKinds.channel,
      initialLevel: inventory.channels?.[name],
    });
    if (
      ["discord", "telegram", "signal", "whatsapp", "googlechat"].includes(
        name,
      ) || at(config, [...channel, "user_classifications"])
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
    if (forbidden.has(name)) continue;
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
      inventory.integrations?.includes(name) || object(at(config, [name]))
    ) scalar(sourceKinds.integration, name, [name, key]);
  }
  targets(
    sourceKinds.githubRepository,
    "",
    ["github", "classification_overrides"],
    "Owner/repository",
    { valid: (k) => /^[\w.-]+\/[\w.-]+$/.test(k) },
  );
  const mcp = object(at(config, ["mcp", "servers"]))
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
        choices: workflows.filter(object).map((w) => w.id).filter((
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

function entries(config: Config, binding: Binding): [string, unknown][] {
  const value = at(config, binding.path);
  if (binding.list) {
    const [key, field] = binding.list;
    return Array.isArray(value)
      ? value.filter((row) =>
        object(row) && typeof row[key] === "string" && row[field] !== undefined
      ).map((row) => [row[key], row[field]])
      : [];
  }
  if (!binding.field) return value === undefined ? [] : [["", value]];
  if (!object(value)) return [];
  return Object.entries(value).filter(([key]) =>
    !binding.matches || binding.matches(key)
  )
    .map((
      [key, v],
    ): [string, unknown] => [
      key,
      binding.suffix && object(v) ? v[binding.suffix] : v,
    ])
    .filter(([, v]) => v !== undefined);
}

export function classificationEditor(
  config: Config,
  inventory: ClassificationInventory = {},
) {
  const definitions = bindings(config, inventory);
  // Preserve invalid stored values in the editor so an operator can repair them.
  const storedLevel = (value: unknown) => {
    const parsed = parseClassification(String(value));
    return parsed.ok ? parsed.value : String(value);
  };
  const clipboard = storedLevel(at(config, ["filesystem", "clipboard"]) ?? "INTERNAL");
  const uploads = storedLevel(at(config, ["filesystem", "uploads"]) ?? at(config, ["filesystem", "default"]) ?? "CONFIDENTIAL");
  const rules = definitions.flatMap((b) =>
    entries(config, b).map(([target, value]) => ({
      kind: b.kind,
      scope: b.scope,
      target,
      level: storedLevel(value),
    }))
  );
  const selectors: RuleSelector[] = definitions.map((
    {
      live: _live,
      path: _path,
      list: _list,
      suffix: _suffix,
      matches: _matches,
      valid: _valid,
      normalize: _normalize,
      ...selector
    },
  ) => selector);
  return {
    kinds: Object.values(sourceKinds),
    selectors,
    settings: { clipboard, uploads, rules },
  };
}

function storeRule(
  config: Config,
  binding: Binding,
  key: string,
  value?: ClassificationLevel,
) {
  if (!binding.list) {
    const path = [...binding.path];
    if (binding.field) path.push(key);
    if (binding.suffix) path.push(binding.suffix);
    write(config, path, value);
    return;
  }
  const [identityField, levelField] = binding.list;
  const current = at(config, binding.path);
  const list: Config[] = Array.isArray(current) ? current : [];
  const index = list.findIndex((entry) =>
    object(entry) && entry[identityField] === key
  );
  if (index < 0) {
    if (value !== undefined) {
      list.push({ [identityField]: key, [levelField]: value });
    }
  } else if (value === undefined) {
    list.splice(index, 1);
  } else {
    list[index][levelField] = value;
  }
  write(config, binding.path, list);
}

function validTarget(binding: Binding, key: string) {
  if (!binding.field) return key === "";
  if (
    !key || key.length > 2048 || forbidden.has(key) || /[\p{Cc}]/u.test(key)
  ) return false;
  if (binding.valid && !binding.valid(key)) return false;
  return binding.free || binding.choices?.includes(key);
}

/** Apply only classification leaves. Preserve other keys, references, and the order of existing rules. */
export function applyClassificationSettings(
  config: Config,
  input: ClassificationSettings,
  previous: unknown,
  inventory: ClassificationInventory = {},
) {
  const old = classificationEditor(config, inventory).settings;
  if (!isDeepStrictEqual(old, previous)) {
    throw Error(
      "Classification rules changed. Reopen this section and try again.",
    );
  }
  if (!input || !Array.isArray(input.rules) || input.rules.length > 8192) {
    throw Error("Invalid classification rules.");
  }
  const definitions = bindings(config, inventory);
  const done = new Set<string>();
  const next = structuredClone(config);
  const oldById = new Map(old.rules.map((row) => [identity(row), row]));
  let restart = false;
  for (const row of input.rules) {
    if (!object(row) || typeof row.target !== "string") {
      throw Error("Invalid classification target.");
    }
    const b = definitions.find((b) =>
      b.kind === row.kind && b.scope === row.scope
    );
    if (!b) throw Error("Select an available classification source.");
    const original = identity(row);
    if (oldById.get(original)?.level === row.level) {
      if (done.has(original)) throw Error("This classification rule is listed twice.");
      done.add(original);
      continue;
    }
    const key = b.normalize
      ? b.normalize(row.target.trim())
      : row.target.trim();
    if (!validTarget(b, key)) {
      throw Error("Enter a valid " + (b.field ?? "target") + ".");
    }
    const id = identity({ ...row, target: key });
    const value = level(row.level);
    if (done.has(id)) throw Error("This classification rule is listed twice.");
    done.add(id);
    if (oldById.get(id)?.level === value) continue;
    const min = b.minimums && Object.hasOwn(b.minimums, key)
      ? b.minimums[key]
      : undefined;
    if (
      min && !canFlowTo(min, value) || b.levels && !b.levels.includes(value)
    ) {
      throw Error(
        "Choose a supported classification for " + (key || b.scope || b.kind) +
          ".",
      );
    }
    storeRule(next, b, key, value);
    if (!b.live) restart = true;
  }
  for (const row of old.rules) {
    if (done.has(identity(row))) continue;
    const b = definitions.find((b) =>
      b.kind === row.kind && b.scope === row.scope
    )!;
    if (b.required) {
      throw Error("A classification is required for " + b.scope + ".");
    }
    storeRule(next, b, row.target);
    if (!b.live) restart = true;
  }
  if (input.clipboard !== old.clipboard) {
    write(next, ["filesystem", "clipboard"], level(input.clipboard));
  }
  if (input.uploads !== old.uploads) {
    write(next, ["filesystem", "uploads"], level(input.uploads));
  }
  const intakeRule = (row: ClassificationRule) => row.kind === sourceKinds.directory || row.kind === sourceKinds.file || row.kind === sourceKinds.networkAddress;
  if (input.rules.filter(intakeRule).length > Math.max(512, old.rules.filter(intakeRule).length)) throw Error("Too many classification source rules.");
  return { config: next, restart };
}
