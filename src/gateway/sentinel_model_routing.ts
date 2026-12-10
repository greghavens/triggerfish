/**
 * Select an assessment model using the session's fixed data classification.
 *
 * @module
 */

import {
  isTransientModelAvailabilityError,
  ModelFailoverExhausted,
} from "../agent/providers/retry.ts";
import { readAgentProfile } from "../core/agent_profiles.ts";
import { locateSentinelCase } from "../sentinel/cases.ts";
import { sentinelModelRoleProfile } from "../sentinel/model_routes.ts";
import type { ClassificationLevel } from "../core/types/classification.ts";
import {
  listSelectableModelProfiles,
  type ModelProfileAllowlists,
  type SelectedModelProfile,
  selectedModelProvider,
} from "../core/model_profile_selection.ts";
import type {
  SentinelModelRole,
  SentinelModelRoute,
} from "../sentinel/model_routes.ts";
import type { LlmProvider, LlmProviderRegistry } from "../core/types/llm.ts";
import {
  advanceSentinelModelFallback,
  readSentinelAssessment,
  readSentinelModelRoute,
} from "../sentinel/assessment_store.ts";

/** Resolve a reviewed per-run override before the specialized profile default. */
export function sentinelRoleModelSelection(
  path: string,
  route: SentinelModelRoute,
  role: SentinelModelRole,
) {
  const direct = route.roles?.[role];
  if (direct) return { source: "role", profile: direct } as const;
  if (role === "goals" || role === "reporter" || role === "recheck") {
    const location = locateSentinelCase(path);
    const settings = location && readAgentProfile(
      location.baseDir,
      `sentinel-${role}`,
    )?.definition;
    if (settings?.role === role && settings.modelProfile) {
      return {
        source: "profile_default",
        profile: settings.modelProfile,
      } as const;
    }
  }
  const profile = sentinelModelRoleProfile(route, role);
  return profile ? { source: "role_default", profile } as const : undefined;
}

interface SentinelModelRun {
  readonly path: string;
  readonly runId: string;
  readonly revision: number;
  readonly role?: SentinelModelRole;
  readonly alternates?: readonly SelectedModelProfile[];
}

function runModelProvider(
  run: SentinelModelRun | {
    readonly path: string;
    readonly interactive: true;
    readonly role: SentinelModelRole;
  },
  resolve: (profile: SelectedModelProfile) => LlmProvider | undefined,
  defaultProvider: () => LlmProvider | undefined,
) {
  const role = run.role ?? "worker";
  const resolveProvider = (
    route: SentinelModelRoute,
    index: number,
    roleProfile: SelectedModelProfile | undefined,
  ) => {
    const profile = roleProfile ??
      (index === 0 ? route.primary : route.alternates?.[index - 1]);
    return profile
      ? resolve(profile)
      : index === 0
      ? defaultProvider()
      : undefined;
  };
  const interactive = "interactive" in run;
  let boundRun = "runId" in run ? run.runId : undefined;
  const readRoute = () => {
    if (!interactive && "runId" in run) {
      const saved = readSentinelModelRoute(run.path, run);
      return saved && { ...saved, scope: run };
    }
    const assessment = readSentinelAssessment(run.path);
    const runId = assessment?.plan.runId;
    if (!runId || !assessment) {
      return boundRun === undefined
        ? {
          route: { activeIndex: 0 } as SentinelModelRoute,
          version: 0,
          runnable: true,
          scope: undefined,
        }
        : undefined;
    }
    boundRun ??= runId;
    if (runId !== boundRun) return;
    const scope = { runId, revision: assessment.revision, allowInactive: true };
    const saved = readSentinelModelRoute(run.path, scope);
    return saved && { ...saved, runnable: true, scope };
  };
  const initial = readRoute();
  let active = initial?.runnable
    ? resolveProvider(
      initial.route,
      initial.route.activeIndex,
      sentinelRoleModelSelection(run.path, initial.route, role)?.profile,
    )
    : undefined;
  // Case chat must be able to pick up a later reviewed route without using
  // the ordinary provider to answer while the current case route is revoked.
  const approvedProvider = active ??
    (interactive ? defaultProvider() : undefined);
  if (!approvedProvider) return;
  function previewProvider() {
    if (!interactive || role !== "interactive") return;
    const current = readRoute();
    if (!current?.runnable || current.scope) return;
    const provider = defaultProvider();
    return provider?.supportsStreaming && provider.stream ? provider : undefined;
  }
  return {
    get name() {
      return active?.name ?? approvedProvider.name;
    },
    get model() {
      return active?.model;
    },
    get supportsStreaming() {
      return !!previewProvider();
    },
    get stream(): LlmProvider["stream"] {
      if (!previewProvider()) return;
      return async function* (messages, tools, options) {
        const provider = previewProvider();
        if (!provider?.stream) {
          throw new Error("The approved Sentinel model route is unavailable.");
        }
        yield* provider.stream(messages, tools, options);
      };
    },
    get contextWindow() {
      const current = readRoute();
      if (!current) return approvedProvider.contextWindow;
      const roleProfile = sentinelRoleModelSelection(
        run.path,
        current.route,
        role,
      )?.profile;
      return Math.min(...Array.from(
        { length: (current.route.alternates?.length ?? 0) + 1 },
        (_, index) =>
          resolveProvider(current.route, index, roleProfile)?.contextWindow ??
            100_000,
      ));
    },
    async complete(messages, tools, options) {
      const signal = options.signal instanceof AbortSignal
        ? options.signal
        : undefined;
      const selected = readRoute();
      const roleProfile = selected &&
        sentinelRoleModelSelection(run.path, selected.route, role)?.profile;
      let index = selected?.runnable ? selected.route.activeIndex : undefined;
      let usedFailover = false;
      while (selected && index !== undefined) {
        signal?.throwIfAborted();
        active = resolveProvider(selected.route, index, roleProfile);
        if (!active) break;
        try {
          return await active.complete(messages, tools, options);
        } catch (error) {
          signal?.throwIfAborted();
          if (
            roleProfile ||
            !selected.scope ||
            !isTransientModelAvailabilityError(error) ||
            !resolveProvider(selected.route, index + 1, roleProfile)
          ) {
            if (usedFailover) throw new ModelFailoverExhausted();
            throw error;
          }
          index = advanceSentinelModelFallback(
            run.path,
            selected.scope,
            index,
            selected.version,
          );
          if (index === undefined) throw new ModelFailoverExhausted();
          usedFailover = true;
        }
      }
      throw new Error("The approved Sentinel model route is unavailable.");
    },
  } satisfies LlmProvider;
}

export function sentinelAssessmentModelRouting(
  registry: LlmProviderRegistry,
  allowlists?: ModelProfileAllowlists,
) {
  const resolve = (profile: SelectedModelProfile) =>
    selectedModelProvider(registry, profile, "INTERNAL", allowlists);
  function withSelection(
    select: (base: LlmProviderRegistry) => LlmProvider | undefined,
  ) {
    const override = (base: LlmProviderRegistry, provider: LlmProvider) => ({
      ...base,
      getForClassification: (classification: ClassificationLevel) =>
        classification === "INTERNAL"
          ? provider
          : base.getForClassification(classification),
    });
    const selected = select(registry);
    if (!selected) {
      return { providerRegistry: registry, allowModelAccess: false };
    }
    const snapshot = registry.snapshotForTurn;
    const scoped = override(registry, selected);
    return {
      providerRegistry: snapshot
        ? {
          ...scoped,
          snapshotForTurn(priorRouteIdentity?: string) {
            const base = snapshot(priorRouteIdentity);
            const provider = select(base);
            if (!provider) throw new Error("Sentinel model route unavailable.");
            return override(base, provider);
          },
        }
        : scoped,
      allowModelAccess: true,
    };
  }
  function routedRunOptions(run: Parameters<typeof runModelProvider>[0]) {
    return withSelection((base) =>
      runModelProvider(
        run,
        resolve,
        () => base.getForClassification("INTERNAL") ?? base.getDefault(),
      )
    );
  }
  return {
    list: () => listSelectableModelProfiles(registry, "INTERNAL", allowlists),
    interactiveOptions(path: string, role: SentinelModelRole = "interactive") {
      return routedRunOptions({ path, interactive: true, role });
    },
    workerOptions(profile?: SelectedModelProfile, run?: SentinelModelRun) {
      if (run) return routedRunOptions(run);
      if (profile === undefined) {
        return { providerRegistry: registry, allowModelAccess: true };
      }
      return withSelection(() => resolve(profile));
    },
  };
}
