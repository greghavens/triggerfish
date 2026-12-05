import { dirname, join } from "@std/path";
import { UntarStream } from "jsr:@std/tar@0.1.10/untar-stream";
import { resolveBaseDir } from "../cli/config/paths.ts";
import { reviewerDistribution } from "./reviewer_distribution.ts";

let installation: Promise<string> | undefined;

/** The OS must launch Python from disk. Publish a complete private runtime atomically. */
async function installRuntime() {
  const runtime = reviewerDistribution(Deno.build.target);
  const cache = join(resolveBaseDir(), "runtimes");
  const directory = join(cache, runtime.digest);
  const binary = Deno.build.os === "windows"
    ? ["python", "python.exe"]
    : ["python", "bin", "python3.13"];
  const executable = join(directory, ...binary);
  try {
    if ((await Deno.stat(executable)).isFile) return executable;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  await Deno.mkdir(cache, { recursive: true, mode: 0o700 });
  const stage = await Deno.makeTempDir({ dir: cache, prefix: "reviewer-" });
  try {
    const archive = await Deno.open(runtime.archive);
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
          "Unsupported entry in pinned reviewer archive: " + entry.path,
        );
      }
    }
    if (!(await Deno.stat(join(stage, ...binary))).isFile) {
      throw new Error("Incomplete reviewer runtime");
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

export function reviewerPython(): Promise<string> {
  if (!Deno.build.standalone) {
    return Promise.resolve(Deno.build.os === "windows" ? "python" : "python3");
  }
  return installation ??= installRuntime().catch((error) => {
    installation = undefined;
    throw error;
  });
}
