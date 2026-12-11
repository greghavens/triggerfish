/** Build-time bundling for the jailed REPL. This module is never run by the gateway. */
import { fromFileUrl, join } from "@std/path";

const entry = new URL("./project_repl_worker.ts", import.meta.url);
const asset = new URL("./project_repl.bundle.js", import.meta.url);

// Use the exact package and dependency integrity records from the pinned
// OpenCode lock, independently of the application's generated lockfile.
const imports = { psychoscript: "npm:psychoscript@0.16.0" };
const lock = {
  version: "5",
  specifiers: { [imports.psychoscript]: "0.16.0" },
  npm: {
    "acorn@8.16.0": {
      integrity:
        "sha512-UVJyE9MttOsBQIDKw1skb9nAwQuR5wuGD3+82K6JgJlm/Y+KI92oNsMNGZCYdDsVtRHSak0pcV5Dno5+4jh9sw==",
      bin: true,
    },
    "psychoscript@0.16.0": {
      integrity:
        "sha512-0Wf+o5kut5kLbILX58RqNoF61rqwwD7wdhqPhoVO1oyaDB22Gkn+6Iuz4oABty1hGTZiPunpF0jSN6TlqFrQxg==",
      dependencies: ["acorn"],
    },
  },
};

export async function bundleProjectReplWorker(): Promise<string> {
  const directory = await Deno.makeTempDir({
    dir: fromFileUrl(new URL(".", asset)),
    prefix: ".project-repl-",
  });
  try {
    const lockPath = join(directory, "deno.lock");
    const staged = join(directory, "worker.js");
    const map = join(directory, "imports.json");
    await Promise.all([
      Deno.writeTextFile(lockPath, JSON.stringify(lock), { createNew: true }),
      Deno.writeTextFile(map, JSON.stringify({ imports }), { createNew: true }),
    ]);
    const result = await new Deno.Command(Deno.execPath(), {
      args: [
        "bundle",
        "--no-config",
        "--frozen",
        "--lock=" + lockPath,
        "--import-map=" + map,
        fromFileUrl(entry),
        "-o",
        staged,
      ],
      stdout: "inherit",
      stderr: "inherit",
    }).spawn().status;
    if (!result.success) {
      throw Error("Failed to bundle the offline JavaScript cell worker.");
    }
    await Deno.rename(staged, asset);
    return fromFileUrl(asset);
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
}

if (import.meta.main) await bundleProjectReplWorker();
