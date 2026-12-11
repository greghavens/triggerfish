/** A single offline JavaScript cell and its opaque idle-session snapshot. */
import type { Result } from "../core/types/classification.ts";
import {
  boundedProjectScriptInput,
  type ProjectScriptFiles,
  runProjectScriptWorker,
} from "./project_script.ts";
import {
  maximumProjectReplOutputBytes,
  maximumProjectReplSnapshotBytes,
} from "./project_repl_protocol.ts";

export { maximumProjectReplSnapshotBytes } from "./project_repl_protocol.ts";

// IPC carries raw JSON output as a JSON string plus the base64 snapshot. The
// rendered result stays independently bounded even if it needs JSON escaping.
const maximumResponseBytes = 6 * maximumProjectReplOutputBytes +
  4 * Math.ceil(maximumProjectReplSnapshotBytes / 3) + 64;
const workerAsset = new URL("./project_repl.bundle.js", import.meta.url);

export interface ProjectReplResult {
  readonly output: string;
  readonly snapshot: Uint8Array;
}

/**
 * Run one cell, then return a new idle snapshot only on success.
 * The caller owns source authorization and the lifetime of the snapshot.
 */
export async function runProjectReplCell(
  source: string,
  files: ProjectScriptFiles,
  priorSnapshot?: Uint8Array,
  signal?: AbortSignal,
): Promise<Result<ProjectReplResult, string>> {
  if (
    !boundedProjectScriptInput(source, files) ||
    (priorSnapshot !== undefined &&
      (!priorSnapshot.length ||
        priorSnapshot.length > maximumProjectReplSnapshotBytes))
  ) {
    return {
      ok: false,
      error: "The JavaScript cell or snapshot exceeded its limit.",
    };
  }
  if (signal?.aborted) {
    return { ok: false, error: "The isolated JavaScript was stopped." };
  }
  // The installed gateway embeds this asset. The development task prepares
  // the same bundle before starting the gateway. No dependency resolution
  // or package download occurs on the execution path.
  const module = await Deno.readFile(workerAsset).catch(() => undefined);
  if (!module) {
    return {
      ok: false,
      error: "The isolated JavaScript cell worker is unavailable.",
    };
  }
  const result = await runProjectScriptWorker(
    module,
    JSON.stringify({ source, files, snapshot: priorSnapshot?.toBase64() }),
    maximumResponseBytes,
    signal,
  );
  if (!result.ok) return result;
  try {
    const wire: { output?: unknown; snapshot?: unknown } = JSON.parse(
      result.value,
    );
    if (
      typeof wire.output !== "string" || typeof wire.snapshot !== "string" ||
      new TextEncoder().encode(wire.output).length >
        maximumProjectReplOutputBytes ||
      wire.snapshot.length > 4 * Math.ceil(maximumProjectReplSnapshotBytes / 3)
    ) {
      throw Error("Invalid cell response.");
    }
    JSON.parse(wire.output);
    const snapshot = Uint8Array.fromBase64(wire.snapshot);
    if (!snapshot.length || snapshot.length > maximumProjectReplSnapshotBytes) {
      throw Error("Invalid cell snapshot size.");
    }
    return { ok: true, value: { output: wire.output, snapshot } };
  } catch {
    return {
      ok: false,
      error: "The isolated JavaScript cell returned invalid state.",
    };
  }
}
