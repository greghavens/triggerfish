/**
 * Runs a config_manage write against a private copy of triggerfish.yaml so
 * its exact effect is known before anything is written, then commits that
 * exact result only if the real file has not changed in the meantime.
 *
 * @module
 */

import { join } from "@std/path";
import { parse as parseYaml } from "@std/yaml";
import { writeConfigYaml } from "../../../core/config_io.ts";
import { createLogger } from "../../../core/logger/mod.ts";
import type { Result } from "../../../core/types/classification.ts";

const log = createLogger("config-manage-staged-write");

/** A write run against a private copy of the config. */
export interface StagedConfigWrite {
  /** The real file's text when the write was staged. */
  readonly before: string;
  /** The copy's text after the write. */
  readonly after: string;
  /** The tool result the write produced. */
  readonly result: string;
}

/**
 * Where a YAML parse error occurred, without its message: YAML errors quote
 * the offending source line, which can hold a configured credential.
 */
function yamlErrorPosition(err: unknown): Record<string, unknown> {
  const message = err instanceof Error ? err.message : "";
  const at = /at line (\d+), column (\d+)/.exec(message);
  return {
    errorType: err instanceof Error ? err.name : typeof err,
    ...(at ? { line: Number(at[1]), column: Number(at[2]) } : {}),
  };
}

/** Parse config text, or null when it does not parse to a map. */
export function parseConfigText(text: string): Record<string, unknown> | null {
  try {
    const parsed = parseYaml(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch (err: unknown) {
    log.debug("Staged config text does not parse", {
      operation: "parseConfigText",
      ...yamlErrorPosition(err),
    });
    return null;
  }
}

/** Run `write` against a private copy of the config at `configPath`. */
export async function stageConfigWrite(
  configPath: string,
  write: (stagedPath: string) => Promise<string>,
): Promise<Result<StagedConfigWrite, string>> {
  let before: string;
  try {
    before = Deno.readTextFileSync(configPath);
  } catch (err: unknown) {
    log.warn("Config write not staged: config unreadable", {
      operation: "stageConfigWrite",
      err,
    });
    return { ok: false, error: "Configuration file could not be read." };
  }
  const dir = await Deno.makeTempDir({ prefix: "triggerfish-config-stage-" });
  try {
    const staged = join(dir, "triggerfish.yaml");
    await Deno.writeTextFile(staged, before, { mode: 0o600 });
    const result = await write(staged);
    const after = await Deno.readTextFile(staged);
    return { ok: true, value: { before, after, result } };
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/**
 * Write the staged result to the real config, only if the real file still
 * holds the text the write was staged from. Returns an error tool result, or
 * null once written.
 */
export async function commitStagedWrite(
  configPath: string,
  staged: StagedConfigWrite,
): Promise<string | null> {
  const parsed = parseConfigText(staged.after);
  if (!parsed || !Object.keys(parsed).length) {
    log.warn("Staged config write not committed: result does not parse", {
      operation: "commitStagedWrite",
    });
    return "Error: The configuration update could not be prepared.";
  }
  const written = await writeConfigYaml(
    configPath,
    parsed,
    () => Deno.readTextFileSync(configPath) === staged.before,
  );
  if (written.ok) return null;
  log.warn("Staged config write not committed", {
    operation: "commitStagedWrite",
    reason: written.error,
  });
  return `Error: ${written.error}`;
}
