/**
 * Guard: every key of triggerfish.yaml reloads live. A file applies as a
 * whole or is rejected as a whole, so no source file may bring back a list
 * of startup-bound sections, a pending-restart record, or a "requires a
 * restart" answer.
 */

import { assertEquals } from "@std/assert";
import { fromFileUrl, join } from "@std/path";

const SRC = fromFileUrl(new URL("../../src/", import.meta.url));

/** Text that must not appear anywhere under src/. */
const FORBIDDEN: readonly RegExp[] = [
  /STARTUP_BOUND/,
  /pending_restart/,
  /restart_needed/,
  /requires a restart/i,
];

/** Every regular file under a directory, recursively. */
async function* walkFiles(dir: string): AsyncGenerator<string> {
  for await (const entry of Deno.readDir(dir)) {
    const path = join(dir, entry.name);
    if (entry.isDirectory) yield* walkFiles(path);
    else if (entry.isFile) yield path;
  }
}

/** `path: pattern` for each forbidden pattern found in one file. */
async function findForbidden(path: string): Promise<string[]> {
  const text = await Deno.readTextFile(path);
  return FORBIDDEN.filter((pattern) => pattern.test(text)).map((pattern) =>
    `${path.slice(SRC.length)}: ${pattern.source}`
  );
}

Deno.test("hot reload guard: no restart-only config path exists in src/", async () => {
  const hits: string[] = [];
  for await (const path of walkFiles(SRC)) {
    hits.push(...await findForbidden(path));
  }
  assertEquals(hits, []);
});
