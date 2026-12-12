/**
 * Shell command execution within the agent workspace.
 *
 * Resolves the effective working directory (per-call cwd, options override,
 * or workspace root), validates it against the path jail and verifies it
 * exists on disk, then spawns `/bin/sh` in a sanitized environment.
 *
 * @module
 */

import type { Result } from "../core/types/classification.ts";
import type { Workspace } from "./workspace.ts";
import { join, relative, resolve } from "@std/path";
import { isRealPathWithinJail } from "../core/security/path_jail.ts";
import { extractCommandPaths } from "../core/security/command_path_extraction.ts";
import { collectJailOutput, jailCommandArgs, writeJailInput } from "./jail_command.ts";
import { buildSafeEnv } from "./sanitize.ts";
import { createLogger } from "../core/logger/logger.ts";
import { getToolEgressProxyUrl, toolIsolationRequired } from "../core/security/tool_egress_proxy.ts";
import {
  createNetnsSeal,
  deleteNetnsSeal,
  moveNetnsSealIntoNamespace,
  type NetnsSeal,
  netnsSealAvailable,
} from "./netns_seal.ts";
import type { ExecToolsOptions, RunResult } from "./tools.ts";

const log = createLogger("exec");
const cwdHint =
  'Use cwd "." for the active workspace root or a workspace-relative subdirectory.';

/** Proxy exports forcing proxy-aware tools through the tool egress path. */
export function toolProxyEnv(url: string): Record<string, string> {
  return {
    "HTTP_PROXY": url,
    "HTTPS_PROXY": url,
    "http_proxy": url,
    "https_proxy": url,
    "ALL_PROXY": url,
    "NO_PROXY": "127.0.0.1,localhost,::1",
  };
}

// ─── Network namespace seal (runc veth pattern) ─────────────────────
//
// The gateway-side veth create/move primitives live in ./netns_seal.ts,
// shared with the isolated terminals. Each sealed command runs inside a
// fresh user+network namespace whose only reachable service is the tool
// egress proxy on 127.0.0.2, carried over a per-command veth.

/**
 * Inner wrapper run inside the sealed namespace before the real command.
 * Parameters arrive via TF_SEAL_* environment variables. It hides the
 * resolver IPC sockets (nss-resolve would otherwise answer DNS through
 * systemd-resolved's unix sockets, bypassing the network namespace),
 * signals the gateway (ready sentinel), waits for the veth to be moved
 * in, brings up loopback and the veth with a route to the tool egress
 * proxy, then execs the command. If the veth never arrives the namespace
 * stays route-less, which fails closed.
 */
const SEAL_WRAPPER = `
mount --bind /dev/null /run/dbus/system_bus_socket 2>/dev/null
mount --bind /dev/null /run/systemd/resolve/io.systemd.Resolve 2>/dev/null
mount --bind /dev/null /run/systemd/resolve/io.systemd.Resolve.Monitor 2>/dev/null
touch "$TF_SEAL_READY" 2>/dev/null
i=0
while [ $i -lt 100 ]; do
  ip link show "$TF_SEAL_DEV" >/dev/null 2>&1 && break
  i=$((i+1))
  sleep 0.1
done
ip link set lo up 2>/dev/null
ip addr add 127.0.0.1/8 dev lo 2>/dev/null
ip link set "$TF_SEAL_DEV" up
ip addr add "$TF_SEAL_CHILD_IP/30" dev "$TF_SEAL_DEV"
echo 1 > "/proc/sys/net/ipv4/conf/$TF_SEAL_DEV/route_localnet" 2>/dev/null
ip route add 127.0.0.2/32 via "$TF_SEAL_HOST_IP"
exec /bin/sh -c "$TF_TOOL_COMMAND"
`;

/** Poll for the child's ready sentinel inside its fresh namespace. */
async function waitForSealReady(
  readyPath: string | undefined,
  pid: number,
  timeoutMs: number,
): Promise<boolean> {
  const originalNamespace = readyPath ? undefined : await Deno.readLink("/proc/self/ns/net");
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    try {
      if (readyPath) {
        await Deno.stat(readyPath);
        return true;
      }
      if (await Deno.readLink(`/proc/${pid}/ns/net`) !== originalNamespace) return true;
    } catch {
      // Sentinel not created yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

/** A sealed spawn awaiting its veth attachment after spawn(). */
export interface SealedSpawn {
  readonly command: Deno.Command;
  readonly seal: NetnsSeal;
  readonly readyPath?: string;
}

/**
 * Build the Deno.Command for a tool subprocess sealed in a fresh
 * user+network namespace. When Tor egress is active and the seal
 * primitives are available, the command runs inside a namespace whose
 * only reachable service is the tool egress proxy on 127.0.0.2, carried
 * over a per-command veth. Returns null when no seal applies; the caller
 * then spawns directly (direct mode, or Tor without seal primitives).
 *
 * A jailed shell receives its network interface before entering the
 * separate filesystem sandbox. Only the trusted setup runs outside bwrap.
 */
export async function buildSealedCommand(
  shellCommand: string,
  spawn: Deno.CommandOptions,
  jailedArgv?: readonly string[],
): Promise<SealedSpawn | null> {
  const egressUrl = getToolEgressProxyUrl();
  if (!egressUrl) return null;
  const seal = await netnsSealAvailable() ? await createNetnsSeal() : null;
  if (!seal) {
    if (toolIsolationRequired()) throw Error("Required command network isolation is unavailable.");
    return null;
  }
  const tmp = Deno.env.get("TMPDIR") ?? "/tmp";
  const readyPath = jailedArgv ? undefined : `${tmp}/tf-seal-${Deno.pid}-${seal.host}.ready`;
  // For jailed children the parent observes the namespace via procfs. No
  // readiness file has to cross the sandbox's private mount boundary.
  const jailedSetup = `
set -e
i=0
while ! ip link show "$TF_SEAL_DEV" >/dev/null 2>&1; do
  i=$((i+1))
  [ "$i" -lt 100 ] || exit 1
  sleep 0.1
done
ip link set lo up
ip link set "$TF_SEAL_DEV" up
ip addr add "$TF_SEAL_CHILD_IP/30" dev "$TF_SEAL_DEV"
echo 1 > "/proc/sys/net/ipv4/conf/$TF_SEAL_DEV/route_localnet"
ip route add 127.0.0.2/32 via "$TF_SEAL_HOST_IP"
exec "$@"
`;
  const command = new Deno.Command("unshare", {
    args: [
      "-U",
      "-n",
      "-m",
      "--map-root-user",
      "/bin/sh",
      "-c",
      ...(jailedArgv ? [jailedSetup, "tf-jail", ...jailedArgv] : [SEAL_WRAPPER]),
    ],
    ...spawn,
    env: {
      ...spawn.env,
      ...(!jailedArgv && { TF_TOOL_COMMAND: shellCommand }),
      TF_SEAL_DEV: seal.child,
      TF_SEAL_HOST_IP: seal.hostIp,
      TF_SEAL_CHILD_IP: seal.childIp,
      ...(readyPath && { TF_SEAL_READY: readyPath }),
    },
  });
  return { command, seal, readyPath };
}

/**
 * After spawning a sealed command, wait for its ready sentinel and move
 * the veth into the child's network namespace. On failure the host end is
 * dropped and the child stays route-less, which fails closed.
 */
export async function attachNetnsSeal(
  child: Deno.ChildProcess,
  sealed: SealedSpawn | null,
  operation: string,
): Promise<void> {
  if (!sealed) return;
  const ready = await waitForSealReady(sealed.readyPath, child.pid, 3_000).catch(() => false);
  if (sealed.readyPath) {
    try {
      await Deno.remove(sealed.readyPath);
    } catch {
      // Sentinel may already be gone.
    }
  }
  const moved = ready &&
    await moveNetnsSealIntoNamespace(sealed.seal, child.pid);
  if (!moved) {
    log.warn("Tool seal not attached; process runs route-less (fail-closed)", {
      operation,
      seal: sealed.seal.child,
    });
    // The namespace never got the device; drop the host end. The child
    // stays sealed (no routes) either way.
    await deleteNetnsSeal(sealed.seal.host);
  }
}

/** Resolve the effective cwd from options, supporting both static and dynamic overrides. */
function resolveCwd(workspace: Workspace, options?: ExecToolsOptions): string {
  const override = options?.cwdOverride;
  if (typeof override === "function") return override();
  return override ?? workspace.path;
}

/** Check if a directory exists on disk. */
async function verifyDirectoryExists(path: string): Promise<boolean> {
  try {
    const stat = await Deno.stat(path);
    return stat.isDirectory;
  } catch (err) {
    log.debug("Working directory stat check failed", { path, err });
    return false;
  }
}

/** Resolve a per-call cwd relative to a base directory, returning null if it escapes the jail. */
function resolvePerCallCwd(
  basePath: string,
  jailPath: string,
  cwd: string,
): string | null {
  const resolved = cwd.startsWith("/")
    ? resolve(cwd)
    : resolve(join(basePath, cwd));
  if (!isRealPathWithinJail(resolved, jailPath)) return null;
  return resolved;
}

/** Resolve and validate the effective cwd, returning an error Result if invalid. */
function resolveEffectiveCwd(
  workspace: Workspace,
  options: ExecToolsOptions | undefined,
  perCallCwd: string | undefined,
): Result<string, string> {
  // The cwdOverride base is the taint-appropriate directory (e.g., public/).
  // Per-call cwd must resolve relative to that base, not the workspace root.
  const basePath = resolveCwd(workspace, options);
  if (perCallCwd !== undefined) {
    const jail = options?.restrictCommandPaths ? basePath : workspace.path;
    const resolved = resolvePerCallCwd(basePath, jail, perCallCwd);
    if (resolved === null) {
      log.warn("Working directory path escapes workspace jail", {
        operation: "invokeShellCommand",
        cwd: perCallCwd,
        workspace: workspace.path,
      });
      return {
        ok: false,
        error:
          `Working directory "${perCallCwd}" escapes the workspace. ${cwdHint}`,
      };
    }
    return { ok: true, value: resolved };
  }
  return { ok: true, value: basePath };
}

/**
 * Run a shell command in the workspace with optional per-call cwd.
 *
 * The cwd is validated against the workspace path jail and checked
 * for existence before spawning the shell.
 */
export async function invokeShellCommand(
  workspace: Workspace,
  command: string,
  options?: ExecToolsOptions,
  perCallCwd?: string,
  signal?: AbortSignal,
): Promise<Result<RunResult, string>> {
  const cancelled = { ok: false, error: "Command cancelled." } as const;
  if (signal?.aborted) return cancelled;
  const cwdResult = resolveEffectiveCwd(workspace, options, perCallCwd);
  if (!cwdResult.ok) return cwdResult;
  const effectiveCwd = cwdResult.value;
  const workspaceHome = options?.restrictCommandPaths
    ? resolveCwd(workspace, options)
    : workspace.path;
  if (
    options?.restrictCommandPaths && extractCommandPaths(command, true).some(
      (path) => {
        const absolute = path === "~" || path.startsWith("~/")
          ? resolve(workspaceHome, path.slice(2))
          : resolve(effectiveCwd, path);
        return !isRealPathWithinJail(absolute, workspaceHome);
      },
    )
  ) {
    return {
      ok: false,
      error: `Command path escapes the active workspace. ${cwdHint}`,
    };
  }

  const jail = typeof options?.jail === "function" ? options.jail() : options?.jail;
  if (options?.jailed && !jail) {
    return { ok: false, error: "Jailed command workspace unavailable." };
  }
  const jailRoot = resolveCwd(workspace, options);
  const cwdExists = jail
    ? effectiveCwd === jailRoot || jail.directories().includes(relative(jailRoot, effectiveCwd))
    : await verifyDirectoryExists(effectiveCwd);
  if (!cwdExists) {
    log.warn("Working directory does not exist", {
      operation: "invokeShellCommand",
      cwd: effectiveCwd,
    });
    return {
      ok: false,
      error: effectiveCwd === jailRoot
        ? `The active workspace directory is missing: ${jailRoot}. Restore this directory before retrying.`
        : `Working directory does not exist: ${effectiveCwd}. ${cwdHint}`,
    };
  }

  try {
    if (signal?.aborted) return cancelled;
    const start = performance.now();
    const egressUrl = getToolEgressProxyUrl();
    const env = buildSafeEnv({
      workspaceHome,
      extraVars: egressUrl ? toolProxyEnv(egressUrl) : undefined,
    });
    const spawn = {
      cwd: effectiveCwd,
      stdout: "piped" as const,
      stderr: "piped" as const,
      env,
      clearEnv: true as const,
      detached: signal !== undefined,
    };
    const snapshot = jail?.snapshot();
    const jailArgv = jail ? jailCommandArgs(jailRoot, jail.maxBytes) : undefined;
    const processOptions = jail ? { ...spawn, cwd: "/", stdin: "piped" as const } : spawn;
    const sealed = await buildSealedCommand(command, processOptions, jailArgv);
    const commandProcess = sealed?.command ?? (jailArgv
      ? new Deno.Command(jailArgv[0], { ...processOptions, args: jailArgv.slice(1) })
      : new Deno.Command("/bin/sh", { ...spawn, args: ["-c", command] }));
    let child: Deno.ChildProcess;
    try {
      child = commandProcess.spawn();
    } catch (error) {
      if (sealed) await deleteNetnsSeal(sealed.seal.host);
      throw error;
    }
    const [output, input] = await Promise.all([
      commandOutputWithAbort(child, signal),
      (jail && snapshot
        ? writeJailInput(child, command, jailRoot, effectiveCwd, snapshot, jail.maxBytes)
        : Promise.resolve()).then(() => null, error => error),
      attachNetnsSeal(child, sealed, "invokeShellCommand"),
    ]);
    if (signal?.aborted) return cancelled;
    const duration = performance.now() - start;
    if (jail && snapshot) {
      if (output.success && input) throw input;
      return { ok: true, value: collectJailOutput(output, snapshot.revision, jail, duration) };
    }

    const decoder = new TextDecoder();
    return {
      ok: true,
      value: {
        stdout: decoder.decode(output.stdout),
        stderr: decoder.decode(output.stderr),
        exitCode: output.code,
        duration,
      },
    };
  } catch (err) {
    if (signal?.aborted) return cancelled;
    return {
      ok: false,
      error: `Failed to run ${jail ? "jailed command" : "command"}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

/** Stop the shell and its subprocesses as a group. */
async function commandOutputWithAbort(
  child: Deno.ChildProcess,
  signal: AbortSignal | undefined,
): Promise<Deno.CommandOutput> {
  if (!signal) return await child.output();
  function stop() {
    try {
      Deno.kill(
        Deno.build.os === "windows" ? child.pid : -child.pid,
        "SIGKILL",
      );
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        log.warn("Could not stop the command process", { error });
      }
    }
  }
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await child.output();
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
