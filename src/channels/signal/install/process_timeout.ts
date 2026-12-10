/**
 * Child-process timeout guard shared by signal-cli and Java probes.
 *
 * @module
 */

import { createLogger } from "../../../core/logger/logger.ts";

const log = createLogger("signal");

/** Race a spawned process against a 15-second timeout to prevent hanging. */
export async function raceSignalProcessWithTimeout(
  child: Deno.ChildProcess,
): Promise<Deno.CommandOutput | null> {
  const result = await Promise.race([
    child.output(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 15_000)),
  ]);
  if (result === null) {
    try {
      child.kill();
    } catch (_err: unknown) {
      log.debug("Process cleanup: already terminated");
    }
  }
  return result;
}
