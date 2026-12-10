/** @module agent/dispatch/authorized_vision */

import type { OrchestratorConfig } from "../orchestrator/orchestrator_types.ts";
import type { SessionState } from "../../core/types/session.ts";
import {
  canFlowTo,
  type ClassificationLevel,
} from "../../core/types/classification.ts";
import { fingerprintToolJson } from "../../core/mcp_tool_binding.ts";

/** Apply output policy at the screenshot's external destination, before transmission. */
export async function describeAuthorizedPage(
  config: OrchestratorConfig,
  session: SessionState,
  prompt: string,
  screenshot: string,
  signal: AbortSignal,
  isCurrent: () => boolean,
  mediaType = "image/png",
  operation = "browser_describe",
): Promise<string | undefined> {
  const taint = config.getSessionTaint?.() ?? session.taint;
  const configured = config.providerRegistry;
  const snapshot = configured.modelRouteIdentity !== undefined
    ? configured
    : configured.snapshotForTurn?.();
  // Reviewed routes validate their pinned grants. Plain registries must be
  // consulted live again after output policy authorizes the image.
  const registry = snapshot?.modelRouteIdentity !== undefined
    ? snapshot
    : configured;
  const select = () => {
    const explicit = (level: ClassificationLevel) =>
      registry.requireExactClassification
        ? registry.getForClassification(level)
        : registry.getClassificationOverride?.(level);
    const provider = explicit(taint) ?? (
      taint === "PUBLIC" && !registry.requireExactClassification
        ? (config.getVisionProvider
          ? config.getVisionProvider()
          : config.visionProvider) ?? registry.getDefault()
        : undefined
    );
    if (!provider) return;
    const levels = [
      "RESTRICTED",
      "CONFIDENTIAL",
      "INTERNAL",
      "PUBLIC",
    ] as const;
    const clearance = levels.find((level) => explicit(level) === provider) ??
      "PUBLIC";
    return { provider, clearance };
  };
  const selected = select();
  if (!selected || !canFlowTo(taint, selected.clearance)) return;
  const { provider, clearance } = selected;
  const current = () => {
    if (
      !isCurrent() || (config.getSessionTaint?.() ?? session.taint) !== taint
    ) return false;
    const live = select();
    return live?.provider === provider && live.clearance === clearance;
  };
  if (!current()) return;
  const messages = [{
    role: "user",
    content: [
      {
        type: "image",
        source: { type: "base64", media_type: mediaType, data: screenshot },
      },
      { type: "text", text: prompt },
    ],
  }];
  const metadata = {
    operation,
    destination: provider.name,
    model: provider.model,
    target_classification: clearance,
    content_digest: fingerprintToolJson(messages),
  };
  const verdict = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
    session: { ...session, taint },
    input: { ...metadata, content: JSON.stringify(messages) },
    auditInput: metadata,
  });
  if (!verdict.allowed || verdict.action !== "ALLOW" || !current()) return;
  const response = await provider.complete(messages, [], {
    signal,
    modelUsageClassification: taint,
  });
  return current() ? response.content : undefined;
}
