import { maxClassification } from "../../core/types/classification.ts";
import type { OrchestratorConfig } from "../orchestrator/orchestrator_types.ts";
import type { SessionState } from "../../core/types/session.ts";
import type { AskSystemOne } from "../../core/types/system_one.ts";
import { sessionSystemOne } from "../providers/system_one.ts";

/** Bind an external decision to the current invocation, output policy and session classification. */
export function authorizedSystemOne(
  config: Pick<OrchestratorConfig, "getSessionTaint" | "providerRegistry" | "hookRunner">,
  session: SessionState,
  signal: AbortSignal,
  current: () => boolean,
): AskSystemOne | undefined {
  const classification = () =>
    maxClassification(
      session.taint,
      config.getSessionTaint?.() ?? session.taint,
    );
  const provider = sessionSystemOne(config.providerRegistry, classification());
  if (!provider) return;
  return async (state, questions, sourceCurrent) => {
    const taint = classification();
    const available = () =>
      !signal.aborted && current() && (sourceCurrent?.() ?? true) &&
      classification() === taint &&
      sessionSystemOne(config.providerRegistry, taint) === provider;
    if (!available()) throw new Error("System One route unavailable");
    const payload = structuredClone({ state, questions });
    const destination = {
      operation: "system_one",
      destination: provider.name,
      model: provider.model,
      target_classification: taint,
    };
    const verdict = await config.hookRunner.evaluateHook("PRE_OUTPUT", {
      session: { ...session, taint },
      input: { ...destination, content: JSON.stringify(payload) },
      auditInput: destination,
    });
    if (!verdict.allowed || verdict.action !== "ALLOW" || !available()) {
      throw new Error("System One delivery denied");
    }
    const result = await provider.ask(
      payload.state,
      payload.questions,
      signal,
      session.id,
      available,
    );
    if (!available()) throw new Error("System One route changed");
    return result;
  };
}
