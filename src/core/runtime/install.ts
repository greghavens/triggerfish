/** @module core/runtime/install */

import { dirname, join } from "@std/path";
import { UntarStream } from "@std/tar/untar-stream";
import { resolveBaseDir } from "./data_dir.ts";

export async function installBundledRuntime(
  archiveUrl: URL,
  digest: string,
  binary: string,
): Promise<string> {
  const cache = join(resolveBaseDir(), "runtimes");
  const directory = join(cache, digest);
  const executable = join(directory, binary);
  try {
    if ((await Deno.stat(executable)).isFile) return executable;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await Deno.mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await Deno.makeTempDir({ dir: cache, prefix: "extract-" });
  try {
    const archive = await Deno.open(archiveUrl);
    const entries = archive.readable.pipeThrough(
      new DecompressionStream("gzip"),
    ).pipeThrough(new UntarStream());
    for await (const entry of entries) {
      const path = join(stage, entry.path);
      await Deno.mkdir(dirname(path), { recursive: true });
      if (entry.header.typeflag === "0" && entry.readable) {
        const file = await Deno.open(path, {
          createNew: true,
          write: true,
          mode: entry.header.mode,
        });
        await entry.readable.pipeTo(file.writable);
      } else if (entry.header.typeflag === "2") {
        await Deno.symlink(entry.header.linkname, path);
      } else if (entry.header.typeflag === "5") {
        await Deno.mkdir(path, { recursive: true });
      } else {
        throw new Error(
          "Unsupported entry in pinned runtime archive: " + entry.path,
        );
      }
    }
    if (!(await Deno.stat(join(stage, binary))).isFile) {
      throw new Error("Incomplete bundled runtime");
    }
    try {
      await Deno.rename(stage, directory);
    } catch (error) {
      // Another gateway may have installed this immutable distribution concurrently.
      if (!(await Deno.stat(executable).catch(() => undefined))?.isFile) {
        throw error;
      }
    }
    return executable;
  } finally {
    await Deno.remove(stage, { recursive: true }).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
