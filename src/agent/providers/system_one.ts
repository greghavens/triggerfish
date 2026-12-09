import {
  buildJevRequest,
  DEFAULT_MODEL,
  parseJevResponse,
  SYSTEM_ONE_URL,
} from "fast-jev-compaction";
import type { SystemOneProvider } from "../../core/types/system_one.ts";
import type { ClassificationLevel } from "../../core/types/classification.ts";
import type { LlmProviderRegistry } from "../llm.ts";
import { modelInventoryURL } from "../../core/model_connection_config.ts";
import type { ModelsConfig } from "./config.ts";

export function resolveSystemOne(
  models: ModelsConfig,
): SystemOneProvider | undefined {
  const config = models.system_one;
  const gateway = models.primary.provider === "triggerfish";
  if (config?.enabled === false || (!config && !gateway)) return;
  const name = config?.provider ?? (gateway ? "triggerfish" : "typesafe");
  const connection = Object.hasOwn(models.providers ?? {}, name)
    ? models.providers[name]
    : undefined;
  if (name !== "triggerfish" && name !== "typesafe" && !connection?.endpoint) {
    throw new Error("A System One provider requires a full endpoint URL");
  }
  const apiKey = name === "triggerfish"
    ? connection?.licenseKey
    : connection?.apiKey ??
      (name === "typesafe" ? Deno.env.get("TYPESAFE_API_KEY") : undefined);
  if (!apiKey && (name === "triggerfish" || !connection?.endpoint)) return;
  const baseUrl = name === "triggerfish"
    ? (connection?.gatewayUrl ?? "https://api.trigger.fish").replace(
      /\/$/,
      "",
    ) + "/v1/systemone"
    : connection?.endpoint ?? SYSTEM_ONE_URL;
  if (!modelInventoryURL(baseUrl)) {
    throw new Error("System One requires an HTTPS or loopback HTTP endpoint");
  }
  const model = config?.model ??
    (name === "triggerfish" ? "arc-decisions-0.1" : DEFAULT_MODEL);
  return {
    name,
    model,
    allowedClassifications: config?.provider ? [...(config.allowed_classifications ?? [])] : [],
    async ask(state, questions, signal, sessionId, current) {
      const entries = Object.entries(questions);
      if (!entries.length) {
        throw new Error("System One requires at least one question");
      }
      const results = [];
      const timeout = AbortSignal.timeout(12_000);
      const batchSize =
        name === "triggerfish" || model.startsWith("arc-decisions-")
          ? 16
          : entries.length;
      for (let offset = 0; offset < entries.length; offset += batchSize) {
        const batch = Object.fromEntries(
          entries.slice(offset, offset + batchSize),
        );
        const request = buildJevRequest(
          { apiKey: apiKey ?? "", baseUrl, model },
          state,
          batch,
        );
        if (current && !current()) throw new Error("System One route changed");
        const response = await fetch(request.url, {
          method: request.method,
          headers: {
            "Content-Type": "application/json",
            ...(apiKey && { Authorization: "Bearer " + apiKey }),
            ...(name === "triggerfish" && sessionId &&
              { "X-Session-Id": sessionId }),
          },
          body: request.body,
          redirect: "error",
          signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error("System One returned HTTP " + response.status);
        }
        const parsed = parseJevResponse(
          response.status,
          true,
          await response.text(),
        );
        for (const [id, question] of Object.entries(batch)) {
          const answer = parsed.answers[id];
          if (
            !answer || answer.type !== question.type ||
            (question.type === "choice" &&
              (!("choice" in answer) ||
                !Object.hasOwn(question.criteria, answer.choice))) ||
            (question.type === "noul" &&
              (!("noul" in answer) || !Number.isFinite(answer.noul) ||
                answer.noul < 0 || answer.noul > 1)) ||
            (question.type === "score" &&
              (!("score" in answer) || !Number.isFinite(answer.score)))
          ) {
            throw new Error("Invalid System One answer");
          }
        }
        results.push(parsed);
      }
      return {
        model: results[0].model,
        answers: Object.fromEntries(
          results.flatMap((result) => Object.entries(result.answers)),
        ),
        usage: {
          input_tokens: results.reduce(
            (sum, result) => sum + (result.usage?.input_tokens ?? 0),
            0,
          ),
          output_tokens: results.reduce(
            (sum, result) => sum + (result.usage?.output_tokens ?? 0),
            0,
          ),
        },
      };
    },
  };
}

/** Higher-classification decisions require a matching pinned route or an explicit level grant. */
export function sessionSystemOne(
  registry: LlmProviderRegistry,
  taint: ClassificationLevel,
) {
  const provider = registry.getSystemOne?.(taint);
  if (!provider || !registry.getForClassification(taint)) return;
  const pinned = registry.getClassificationOverride?.(taint);
  if (
    registry.requireExactClassification &&
    (pinned?.name !== provider.name || pinned.model !== provider.model)
  ) return;
  if (pinned && pinned.name !== provider.name) return;
  if (taint !== "PUBLIC" && !pinned && !provider.allowedClassifications?.includes(taint)) return;
  return provider;
}
