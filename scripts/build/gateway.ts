import { fromFileUrl } from "@std/path";
import { reviewerDistribution } from "../../src/plugin/reviewer_distribution.ts";

const [target = Deno.build.target, output = "triggerfish", ...options] =
  Deno.args;
const runtime = reviewerDistribution(target);
await Deno.mkdir(new URL(".", runtime.archive), { recursive: true });

async function verify(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(hash).toHex() === runtime.digest;
}

let cached = false;
try {
  cached = await verify(await Deno.readFile(runtime.archive));
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error;
}
if (!cached) {
  const response = await fetch(runtime.url);
  if (!response.ok) {
    throw new Error("Reviewer runtime download failed: " + response.status);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!await verify(bytes)) {
    throw new Error("Reviewer runtime checksum mismatch for " + target);
  }
  const staged = new URL(crypto.randomUUID(), new URL(".", runtime.archive));
  try {
    await Deno.writeFile(staged, bytes);
    await Deno.rename(staged, runtime.archive);
  } finally {
    await Deno.remove(staged).catch((error) => {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
    });
  }
}
const assets = [
  "config/",
  "src/skills/",
  "src/core/image/document_worker.ts",
  "src/core/image/assets/",
  "src/core/image/fonts/",
  "src/exec/sandbox/worker.ts",
  "src/plugin/bundled/",
  "src/plugin/worker_runtime.ts",
  "src/tools/tidepool/dist/index.html",
  fromFileUrl(runtime.archive),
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
