/** @module agent/dispatch/source_bound_turn */

/** A live source grant cannot be serialized into conversation history or a checkpoint. */
export const SOURCE_READ_REQUIRED =
  "Reopen this tool result to verify the current source permissions.";

export const SOURCE_RECOVERY_UNAVAILABLE =
  "Error: This live source requires an interactive, non-recoverable owner or Sentinel read.";
export const SOURCE_ANSWER_REDACTED =
  "A response based on live evidence was delivered. Reopen its source to review it again.";

/** Only local, purpose-built readers may consume live source-derived arguments. */
export function allowsSourceBoundCall(
  name: string,
  args: Record<string, unknown>,
  codeResources = false,
): boolean {
  return name === "read_more" ||
    codeResources && name === "read_mcp_resource" &&
      typeof args.server === "string" && typeof args.uri === "string" &&
      Object.keys(args).length === 2 ||
    name === "operator_runs" &&
      (args.action === "search_case_evidence" ||
        args.action === "case_evidence_detail" ||
        args.action === "preview_inventory_batch" ||
        (args.action === "execution_traces" && args.newestFirst === true &&
          (args.traceRole === "delegated" || args.traceRole === "scheduled") &&
          typeof args.id === "string" &&
          Object.keys(args).every((key) =>
            ["action", "newestFirst", "traceRole", "id", "cursor", "limit"]
              .includes(key)
          )));
}

export class SourceBoundTurn {
  private readonly checks: (() => Promise<boolean>)[] = [];

  constructor(readonly recoverable: boolean) {}

  get active(): boolean {
    return this.checks.length > 0;
  }

  retain(verify: () => Promise<boolean>): void {
    this.checks.push(verify);
  }

  snapshot(): () => Promise<boolean> {
    const checks = [...this.checks];
    return () => this.authorize(checks);
  }

  async authorize(checks = this.checks): Promise<boolean> {
    try {
      for (const check of checks) if (!await check()) return false;
      return true;
    } catch {
      return false;
    }
  }
}
