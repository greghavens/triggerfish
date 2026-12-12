/** Confined shell commands for Code checkouts and scoped project operations. @module */

import { join } from "@std/path";
import { getToolEgressProxyUrl } from "../core/security/tool_egress_proxy.ts";
import {
  attachNetnsSeal,
  buildSealedCommand,
  toolProxyEnv,
} from "../exec/command.ts";
import {
  type CommandCheckout,
  jailCommandArgs,
  writeJailInput,
} from "../exec/jail_command.ts";
import { deleteNetnsSeal } from "../exec/netns_seal.ts";
import { discoverProjectToolchains } from "../exec/project_toolchains.ts";
import type { JailSnapshot } from "../exec/memory_jail.ts";
import { type FileVersion, isFileVersion } from "./project_file_versions.ts";
import {
  type CodeSessionEnvironment,
  parseCodeSessionEnvironment,
} from "./code_session_environment.ts";

const privateRoot = "/work";
const commandDiskBudget = 64 * 1024 * 1024;
const outputLimit = 16_000;

export async function runProjectCommand(options: {
  readonly command: string;
  readonly cwd?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Vetted session variables added to the fixed sandbox environment. */
  readonly environment?: CodeSessionEnvironment;
} & (
  | { readonly snapshot: JailSnapshot; readonly outputs: readonly string[] }
  | { readonly checkout: CommandCheckout }
)): Promise<
  {
    readonly text: string;
    readonly code?: number;
    readonly outputs?: ReadonlyMap<string, FileVersion>;
  }
> {
  const { command, cwd, timeoutMs, signal } = options;
  const checkout = "checkout" in options ? options.checkout : undefined;
  const root = checkout?.commonGitDirectory ? checkout.repository : privateRoot;
  const outputs = "outputs" in options ? options.outputs : [];
  const snapshot = "snapshot" in options
    ? options.snapshot
    : { revision: 0, files: [], directories: [] };
  let environment: CodeSessionEnvironment;
  try {
    environment = parseCodeSessionEnvironment(options.environment ?? {});
  } catch {
    return { text: "The Code session environment is unsupported." };
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const argv = jailCommandArgs(
      root,
      commandDiskBudget,
      { toolchains: await discoverProjectToolchains(stop), checkout },
    );
    const [executable, ...args] = argv;
    stop.throwIfAborted();
    const proxy = getToolEgressProxyUrl();
    const spawn: Deno.CommandOptions = {
      cwd: "/",
      clearEnv: true,
      env: {
        PATH: "/tools:/tools/goroot/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
        ...(proxy && toolProxyEnv(proxy)),
      },
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
      signal: stop,
    };
    const sealed = await buildSealedCommand(command, spawn, argv);
    const process = sealed?.command ??
      new Deno.Command(executable, { ...spawn, args });
    let child: Deno.ChildProcess;
    try {
      child = process.spawn();
    } catch (error) {
      if (sealed) await deleteNetnsSeal(sealed.seal.host);
      throw error;
    }
    const [result, inputError] = await Promise.all([
      child.output(),
      writeJailInput(
        child,
        command,
        root,
        join(root, cwd ?? ""),
        snapshot,
        commandDiskBudget,
        outputs,
        environment,
      ).then(() => null, (error) => error),
      attachNetnsSeal(child, sealed, "runProjectCommand"),
    ]);
    stop.throwIfAborted();
    if (!result.success || inputError) {
      return {
        text: "The project command sandbox could not start or complete.",
      };
    }
    const decoder = new TextDecoder();
    const { stdout, stderr, code, exports, export_error } = JSON.parse(
      decoder.decode(result.stdout),
    );
    const status = code < 0 ? 128 - code : code;
    const output = [
      `Exit status: ${status}`,
      decoder.decode(Uint8Array.fromBase64(stdout)),
      decoder.decode(Uint8Array.fromBase64(stderr)),
    ].filter(Boolean).join("\n");
    const text = output.length > outputLimit
      ? output.slice(0, outputLimit) + "\n[Output truncated]"
      : output;
    if (export_error) {
      return {
        text: text + "\nThe selected files could not be collected.",
        code: status,
      };
    }
    if (code !== 0 || outputs.length === 0) return { text, code: status };
    if (!Array.isArray(exports) || exports.length !== outputs.length) {
      throw Error("Incomplete command outputs.");
    }
    const after = new Map<string, FileVersion>();
    for (const [index, exportEntry] of exports.entries()) {
      const [path, version] = exportEntry;
      if (path !== outputs[index] || !isFileVersion(version)) {
        throw Error("Invalid command output.");
      }
      if (version) after.set(path, version);
    }
    return { text, code: status, outputs: after };
  } catch {
    if (signal?.aborted) return { text: "The project command was cancelled." };
    if (timeout.aborted) {
      return { text: "The project command reached its timeout." };
    }
    return { text: "The project command requires an available Linux sandbox." };
  }
}
