/** Run a short, capability-free JavaScript function in a disposable Linux jail. */
import { join } from "@std/path";
import type { Result } from "../core/types/classification.ts";
import { jailProcessIsolationArgs } from "./jail_command.ts";
import { discoverProjectDeno } from "./project_toolchains.ts";

export const maximumProjectScriptBytes = 8 * 1024;
export const maximumProjectScriptReadBytes = 16 * 1024;
export const maximumProjectScriptOutputBytes = 8 * 1024;

const worker = `
import { runInNewContext } from "node:vm";
const { source, files } = JSON.parse(await new Response(Deno.stdin.readable).text());
const guest = [
  '"use strict";',
  'const files = Object.freeze(Object.assign(Object.create(null), Object.fromEntries(' + JSON.stringify(files) + ')));',
  'const read = Object.freeze((path) => {',
  '  if (typeof path !== "string" || !Object.hasOwn(files, path)) throw Error("That checkout path was not declared.");',
  '  return files[path];',
  '});',
  'const encode = JSON.stringify;',
  'const value = (function (read) {',
  source,
  '})(read);',
  'encode(value ?? null);',
].join("\\n");
const result = runInNewContext(guest, Object.create(null), {
  contextCodeGeneration: { strings: false, wasm: false },
  timeout: 2500,
  microtaskMode: "afterEvaluate",
});
if (typeof result !== "string") Deno.exit(2);
const output = new TextEncoder().encode(result);
if (output.length > ${maximumProjectScriptOutputBytes}) Deno.exit(2);
for (let offset = 0; offset < output.length;) {
  offset += await Deno.stdout.write(output.subarray(offset));
}
`;

async function readOutput(
  child: Deno.ChildProcess,
  stop: AbortController,
  limit: number,
) {
  const reader = child.stdout.getReader();
  const output = new Uint8Array(limit);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > output.length - size) {
        stop.abort();
        throw Error("Script output exceeded its limit.");
      }
      output.set(value, size);
      size += value.length;
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(
      output.subarray(0, size),
    );
  } finally {
    reader.releaseLock();
  }
}

/** Exact inputs already authorized by the coding runtime. */
export type ProjectScriptFiles = readonly (readonly [string, string])[];

export function boundedProjectScriptInput(
  source: string,
  files: ProjectScriptFiles,
): boolean {
  const encoder = new TextEncoder();
  return source.length <= maximumProjectScriptBytes &&
    encoder.encode(source).length <= maximumProjectScriptBytes &&
    files.length <= 4 &&
    files.every(([path, content]) =>
      path.length <= 1029 && content.length <= maximumProjectScriptReadBytes &&
      encoder.encode(content).length <= maximumProjectScriptReadBytes
    );
}

/** Execute a trusted worker module in the common sealed subprocess. */
export async function runProjectScriptWorker(
  module: string | Uint8Array<ArrayBuffer>,
  payload: string,
  outputBytes: number,
  signal?: AbortSignal,
): Promise<Result<string, string>> {
  const kill = new AbortController();
  const timeout = AbortSignal.timeout(6_000);
  const stop = AbortSignal.any([
    kill.signal,
    timeout,
    ...(signal ? [signal] : []),
  ]);
  let directory: string | undefined;
  try {
    const deno = await discoverProjectDeno(stop);
    if (!deno) {
      return {
        ok: false,
        error: "The isolated JavaScript runtime is unavailable.",
      };
    }
    const encoder = new TextEncoder();
    stop.throwIfAborted();
    directory = await Deno.makeTempDir({
      dir: "/dev/shm",
      prefix: "triggerfish-script-",
    });
    const bootstrap = join(directory, "worker.js");
    await Deno.writeFile(
      bootstrap,
      typeof module === "string" ? encoder.encode(module) : module,
      {
        mode: 0o600,
        createNew: true,
        signal: stop,
      },
    );
    const child = new Deno.Command("/usr/bin/prlimit", {
      args: [
        "--data=402653184",
        "--cpu=3",
        "--core=0",
        "--fsize=1048576",
        "--",
        "/usr/bin/bwrap",
        ...jailProcessIsolationArgs(true),
        "--ro-bind",
        deno.executable,
        "/runtime/deno",
        // Deno initializes its executable path through /proc/self/exe.
        // Supply that one path in the private root without mounting procfs.
        "--dir",
        "/proc",
        "--dir",
        "/proc/self",
        "--symlink",
        "/runtime/deno",
        "/proc/self/exe",
        ...deno.brewFiles?.flatMap((
          { host, jail },
        ) => ["--ro-bind", host, jail]) ?? [],
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind-try",
        "/usr/lib",
        "/usr/lib",
        "--ro-bind-try",
        "/usr/lib64",
        "/usr/lib64",
        "--ro-bind",
        bootstrap,
        "/worker.js",
        "--dev",
        "/dev",
        "--size",
        "1048576",
        "--tmpfs",
        "/tmp",
        "--remount-ro",
        "/",
        "--chdir",
        "/",
        "--setenv",
        "DENO_DIR",
        "/tmp/deno",
        "--setenv",
        "DENO_NO_UPDATE_CHECK",
        "1",
        "--",
        "/runtime/deno",
        "run",
        "--no-config",
        "--no-npm",
        "--no-remote",
        "--no-prompt",
        "--deny-read",
        "--deny-write",
        "--deny-env",
        "--deny-net",
        "--deny-run",
        "--deny-ffi",
        "--deny-sys",
        "--deny-import",
        "--v8-flags=--jitless,--max-heap-size=32",
        "/worker.js",
      ],
      cwd: "/",
      clearEnv: true,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
      signal: stop,
    }).spawn();
    const writer = child.stdin.getWriter();
    const send = async () => {
      try {
        await writer.write(encoder.encode(payload));
        await writer.close();
      } finally {
        writer.releaseLock();
      }
    };
    const results = await Promise.allSettled([
      child.status,
      readOutput(child, kill, outputBytes),
      send(),
    ]);
    stop.throwIfAborted();
    const [status, output, input] = results;
    if (
      status.status !== "fulfilled" || !status.value.success ||
      output.status !== "fulfilled" ||
      input.status !== "fulfilled"
    ) {
      return {
        ok: false,
        error: "The isolated JavaScript could not complete.",
      };
    }
    return { ok: true, value: output.value };
  } catch {
    return {
      ok: false,
      error: "The isolated JavaScript was stopped or could not complete.",
    };
  } finally {
    kill.abort();
    if (directory) {
      await Deno.remove(directory, { recursive: true }).catch(() => {});
    }
  }
}

export async function runProjectScript(
  source: string,
  files: ProjectScriptFiles,
  signal?: AbortSignal,
): Promise<string> {
  if (!boundedProjectScriptInput(source, files)) {
    return "The JavaScript input exceeded its limit.";
  }
  const result = await runProjectScriptWorker(
    worker,
    JSON.stringify({ source, files }),
    maximumProjectScriptOutputBytes,
    signal,
  );
  if (!result.ok) return result.error;
  try {
    return JSON.stringify(JSON.parse(result.value));
  } catch {
    return "The isolated JavaScript was stopped or could not complete.";
  }
}
