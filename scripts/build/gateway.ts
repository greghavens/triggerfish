import { fromFileUrl } from "@std/path";
import { bundleProjectReplWorker } from "../../src/exec/project_repl_bundle.ts";
import { chromiumDistribution } from "../../src/core/runtime/chromium.ts";
import { reviewerDistribution } from "../../src/plugin/reviewer_distribution.ts";

const [target = Deno.build.target, output = "triggerfish", ...options] =
  Deno.args;
const runtime = reviewerDistribution(target);
async function fetchVerified(url: string, archive: URL, digest: string) {
  await Deno.mkdir(new URL(".", archive), { recursive: true });
  async function matches(bytes: Uint8Array<ArrayBuffer>) {
    const hash = await crypto.subtle.digest("SHA-256", bytes);
    return new Uint8Array(hash).toHex() === digest;
  }
  try {
    if (await matches(await Deno.readFile(archive))) return;
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error("Download failed: " + response.status + " " + url);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!await matches(bytes)) throw new Error("Checksum mismatch: " + url);
  const staged = new URL(crypto.randomUUID(), new URL(".", archive));
  try {
    await Deno.writeFile(staged, bytes);
    await Deno.rename(staged, archive);
  } finally {
    await Deno.remove(staged).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
const browser = chromiumDistribution(target);
const browsers = browser.ubuntuNoble
  ? [browser, browser.ubuntuNoble]
  : [browser];

async function packageChromium(source: (typeof browsers)[number]) {
  await Promise.all([
    fetchVerified(source.url, source.original, source.digest),
    source.common &&
    fetchVerified(
      source.common.url,
      source.common.original,
      source.common.digest,
    ),
  ]);
  const repack = await new Deno.Command(
    Deno.build.os === "windows" ? "python" : "python3",
    {
      args: [
        "scripts/build/chromium.py",
        fromFileUrl(source.original),
        fromFileUrl(source.archive),
        ...(source.common
          ? ["--common", fromFileUrl(source.common.original)]
          : []),
        ...(source.ubuntuDependencies
          ? ["--ubuntu-dependencies", source.ubuntuDependencies.join(", ")]
          : []),
      ],
      stdout: "inherit",
      stderr: "inherit",
    },
  ).spawn().status;
  if (!repack.success) {
    throw new Error("Failed to package Chromium for " + target);
  }
}

const [replWorker] = await Promise.all([
  bundleProjectReplWorker(),
  fetchVerified(runtime.url, runtime.archive, runtime.digest),
  ...browsers.map(packageChromium),
]);

const assets = [
  "config/",
  "src/skills/",
  "src/core/image/document_worker.ts",
  "src/core/image/assets/",
  "src/core/image/fonts/",
  "src/exec/sandbox/worker.ts",
  replWorker,
  "src/plugin/bundled/",
  "src/plugin/worker_runtime.ts",
  "src/tools/tidepool/dist/index.html",
  fromFileUrl(runtime.archive),
  ...browsers.map((source) => fromFileUrl(source.archive)),
];
const command = new Deno.Command(Deno.execPath(), {
  args: [
    "compile",
    ...options,
    "--allow-all",
    "--target",
    target,
    ...assets.flatMap((path) => ["--include", path]),
    "--output",
    output,
    "src/cli/main.ts",
  ],
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
});
Deno.exit((await command.spawn().status).code);
