/**
 * Locates the Python runtime used by the reply reviewer.
 *
 * @module
 */

import { installBundledRuntime } from "../core/runtime/install.ts";
import { reviewerDistribution } from "./reviewer_distribution.ts";

let installation: Promise<string> | undefined;

export function reviewerPython(): Promise<string> {
  if (!Deno.build.standalone) {
    return Promise.resolve(Deno.build.os === "windows" ? "python" : "python3");
  }
  const runtime = reviewerDistribution(Deno.build.target);
  return installation ??= installBundledRuntime(
    runtime.archive,
    runtime.digest,
    Deno.build.os === "windows" ? "python/python.exe" : "python/bin/python3.13",
  ).catch((error) => {
    installation = undefined;
    throw error;
  });
}
