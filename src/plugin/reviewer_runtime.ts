import { join } from "@std/path";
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
    const archive = join(stage, "runtime.tar");
    const input = await Deno.open(runtime.archive);
    const output = await Deno.open(archive, { createNew: true, write: true });
    await input.readable.pipeThrough(new DecompressionStream("gzip")).pipeTo(
      output.writable,
    );
    const tar = Deno.build.os === "windows"
      ? join(Deno.env.get("SystemRoot") ?? "C:\\Windows", "System32", "tar.exe")
      : "/usr/bin/tar";
    const extraction = await new Deno.Command(tar, {
      args: ["-xf", archive, "-C", stage],
      stderr: "piped",
    }).output();
    if (!extraction.success) {
      throw new Error(
        "Reviewer runtime extraction failed: " +
          new TextDecoder().decode(extraction.stderr),
      );
    }
    await Deno.remove(archive);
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
