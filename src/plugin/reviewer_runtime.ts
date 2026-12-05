import { fromFileUrl, join } from "@std/path";
import { extract } from "npm:tar@8.1.3";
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
    await extract({
      file: fromFileUrl(runtime.archive),
      cwd: stage,
      strict: true,
    });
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
