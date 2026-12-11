/**
 * Session-scoped agent and model selection for Code conversations.
 *
 * Mirrors the upstream `session.switchAgent` and `session.switchModel`
 * operations: a selection is stored with the Code session, survives owner
 * reconnects, and applies from the session's next turn on. It never defines
 * new providers or profiles. Models resolve through the existing provider
 * registry (including `forVariant`) and agents through the reviewed agent
 * profile store. Every use is validated again for the repository
 * classification, so a later configuration change cannot widen access.
 *
 * @module
 */

import type { StorageProvider } from "../core/storage/provider.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import type { LlmProvider, LlmProviderRegistry } from "../core/types/llm.ts";
import {
  type AgentProfileRevision,
  isAgentProfileId,
  renderAgentProfilePrompt,
} from "../core/agent_profiles.ts";
import {
  type ModelProfileAllowlistSource,
  selectedModelProvider,
} from "../core/model_profile_selection.ts";
import { validModelId } from "../core/model_connection_config.ts";
import { isCodingPath } from "../core/coding_path.ts";
import {
  canSelectChatModel,
  chatModelRef,
  findChatModel,
} from "./chat_models.ts";

/** Owner Code RPC names matching the upstream session selection endpoints. */
export const codeSessionSelectionActions = new Set([
  "session.switchAgent",
  "session.switchModel",
]);

/** Private directory identity for one canonical checkout. An empty path is its root. */
export interface CodeSessionWorkingDirectory {
  readonly path: string;
  readonly checkout: string;
  readonly identity: string;
}

/** The persisted selection for one Code session. */
export interface CodeSessionSelection {
  readonly model?: string;
  readonly agent?: string;
  readonly cwd?: CodeSessionWorkingDirectory;
}

/** The subset of the reviewed agent profile store a Code session reads. */
export interface CodeAgentProfiles {
  read(id: string): AgentProfileRevision | undefined;
  list(): readonly AgentProfileRevision[];
}

/** A selection problem that is safe to show to the owner. */
export class CodeSessionSelectionError extends Error {
  override name = "CodeSessionSelectionError";
}

const selectionPrefix = "coding-session-selection:";

/** Profiles that belong to Sentinel automation and are never offered in Code. */
const reservedAgentProfiles = new Set([
  "sentinel-goals",
  "sentinel-reporter",
  "sentinel-recheck",
]);

export function codeSessionSelectionKey(channel: string): string {
  return selectionPrefix + channel;
}

function parseWorkingDirectory(value: unknown): CodeSessionWorkingDirectory | undefined {
  if (!value || typeof value !== "object") return;
  const { path, checkout, identity } = value as Record<string, unknown>;
  if (path !== "" && !isCodingPath(path) ||
    typeof checkout !== "string" || !/^[a-f0-9]{64}$/.test(checkout) ||
    typeof identity !== "string" || !/^[a-f0-9]{64}$/.test(identity)) return;
  return { path, checkout, identity };
}

function parseSelection(raw: string | null): CodeSessionSelection {
  if (!raw) return {};
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const { model, agent, cwd } = value as Record<string, unknown>;
  const directory = parseWorkingDirectory(cwd);
  return {
    ...(validModelId(model) && { model }),
    ...(isAgentProfileId(agent) && { agent }),
    ...(directory && { cwd: directory }),
  };
}

/** Durable per-session selections stored beside the Code transcript. */
export function createCodeSessionSelections(storage: StorageProvider) {
  async function read(channel: string): Promise<CodeSessionSelection> {
    return parseSelection(await storage.get(codeSessionSelectionKey(channel)));
  }

  async function write(channel: string, selection: CodeSessionSelection) {
    const key = codeSessionSelectionKey(channel);
    if (selection.model === undefined && selection.agent === undefined && selection.cwd === undefined) {
      await storage.delete(key);
    } else {
      await storage.set(key, JSON.stringify(selection));
    }
  }

  return {
    read,
    /**
     * Apply one change under a per-session lock so concurrent model and agent
     * switches do not overwrite each other. `guard` runs inside the lock
     * immediately before the write.
     */
    update(
      channel: string,
      change: Partial<Record<"model" | "agent", string | null>>,
      guard: () => Promise<void> = () => Promise.resolve(),
    ): Promise<CodeSessionSelection> {
      return navigator.locks.request(
        codeSessionSelectionKey(channel),
        async () => {
          const current = await read(channel);
          const next: { model?: string; agent?: string } = { ...current };
          for (const field of ["model", "agent"] as const) {
            if (!(field in change)) continue;
            const value = change[field];
            if (value === null || value === undefined) delete next[field];
            else next[field] = value;
          }
          await guard();
          await write(channel, next);
          return next;
        },
      );
    },
    setWorkingDirectory(
      channel: string,
      cwd: CodeSessionWorkingDirectory | undefined,
      guard: () => Promise<void>,
    ): Promise<void> {
      return navigator.locks.request(codeSessionSelectionKey(channel), async () => {
        const selection = await read(channel);
        await guard();
        await write(channel, { ...selection, cwd });
      });
    },
    /** A fork adopts the parent's selection, as it adopts instruction entries. */
    async copy(from: string, to: string) {
      const selection = await read(from);
      if (selection.model !== undefined || selection.agent !== undefined || selection.cwd !== undefined) {
        await write(to, selection);
      }
    },
    purge(channel: string) {
      return storage.delete(codeSessionSelectionKey(channel));
    },
  };
}

export type CodeSessionSelections = ReturnType<
  typeof createCodeSessionSelections
>;

/** Purge a selection without constructing a store (transcript cleanup). */
export function purgeCodeSessionSelection(
  storage: StorageProvider,
  channel: string,
) {
  return storage.delete(codeSessionSelectionKey(channel));
}

/** Copy a selection without constructing a store (transcript fork). */
export function copyCodeSessionSelection(
  storage: StorageProvider,
  from: string,
  to: string,
) {
  return createCodeSessionSelections(storage).copy(from, to);
}

/**
 * Resolve a model reference (`provider/model` or `provider/model#variant`)
 * through the configured registry for one repository classification.
 */
export function resolveCodeSessionModel(
  registry: LlmProviderRegistry,
  reference: string,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): LlmProvider {
  if (!validModelId(reference)) {
    throw new CodeSessionSelectionError("Choose a configured model.");
  }
  if (!canSelectChatModel(registry, classification, live)) {
    throw new CodeSessionSelectionError(
      "This repository classification uses an approved model route. Choose an agent with a reviewed model instead.",
    );
  }
  const provider = findChatModel(registry.listModels?.() ?? [], reference);
  if (!provider) {
    throw new CodeSessionSelectionError(
      "That model or variant is not configured.",
    );
  }
  return provider;
}

/** Model references offered for a classification, including variants. */
export function listCodeSessionModels(
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): readonly string[] {
  if (!canSelectChatModel(registry, classification, live)) return [];
  return (registry.listModels?.() ?? []).flatMap((provider) => {
    const base = chatModelRef(provider);
    return [
      base,
      ...(provider.variant ? [] : (provider.variants ?? []).flatMap(
        (variant) =>
          provider.forVariant?.(variant) ? [`${base}#${variant}`] : [],
      )),
    ];
  });
}

function codeProfileProblem(
  revision: AgentProfileRevision | undefined,
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): string | undefined {
  const definition = revision?.definition;
  if (!revision || !definition || reservedAgentProfiles.has(revision.id)) {
    return "That agent profile is unavailable.";
  }
  if (definition.automaticAdmission !== undefined) {
    return "That agent profile is reserved for automatic admission.";
  }
  if (
    definition.modelProfile &&
    !selectedModelProvider(
      registry,
      definition.modelProfile,
      classification,
      live,
    )
  ) {
    return "That agent's reviewed model is not approved for this repository classification.";
  }
  return renderAgentProfilePrompt(definition) === undefined
    ? "That agent profile prompt is unavailable."
    : undefined;
}

/** Read and validate the latest revision of a selected agent profile. */
export function resolveCodeSessionAgent(
  profiles: CodeAgentProfiles | undefined,
  id: string,
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): AgentProfileRevision {
  if (!profiles || !isAgentProfileId(id) || reservedAgentProfiles.has(id)) {
    throw new CodeSessionSelectionError("That agent profile is unavailable.");
  }
  const revision = profiles.read(id);
  const problem = codeProfileProblem(revision, registry, classification, live);
  if (problem) throw new CodeSessionSelectionError(problem);
  return revision!;
}

/** Reviewed agent profiles that can be selected for a classification. */
export function listCodeSessionAgents(
  profiles: CodeAgentProfiles | undefined,
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): readonly { readonly id: string; readonly name: string }[] {
  if (!profiles) return [];
  return profiles.list().flatMap((revision) =>
    codeProfileProblem(revision, registry, classification, live)
      ? []
      : [{ id: revision.id, name: revision.definition!.name }]
  );
}

/**
 * A live reader for the selected revision. It returns `null` once the profile
 * changes or stops validating, which makes the reviewed model route and the
 * turn boundary stop rather than continue under different settings.
 */
export function codeSessionAgentReader(
  profiles: CodeAgentProfiles | undefined,
  pinned: AgentProfileRevision,
  registry: LlmProviderRegistry,
  classification: ClassificationLevel,
  live?: ModelProfileAllowlistSource,
): () => AgentProfileRevision | null {
  return () => {
    try {
      const current = resolveCodeSessionAgent(
        profiles,
        pinned.id,
        registry,
        classification,
        live,
      );
      return current.version === pinned.version ? current : null;
    } catch {
      return null;
    }
  };
}
