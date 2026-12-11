/**
 * Resolves model references and applies an owner-selected model in chat.
 *
 * @module
 */

import { readConfigYaml, writeConfigYaml } from "../core/config_io.ts";
import type { PrimaryModelRef } from "../agent/providers/config.ts";
import { createHash } from "node:crypto";
import {
  currentModelProfileAllowlists,
  type ModelProfileAllowlistSource,
} from "../core/model_profile_selection.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import type { LlmProvider, LlmProviderRegistry } from "../core/types/llm.ts";

const classifications = [
  "PUBLIC",
  "INTERNAL",
  "CONFIDENTIAL",
  "RESTRICTED",
] as const;

/** Owner chat can change the fallback for ordinary chat at PUBLIC or INTERNAL. */
export function canSelectChatModel(
  registry: LlmProviderRegistry,
  level: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): boolean {
  return (level === "PUBLIC" || level === "INTERNAL") &&
    !Object.hasOwn(currentModelProfileAllowlists(live) ?? {}, level) &&
    !registry.requireExactClassification &&
    !registry.getClassificationOverride?.(level);
}

export function withOwnerChatModel(
  registry: LlmProviderRegistry,
  readSelection: () => LlmProvider | null | undefined,
  live?: ModelProfileAllowlistSource,
): LlmProviderRegistry {
  return {
    ...registry,
    snapshotForTurn(prior) {
      const selection = readSelection();
      if (selection === undefined) {
        if (registry.snapshotForTurn) return registry.snapshotForTurn(prior);
        if (prior !== undefined) {
          throw new Error("The original chat model is unavailable.");
        }
        return registry;
      }
      const pinned = registry.snapshotForTurn?.() ?? registry;
      const selectable = new Set(
        classifications.filter((level) =>
          canSelectChatModel(pinned, level, live)
        ),
      );
      const identity = classifications.map((level) =>
        createHash("sha256").update(JSON.stringify([
          "owner-chat-model",
          level,
          pinned.modelRouteIdentity ?? null,
          selectable.has(level)
            ? (selection
              ? [selection.name, selection.model, selection.variant]
              : "unavailable")
            : null,
        ])).digest("hex")
      ).join("");
      if (prior !== undefined && prior !== identity) {
        throw new Error("The original chat model is unavailable.");
      }
      return {
        ...pinned,
        snapshotForTurn: undefined,
        modelRouteIdentity: identity,
        getForClassification: (level) => {
          if (!selectable.has(level)) {
            const authorized = pinned.getForClassification(level);
            if (
              selection && authorized && selection.name !== authorized.name &&
              !Object.hasOwn(live ?? {}, level) &&
              !pinned.requireExactClassification &&
              !pinned.getClassificationOverride?.(level)
            ) {
              throw new Error(
                `The selected provider cannot handle ${level} chat data. Configure an explicit model route for this classification to continue.`,
              );
            }
            return authorized;
          }
          if (!selection) {
            throw new Error(
              "The selected chat model is unavailable. Choose a configured model with /model.",
            );
          }
          return selection;
        },
      };
    },
  };
}

export function chatModelRef(provider: LlmProvider): string {
  const base = provider.model
    ? `${provider.name}/${provider.model}`
    : provider.name;
  return provider.variant ? `${base}#${provider.variant}` : base;
}

export function chatModelName(provider: LlmProvider | undefined) {
  return provider?.model ??
    (provider?.name === "triggerfish" ? "auto" : undefined);
}

/** Name the exact route in status payloads, including its selected variant. */
export function chatDisplayModelName(provider: LlmProvider | undefined) {
  const base = chatModelName(provider);
  return base && provider?.variant ? `${base}#${provider.variant}` : base;
}

export function isChatModelCommand(content: string): boolean {
  return /^\/models?(?:\s|$)/.test(content.trim());
}

export function findChatModel(
  models: readonly LlmProvider[],
  query: string,
): LlmProvider | undefined {
  const exact = models.find((provider) => chatModelRef(provider) === query);
  if (exact) return exact;
  const separator = query.lastIndexOf("#");
  if (separator > 0 && separator < query.length - 1) {
    const base = models.find((provider) =>
      chatModelRef(provider) === query.slice(0, separator)
    );
    return base?.forVariant?.(query.slice(separator + 1));
  }
  const matches = models.filter((provider) => provider.model === query);
  return matches.length === 1 ? matches[0] : undefined;
}

/** Commit the selected connection before publishing it to other gateway consumers. */
export async function saveActiveChatModel(
  path: string,
  registry: LlmProviderRegistry,
  provider: LlmProvider,
  current: () => boolean,
): Promise<PrimaryModelRef> {
  const before = Deno.readTextFileSync(path);
  const config = readConfigYaml(path);
  if (!current() || !config.ok) {
    throw new Error("Could not read the model configuration.");
  }
  const models = config.value.models as {
    primary: PrimaryModelRef;
    providers: Record<string, unknown>;
  };
  if (!Object.hasOwn(models.providers, provider.name)) {
    throw new Error("The selected connection has been removed.");
  }
  const primary = {
    provider: provider.name,
    ...(provider.model && { model: provider.model }),
    ...(provider.variant && { variant: provider.variant }),
  };
  if (
    models.primary.provider !== primary.provider ||
    models.primary.model !== primary.model ||
    models.primary.variant !== primary.variant
  ) {
    const saved = await writeConfigYaml(path, {
      ...config.value,
      models: { ...models, primary },
    }, () => current() && Deno.readTextFileSync(path) === before);
    if (!saved.ok) {
      throw new Error(
        "Could not save the active connection. The configuration may have changed.",
      );
    }
  }
  registry.setDefault(provider.name, provider.model, provider.variant);
  return primary;
}
