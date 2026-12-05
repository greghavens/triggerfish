import sources from "./chromium_sources.json" with { type: "json" };
import { installBundledRuntime } from "./install.ts";

export function chromiumDistribution(target: string) {
  if (!Object.hasOwn(sources, target)) {
    throw new Error("Unsupported Chromium target: " + target);
  }
  const source = sources[target as keyof typeof sources];
  const root = new URL("../../../.build/browser/", import.meta.url);
  return {
    ...source,
    original: new URL(source.digest + ".download", root),
    archive: new URL(source.digest + ".tar.gz", root),
  };
}

let installation: Promise<string> | undefined;
export function bundledChromium() {
  const source = chromiumDistribution(Deno.build.target);
  return installation ??= installBundledRuntime(
    source.archive,
    source.digest,
    source.executable,
  ).catch((error) => {
    installation = undefined;
    throw error;
  });
}
