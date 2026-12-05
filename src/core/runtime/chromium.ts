import sources from "./chromium_sources.json" with { type: "json" };
import {
  installedSystemChromium,
  installSystemChromium,
  isUbuntuNoble,
} from "./chromium_linux.ts";
import { installBundledRuntime } from "./install.ts";

interface ChromiumPart {
  readonly url: string;
  readonly digest: string;
}

interface ChromiumSource extends ChromiumPart {
  readonly executable: string;
  readonly version?: string;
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
  const source = (sources as Readonly<Record<string, ChromiumSource>>)[target];
  if (!source) throw new Error("Unsupported Chromium target: " + target);
  return {
    ...distribution(source),
    ubuntuNoble: source.ubuntuNoble && distribution(source.ubuntuNoble),
  };
}

let installation: Promise<string> | undefined;
export async function bundledChromium(systemBrowser?: string) {
  const distribution = chromiumDistribution(Deno.build.target);
  const source = distribution.ubuntuNoble && await isUbuntuNoble()
    ? distribution.ubuntuNoble
    : distribution;
  const installedBrowser = await installedSystemChromium(source) ??
    systemBrowser;
  if (installedBrowser) return installedBrowser;
  if (source === distribution.ubuntuNoble) {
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
  if (
    !Deno.build.standalone || Deno.build.target !== "aarch64-unknown-linux-gnu"
  ) return;
  const source = chromiumDistribution(Deno.build.target).ubuntuNoble;
  if (source?.version) {
    await installSystemChromium({ ...source, version: source.version });
  }
}
