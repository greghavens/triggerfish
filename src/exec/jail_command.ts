/**
 * Exchange a RAM workspace with a short-lived, unprivileged Linux sandbox.
 * @module
 */

import { join, relative } from "@std/path";
import type { JailSnapshot, MemoryJail } from "./memory_jail.ts";
import type { RunResult } from "./tools.ts";
import type { ProjectToolchains } from "./project_toolchains.ts";

/**
 * The only variables a project command may receive beyond the sandbox's own
 * fixed environment. None of them selects a path, loader, proxy, credential,
 * interpreter, toolchain flag, or mount; PATH, HOME, TMPDIR and the toolchain
 * variables set by `jailCommandArgs` can never be replaced.
 */
export const JAIL_COMMAND_ENVIRONMENT_KEYS: readonly string[] = Object.freeze([
  "LANG",
  "LANGUAGE",
  "LC_ALL",
  "LC_COLLATE",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_MONETARY",
  "LC_NUMERIC",
  "LC_TIME",
  "TZ",
  "SOURCE_DATE_EPOCH",
  "NO_COLOR",
  "CI",
]);

// The helper runs inside the empty mount namespace. Its only connection to the
// gateway is stdio. The workspace and scratch files disappear with the sandbox.
const WORKSPACE_RUNNER =
  `import base64, ctypes, json, os, stat, subprocess, sys, threading
ALLOWED_ENVIRONMENT = frozenset(${JSON.stringify(JAIL_COMMAND_ENVIRONMENT_KEYS)})
request = json.load(sys.stdin)
root = os.environ["HOME"]
os.chdir(root)
for directory in request["directories"]:
    os.makedirs(directory, exist_ok=True)
for item in request["files"]:
    parent = os.path.dirname(item["path"])
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(item["path"], "xb") as target:
        target.write(base64.b64decode(item["data"], validate=True))
    os.chmod(item["path"], item["mode"])
if len(sys.argv) > 1 and sys.argv[1] == "project":
    # Keep the command from addressing the wrapper's stdio through procfs.
    if ctypes.CDLL(None).prctl(4, 0, 0, 0, 0):
        sys.exit(1)
    # Vetted session variables are added to the sandbox's fixed environment as
    # process data, never as shell text. Anything else stops the command.
    extra = request.get("environment", {})
    if not isinstance(extra, dict) or len(extra) > len(ALLOWED_ENVIRONMENT) or any(
            not isinstance(key, str) or key not in ALLOWED_ENVIRONMENT or
            not isinstance(value, str) or not value or len(value) > 128 or
            any(ord(ch) < 32 or ord(ch) == 127 for ch in value)
            for key, value in extra.items()):
        sys.exit(1)
    environment = dict(os.environ)
    environment.update(extra)
    if os.path.isfile("/etc/ssl/certs/ca-certificates.crt"):
        environment.setdefault("SSL_CERT_FILE", "/etc/ssl/certs/ca-certificates.crt")
    def bounded_read(pipe, output):
        while chunk := pipe.read(32768):
            remaining = 262144 - len(output)
            output.extend(chunk[:remaining])
    process = subprocess.Popen(["/bin/sh", "-c", request["command"]], env=environment,
        cwd=request["cwd"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    stdout, stderr = bytearray(), bytearray()
    readers = [threading.Thread(target=bounded_read, args=(pipe, output))
        for pipe, output in [(process.stdout, stdout), (process.stderr, stderr)]]
    for reader in readers:
        reader.start()
    for reader in readers:
        reader.join()
    code = process.wait()
    exports = []
    export_error = False
    if code == 0:
        remaining = 8 * 1024 * 1024
        for path in request["outputs"]:
            target = os.path.join(root, path)
            try:
                if os.path.realpath(target) != target:
                    raise ValueError("Output path crossed a symbolic link.")
                try:
                    source = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                except FileNotFoundError:
                    exports.append([path, None])
                    continue
                with os.fdopen(source, "rb") as file:
                    info = os.fstat(file.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > remaining:
                        raise ValueError("Invalid or oversized command output.")
                    data = file.read(info.st_size + 1)
                    if len(data) != info.st_size:
                        raise ValueError("Command output changed before collection.")
                    remaining -= len(data)
                    mode = stat.S_IMODE(info.st_mode) & 0o777
                    exports.append([path, {"content": base64.b64encode(data).decode("ascii"),
                        "mode": mode, "executable": bool(mode & 0o100)}])
            except (ValueError, OSError):
                export_error = True
                exports = []
                break
    json.dump({"stdout": base64.b64encode(stdout).decode("ascii"),
        "stderr": base64.b64encode(stderr).decode("ascii"), "code": code,
        "exports": exports, "export_error": export_error}, sys.stdout)
    sys.exit(0)
process = subprocess.run(["/bin/sh", "-c", request["command"]],
    cwd=request["cwd"], stdin=subprocess.DEVNULL, capture_output=True)
files, directories = [], []
total = 0
def raise_error(error):
    raise error
workspace_error = None
try:
    for directory, children, names in os.walk(".", onerror=raise_error):
        for name in children + names:
            path = os.path.relpath(os.path.join(directory, name))
            info = os.lstat(path)
            if stat.S_ISDIR(info.st_mode):
                directories.append(path)
            elif stat.S_ISREG(info.st_mode):
                total += info.st_size
                if total > request["maxBytes"]:
                    raise ValueError("Command output exceeds the jail workspace quota.")
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                with os.fdopen(fd, "rb") as source:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise ValueError("Jail workspace entry changed type.")
                    data = source.read(info.st_size + 1)
                    if len(data) != info.st_size:
                        raise ValueError("Jail workspace changed during collection.")
                files.append({"path": path, "mode": stat.S_IMODE(info.st_mode) & 0o777,
                    "data": base64.b64encode(data).decode("ascii")})
            else:
                raise ValueError("Only ordinary files and directories can be retained in a jailed workspace.")
except (ValueError, OSError) as error:
    workspace_error = str(error)
    files, directories = [], []
json.dump({"stdout": base64.b64encode(process.stdout).decode("ascii"),
    "stderr": base64.b64encode(process.stderr).decode("ascii"),
    "code": process.returncode, "workspaceError": workspace_error, "files": files, "directories": directories}, sys.stdout)
`;

/** Shared namespaces and lifetime controls for confined command processes. */
export function jailProcessIsolationArgs(offline: boolean): string[] {
  return [
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    ...(offline ? ["--unshare-net"] : []),
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
  ];
}

export interface CommandCheckout {
  readonly repository: string;
  readonly commonGitDirectory?: string;
  readonly isolated?: boolean;
  readonly scope?: string;
  readonly metadataOnly?: boolean;
}

/** Expose a read-only system runtime and the authorized working directory. */
export function jailCommandArgs(
  home: string,
  maxBytes: number,
  project?: {
    readonly toolchains?: ProjectToolchains;
    readonly checkout?: CommandCheckout;
  },
): string[] {
  if (Deno.build.os !== "linux" || !home.startsWith("/") || home === "/") {
    throw new Error(
      "Jailed shell commands require Linux workspace containment.",
    );
  }
  const { deno, go, esbuild, rust } = project?.toolchains ?? {};
  return [
    "/usr/bin/bwrap",
    ...jailProcessIsolationArgs(false),
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind",
    "/bin",
    "/bin",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/sbin",
    "/sbin",
    "--ro-bind-try",
    "/etc/resolv.conf",
    "/etc/resolv.conf",
    "--ro-bind-try",
    "/etc/hosts",
    "/etc/hosts",
    "--ro-bind-try",
    "/etc/ssl/certs",
    "/etc/ssl/certs",
    ...(project
      ? [
        // Fedora's linker and TLS certificate paths resolve through these mounts.
        "--ro-bind-try", "/etc/alternatives/ld", "/etc/alternatives/ld",
        "--ro-bind-try", "/etc/pki", "/etc/pki",
        "--ro-bind-try", "/etc/ca-certificates", "/etc/ca-certificates",
      ]
      : []),
    "--dev",
    "/dev",
    ...(project ? ["--proc", "/proc"] : []),
    "--size",
    String(64 * 1024 * 1024),
    "--tmpfs",
    "/tmp",
    ...(project?.checkout
      ? [
        ...(project.checkout.metadataOnly
          ? [
            "--size", String(Math.max(maxBytes, 4096)), "--tmpfs", home,
            "--ro-bind", join(project.checkout.repository, ".git"), join(home, ".git"),
          ]
          : project.checkout.isolated
          ? [
            "--overlay-src", join(project.checkout.repository, project.checkout.scope ?? ""),
            "--tmp-overlay", join(home, project.checkout.scope ?? ""),
            ...(project.checkout.scope
              ? [
                "--ro-bind", join(project.checkout.repository, ".git"), join(home, ".git"),
                "--setenv", "GIT_DISCOVERY_ACROSS_FILESYSTEM", "1",
              ]
              : []),
          ]
          : ["--bind", project.checkout.repository, home]),
        ...(project.checkout.commonGitDirectory
          ? [
            project.checkout.isolated ? "--ro-bind" : "--bind",
            project.checkout.commonGitDirectory,
            project.checkout.commonGitDirectory,
          ]
          : []),
      ]
      : ["--size", String(Math.max(maxBytes, 4096)), "--tmpfs", home]),
    ...(esbuild ? ["--ro-bind", esbuild, "/tools/esbuild"] : []),
    ...(deno
      ? [
        "--ro-bind",
        deno.executable,
        "/tools/deno",
        ...deno.brewFiles?.flatMap((
          { host, jail },
        ) => ["--ro-bind", host, jail]) ?? [],
        "--setenv",
        "DENO_DIR",
        "/tmp/deno",
        "--setenv",
        "DENO_NO_UPDATE_CHECK",
        "1",
      ]
      : []),
    ...(go
      ? [
        "--ro-bind",
        go.executable,
        "/tools/goroot/bin/go",
        "--ro-bind",
        go.source,
        "/tools/goroot/src",
        "--ro-bind",
        go.compiler,
        "/tools/goroot/pkg/tool/linux_" + go.architecture,
        "--ro-bind",
        go.include,
        "/tools/goroot/pkg/include",
        ...(go.goEnv ? ["--ro-bind", go.goEnv, "/tools/goroot/go.env"] : []),
        ...go.runtime.flatMap((
          { name, path },
        ) => ["--ro-bind", path, "/tools/goroot/lib/" + name]),
        "--setenv",
        "GOROOT",
        "/tools/goroot",
        "--setenv",
        "GOTOOLCHAIN",
        "local",
        "--setenv",
        "GOENV",
        "off",
        "--setenv",
        "GOPATH",
        "/tmp/go",
        "--setenv",
        "GOCACHE",
        "/tmp/go-build",
      ]
      : []),
    ...(rust
      ? [
        ...rust.mounts.flatMap(({ host, jail }) => ["--ro-bind", host, jail]),
        "--symlink",
        "/tools/rust/bin/cargo",
        "/tools/cargo",
        "--symlink",
        "/tools/rust/bin/rustc",
        "/tools/rustc",
        "--setenv",
        "RUSTC",
        "/tools/rust/bin/rustc",
        "--setenv",
        "CARGO_HOME",
        "/tmp/cargo",
      ]
      : []),
    "--remount-ro",
    "/",
    "--chdir",
    home,
    "--setenv",
    "HOME",
    home,
    "--setenv",
    "TMPDIR",
    "/tmp",
    "--",
    "/usr/bin/python3",
    "-I",
    "-B",
    "-c",
    WORKSPACE_RUNNER,
    ...(project ? ["project"] : []),
  ];
}

export async function writeJailInput(
  child: Deno.ChildProcess,
  command: string,
  home: string,
  cwd: string,
  snapshot: JailSnapshot,
  maxBytes: number,
  outputs?: readonly string[],
  environment?: Readonly<Record<string, string>>,
): Promise<void> {
  // Only project commands (`outputs` present) apply session variables.
  if (
    environment && Object.keys(environment).length &&
    (!outputs || Object.keys(environment).some((key) =>
      !JAIL_COMMAND_ENVIRONMENT_KEYS.includes(key)
    ))
  ) throw new Error("Unsupported sandbox environment.");
  const input = new TextEncoder().encode(JSON.stringify({
    command,
    cwd: relative(home, cwd) || ".",
    maxBytes,
    ...(outputs && { outputs }),
    ...(environment && Object.keys(environment).length && {
      environment: { ...environment },
    }),
    directories: snapshot.directories,
    files: snapshot.files.map(({ path, data, mode }) => ({
      path,
      data: data.toBase64(),
      mode,
    })),
  }));
  const writer = child.stdin.getWriter();
  try {
    await writer.write(input);
  } finally {
    await writer.close();
  }
}

export function collectJailOutput(
  output: Deno.CommandOutput,
  revision: number,
  jail: MemoryJail,
  duration: number,
): RunResult {
  const decoder = new TextDecoder();
  if (!output.success) {
    throw new Error(
      `Jail containment or workspace collection failed: ${
        decoder.decode(output.stderr).trim()
      }`,
    );
  }
  const result = JSON.parse(decoder.decode(output.stdout));
  const committed = typeof result.workspaceError === "string"
    ? { ok: false as const, error: result.workspaceError }
    : jail.commit({
      revision,
      directories: result.directories,
      files: result.files.map((
        file: { path: string; data: string; mode: number },
      ) => ({
        path: file.path,
        data: Uint8Array.fromBase64(file.data),
        mode: file.mode,
      })),
    });
  return {
    ...(!committed.ok && { workspaceError: committed.error }),
    stdout: decoder.decode(Uint8Array.fromBase64(result.stdout)),
    stderr: decoder.decode(Uint8Array.fromBase64(result.stderr)),
    exitCode: result.code < 0 ? 128 - result.code : result.code,
    duration,
  };
}
