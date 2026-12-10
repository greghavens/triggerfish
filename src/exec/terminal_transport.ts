/**
 * A disposable Linux PTY with kernel-enforced isolation and bounded I/O.
 * @module
 */

import { createLogger } from "../core/logger/mod.ts";
import { getToolEgressProxyUrl, toolIsolationRequired } from "../core/security/tool_egress_proxy.ts";
import {
  configureNetnsSeal,
  createNetnsSeal,
  deleteNetnsSeal,
  moveNetnsSealIntoNamespace,
  netnsSealAvailable,
  type NetnsSeal,
} from "./netns_seal.ts";
import { prepareTerminal, runTerminal } from "./terminal_linux.ts";

export interface TerminalTransport {
  readonly write: (bytes: Uint8Array) => Promise<void>;
  readonly output: ReadableStream<Uint8Array>;
  readonly status: Promise<number>;
  readonly close: () => Promise<void>;
  readonly stopReason: () => "lifetime" | "output" | undefined;
}

const log = createLogger("isolated-terminal");
const unavailable = () => new Error("Isolated terminal unavailable.");
const maximumWrite = 64 * 1024;
export const terminalLifetime = 2 * 60 * 60_000;
export const terminalOutputLimit = 8 * 1024 * 1024;

/**
 * Find the bwrap sandbox child of the launcher: the one process whose network
 * namespace differs from the gateway's. The launcher pid is stable through
 * the python→bwrap execve; the children file lists the sandbox payload.
 */
async function findSandboxPid(
  launcherPid: number,
): Promise<number | undefined> {
  let gatewayNet: string;
  try {
    gatewayNet = await Deno.readLink(`/proc/${Deno.pid}/ns/net`);
  } catch {
    return undefined;
  }
  const deadline = performance.now() + 2_000;
  while (performance.now() < deadline) {
    try {
      const children = await Deno.readTextFile(
        `/proc/${launcherPid}/task/${launcherPid}/children`,
      );
      for (const token of children.split(/\s+/)) {
        const pid = Number(token);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        try {
          const net = await Deno.readLink(`/proc/${pid}/ns/net`);
          if (net !== gatewayNet) return pid;
        } catch {
          // Child vanished between listing and inspection.
        }
      }
    } catch {
      // The children file is transient while the launcher starts up.
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return undefined;
}

/** Launch an interactive shell, or one exact shell command, inside a fresh private sandbox. */
export async function startTerminal(
  command: string,
  rows: number,
  cols: number,
  current: () => boolean = () => true,
  options: {
    readonly network?: boolean;
    readonly proxy?: string;
  } = {},
): Promise<TerminalTransport> {
  if (
    Deno.build.os !== "linux" || typeof command !== "string" ||
    command.includes("\0") || !command.isWellFormed() ||
    command.length > 8192 ||
    ![rows, cols].every((n) => Number.isInteger(n) && n >= 1 && n <= 512) ||
    (options.network !== undefined && typeof options.network !== "boolean") ||
    (options.proxy !== undefined &&
      (typeof options.proxy !== "string" || options.proxy.length > 2048))
  ) throw unavailable();
  const bytes = new TextEncoder().encode(command);
  if (bytes.length > 8192 || !current()) throw unavailable();
  const network = options.network === true;
  const proxy = network && options.proxy ? options.proxy : "";
  // Seal only when this terminal's proxy is exactly the published Tor egress
  // proxy and the gateway can create veth pairs. Direct mode never seals.
  const sealed = network && proxy !== "" && proxy === getToolEgressProxyUrl() &&
    await netnsSealAvailable();
  if (network && toolIsolationRequired() && !sealed) throw unavailable();

  // Only fixed programs and dimensions are visible to the host bootstrap.
  // User input is released over a pipe after PID 1 proves sandbox startup.
  const launcher = new Deno.Command("/usr/bin/python3", {
    args: [
      "-I",
      "-S",
      "-B",
      "-c",
      prepareTerminal,
      runTerminal,
      String(rows),
      String(cols),
      String(terminalOutputLimit),
      ...(network ? ["network"] : []),
      ...(proxy ? ["proxy", proxy] : []),
      ...(sealed ? ["seal"] : []),
    ],
    clearEnv: true,
    cwd: "/",
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  });
  if (!current()) throw unavailable();
  let proc: Deno.ChildProcess;
  try {
    proc = launcher.spawn();
  } catch {
    log.warn("System terminal launcher unavailable", {
      operation: "startTerminal",
    });
    throw unavailable();
  }
  const input = proc.stdin.getWriter();
  const startup = proc.stderr.getReader();
  let stopped = false;
  const kill = () => {
    if (!stopped) {
      try {
        proc.kill("SIGKILL");
      } catch (error) {
        if (
          !(error instanceof Deno.errors.NotFound) &&
          !(error instanceof Deno.errors.BadResource) &&
          !(error instanceof TypeError)
        ) throw error;
      }
    }
  };
  let reason: "lifetime" | "output" | undefined;
  const lifetime = setTimeout(() => {
    reason = "lifetime";
    kill();
  }, terminalLifetime);
  const status = proc.status.then(({ code }) => code).finally(() => {
    stopped = true;
    clearTimeout(lifetime);
    // Abort pending writes as soon as the reader leaves the namespace.
    void input.abort().catch(() => {});
  });
  const close = async () => {
    kill();
    await status;
    if (!proc.stdout.locked) await proc.stdout.cancel().catch(() => {});
  };
  const timeout = setTimeout(kill, 10_000);
  let stage = "sandbox-startup";
  let revoked = false;
  function startupCurrent() {
    if (!revoked) {
      try {
        revoked = !current();
      } catch {
        revoked = true;
      }
    }
    return !revoked;
  }
  // During initialization the caller can revoke before a PTY exists to close.
  const watchStartup = setInterval(() => {
    if (startupCurrent()) return;
    stage = "authority";
    kill();
  }, 100);
  let seal: NetnsSeal | null = null;
  let sealAttached = false;
  try {
    const marker = async (expected: number) => {
      const { done, value } = await startup.read();
      if (done || value.length !== 1 || value[0] !== expected) {
        throw unavailable();
      }
    };
    await marker(82);
    stage = "authority";
    if (!startupCurrent()) throw unavailable();
    if (sealed) {
      // The payload proved it is inside the fresh netns. Attach the veth:
      // move the child end in, then configure it there (a moved device
      // arrives DOWN with no address and route_localnet reset). Any failure
      // leaves the terminal route-less, which fails closed.
      stage = "seal";
      seal = await createNetnsSeal();
      const sandbox = seal ? await findSandboxPid(proc.pid) : undefined;
      const moved = seal !== null && sandbox !== undefined &&
        await moveNetnsSealIntoNamespace(seal, sandbox);
      const configured = seal !== null && moved && sandbox !== undefined &&
        await configureNetnsSeal(seal, sandbox);
      if (configured) {
        sealAttached = true;
      } else {
        log.warn("Terminal seal not attached; network fails closed", {
          operation: "startTerminal",
          seal: seal?.child,
        });
        if (seal) await deleteNetnsSeal(seal.host);
        seal = null;
        if (toolIsolationRequired()) throw unavailable();
      }
    }
    stage = "shell-startup";
    const launch = new Uint8Array(bytes.length + 4);
    new DataView(launch.buffer).setUint32(0, bytes.length);
    launch.set(bytes, 4);
    await input.write(launch);
    await marker(67);
    stage = "authority";
    if (!startupCurrent()) throw unavailable();
  } catch {
    if (seal && !sealAttached) await deleteNetnsSeal(seal.host);
    log.warn("Isolated terminal startup refused", {
      operation: "startTerminal",
      stage,
    });
    await close().catch(() => {});
    await startup.cancel().catch(() => {});
    throw unavailable();
  } finally {
    clearTimeout(timeout);
    clearInterval(watchStartup);
  }
  // Only PID 1 owns this pipe. A command's stderr goes to the PTY slave.
  const endMarker = startup.read().then(({ done, value }) => {
    if (!done && value.length === 1 && value[0] === 79) reason = "output";
  }).catch(() => {}).finally(() => startup.cancel().catch(() => {}));
  let pendingBytes = 0;
  let pendingWrites = 0;
  return {
    output: proc.stdout,
    status: Promise.all([status, endMarker]).then(([code]) => code),
    stopReason: () => reason,
    close,
    async write(bytes) {
      if (
        stopped || !(bytes instanceof Uint8Array) || pendingWrites >= 8 ||
        bytes.length > maximumWrite - pendingBytes
      ) {
        throw unavailable();
      }
      const size = bytes.length;
      pendingBytes += size;
      pendingWrites++;
      try {
        await input.write(bytes.slice());
      } finally {
        pendingBytes -= size;
        pendingWrites--;
      }
    },
  };
}
