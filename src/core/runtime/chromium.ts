/**
 * Locates and provisions the bundled Chromium distribution.
 *
 * @module
 */

import sources from "./chromium_sources.json" with { type: "json" };
import {
  installedSystemChromium,
  installSystemChromium,
  needsUbuntuBrowserPackage,
} from "./chromium_linux.ts";
import { installBundledRuntime } from "./install.ts";

interface ChromiumPart {
  readonly url: string;
  readonly digest: string;
}

interface ChromiumSource extends ChromiumPart {
  readonly executable: string;
  readonly version?: string;
  readonly ubuntuDependencies?: readonly string[];
  readonly common?: ChromiumPart;
  readonly ubuntuNoble?: ChromiumSource;
}

function distribution(source: ChromiumSource) {
  const root = new URL("../../../.build/browser/", import.meta.url);
  const runtimeKey = source.common
    ? source.digest + "-" + source.common.digest
    : source.digest;
  return {
    ...source,
    runtimeKey,
    original: new URL(source.digest + ".download", root),
    archive: new URL(runtimeKey + ".tar.gz", root),
    common: source.common && {
      ...source.common,
      original: new URL(source.common.digest + ".download", root),
    },
  };
}

/** Resolve the pinned browser packages included in a gateway build. */
export function chromiumDistribution(target: string) {
  if (!Object.hasOwn(sources, target)) {
    throw new Error("Unsupported Chromium target: " + target);
  }
  const source = (sources as Readonly<Record<string, ChromiumSource>>)[target];
  return {
    ...distribution(source),
    ubuntuNoble: source.ubuntuNoble && distribution(source.ubuntuNoble),
  };
}

let installation: Promise<string> | undefined;
export async function bundledChromium(systemBrowser?: string) {
  const distribution = chromiumDistribution(Deno.build.target);
  const ubuntuNoble = await needsUbuntuBrowserPackage();
  const source = ubuntuNoble
    ? distribution.ubuntuNoble ?? distribution
    : distribution;
  const managedBrowser = ubuntuNoble
    ? await installedSystemChromium(source)
    : undefined;
  const installedBrowser = managedBrowser ?? systemBrowser;
  if (installedBrowser) return installedBrowser;
  if (ubuntuNoble) {
    throw new Error(
      "Bundled Chromium needs its Ubuntu sandbox setup. Run triggerfish dive --install-daemon.",
    );
  }
  return installation ??= installBundledRuntime(
    source.archive,
    source.runtimeKey,
    source.executable,
  ).catch((error) => {
    installation = undefined;
    throw error;
  });
}

/** Prepare system-managed files before the gateway starts on a supported host. */
export async function provisionBundledChromium(): Promise<void> {
  if (!Deno.build.standalone || !await needsUbuntuBrowserPackage()) return;
  const distribution = chromiumDistribution(Deno.build.target);
  const source = distribution.ubuntuNoble ?? distribution;
  if (source?.version) {
    await installSystemChromium({ ...source, version: source.version });
  }
}
