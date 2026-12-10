/** @module core/security/classification_settings */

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

import {
  type ClassificationConfig,
  classificationRuleKey,
  isConfigSection,
  readConfigValue,
  requireClassificationLevel,
  writeConfigValue,
} from "./classification_config_values.ts";
import {
  type Binding,
  buildClassificationBindings,
  type ClassificationInventory,
  isForbiddenConfigKey,
  isLiveSourceKind,
  listSourceKindLabels,
} from "./classification_bindings.ts";

export type { ClassificationInventory } from "./classification_bindings.ts";

function entries(
  config: ClassificationConfig,
  binding: Binding,
): [string, unknown][] {
  const value = readConfigValue(config, binding.path);
  if (binding.list) {
    const [key, field] = binding.list;
    return Array.isArray(value)
      ? value.filter((row) =>
        isConfigSection(row) && typeof row[key] === "string" &&
        row[field] !== undefined
      ).map((row) => [row[key], row[field]])
      : [];
  }
  if (!binding.field) return value === undefined ? [] : [["", value]];
  if (!isConfigSection(value)) return [];
  return Object.entries(value).filter(([key]) =>
    !binding.matches || binding.matches(key)
  )
    .map((
      [key, v],
    ): [string, unknown] => [
      key,
      binding.suffix && isConfigSection(v) ? v[binding.suffix] : v,
    ])
    .filter(([, v]) => v !== undefined);
}

export function classificationEditor(
  config: ClassificationConfig,
  inventory: ClassificationInventory = {},
) {
  const definitions = buildClassificationBindings(config, inventory);
  // Preserve invalid stored values in the editor so an operator can repair them.
  const storedLevel = (value: unknown) => {
    const parsed = parseClassification(String(value));
    return parsed.ok ? parsed.value : String(value);
  };
  const clipboard = storedLevel(
    readConfigValue(config, ["filesystem", "clipboard"]) ?? "INTERNAL",
  );
  const uploads = storedLevel(
    readConfigValue(config, ["filesystem", "uploads"]) ??
      readConfigValue(config, ["filesystem", "default"]) ?? "CONFIDENTIAL",
  );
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
    kinds: listSourceKindLabels(),
    selectors,
    settings: { clipboard, uploads, rules },
  };
}

function storeRule(
  config: ClassificationConfig,
  binding: Binding,
  key: string,
  value?: ClassificationLevel,
) {
  if (!binding.list) {
    const path = [...binding.path];
    if (binding.field) path.push(key);
    if (binding.suffix) path.push(binding.suffix);
    writeConfigValue(config, path, value);
    return;
  }
  const [identityField, levelField] = binding.list;
  const current = readConfigValue(config, binding.path);
  const list: ClassificationConfig[] = Array.isArray(current) ? current : [];
  const index = list.findIndex((entry) =>
    isConfigSection(entry) && entry[identityField] === key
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
  writeConfigValue(config, binding.path, list);
}

function validTarget(binding: Binding, key: string) {
  if (!binding.field) return key === "";
  if (
    !key || key.length > 2048 || isForbiddenConfigKey(key) ||
    /[\p{Cc}]/u.test(key)
  ) return false;
  if (binding.valid && !binding.valid(key)) return false;
  return binding.free || binding.choices?.includes(key);
}

/** Apply only classification leaves. Preserve other keys, references, and the order of existing rules. */
export function applyClassificationSettings(
  config: ClassificationConfig,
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
  const definitions = buildClassificationBindings(config, inventory);
  const done = new Set<string>();
  const next = structuredClone(config);
  const oldById = new Map(
    old.rules.map((row) => [classificationRuleKey(row), row]),
  );
  let restart = false;
  for (const row of input.rules) {
    if (!isConfigSection(row) || typeof row.target !== "string") {
      throw Error("Invalid classification target.");
    }
    const b = definitions.find((b) =>
      b.kind === row.kind && b.scope === row.scope
    );
    if (!b) throw Error("Select an available classification source.");
    const original = classificationRuleKey(row);
    if (oldById.get(original)?.level === row.level) {
      if (done.has(original)) {
        throw Error("This classification rule is listed twice.");
      }
      done.add(original);
      continue;
    }
    const key = b.normalize
      ? b.normalize(row.target.trim())
      : row.target.trim();
    if (!validTarget(b, key)) {
      throw Error("Enter a valid " + (b.field ?? "target") + ".");
    }
    const id = classificationRuleKey({ ...row, target: key });
    const value = requireClassificationLevel(row.level);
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
    if (done.has(classificationRuleKey(row))) continue;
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
    writeConfigValue(
      next,
      ["filesystem", "clipboard"],
      requireClassificationLevel(input.clipboard),
    );
  }
  if (input.uploads !== old.uploads) {
    writeConfigValue(
      next,
      ["filesystem", "uploads"],
      requireClassificationLevel(input.uploads),
    );
  }
  const intakeRule = (row: ClassificationRule) => isLiveSourceKind(row.kind);
  if (
    input.rules.filter(intakeRule).length >
      Math.max(512, old.rules.filter(intakeRule).length)
  ) throw Error("Too many classification source rules.");
  return { config: next, restart };
}
