/** @module sentinel/linked_seed_task */

/** One operator-approved graph investigation or live objective for a newly linked case. */
export interface SentinelLinkedSeedTask {
  readonly kind: "trace" | "impact" | "exploit";
  readonly nodeId: string;
  readonly objective?: string;
}

export function parseSentinelLinkedSeedTask(
  value: unknown,
): SentinelLinkedSeedTask | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { kind, nodeId, objective, ...unexpected } = value as Record<
    string,
    unknown
  >;
  if (
    Object.keys(unexpected).length ||
    (kind !== "trace" && kind !== "impact" && kind !== "exploit") ||
    typeof nodeId !== "string" || !nodeId.trim() || nodeId.length > 100 ||
    nodeId.includes("\\0")
  ) return;
  if (
    kind === "exploit"
      ? typeof objective !== "string" || !objective.trim() ||
        objective.length > 4096 || /[\p{Cc}\p{Cf}]/u.test(objective)
      : objective !== undefined
  ) return;
  return {
    kind,
    nodeId,
    ...(typeof objective === "string" && { objective: objective.trim() }),
  };
}
