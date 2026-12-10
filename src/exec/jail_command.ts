/**
 * Exchange a RAM workspace with a short-lived, unprivileged Linux sandbox.
 * @module
 */

import { relative } from "@std/path";
import type { JailSnapshot, MemoryJail } from "./memory_jail.ts";
import type { RunResult } from "./tools.ts";

// The helper runs inside the empty mount namespace. Its only connection to the
// gateway is stdio. The workspace and scratch files disappear with the sandbox.
const WORKSPACE_RUNNER = `import base64, json, os, stat, subprocess, sys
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

/** Expose a read-only system runtime and private, volatile writable mounts. */
export function jailCommandArgs(home: string, maxBytes: number): string[] {
  if (Deno.build.os !== "linux" || !home.startsWith("/") || home === "/") {
    throw new Error(
      "Jailed shell commands require Linux workspace containment.",
    );
  }
  return [
    "/usr/bin/bwrap",
    "--unshare-user",
    "--disable-userns",
    "--unshare-pid",
    "--unshare-ipc",
    "--unshare-uts",
    "--die-with-parent",
    "--new-session",
    "--cap-drop",
    "ALL",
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
    "--dev",
    "/dev",
    "--size",
    String(64 * 1024 * 1024),
    "--tmpfs",
    "/tmp",
    "--size",
    String(Math.max(maxBytes, 4096)),
    "--tmpfs",
    home,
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
  ];
}

export async function writeJailInput(
  child: Deno.ChildProcess,
  command: string,
  home: string,
  cwd: string,
  snapshot: JailSnapshot,
  maxBytes: number,
): Promise<void> {
  const input = new TextEncoder().encode(JSON.stringify({
    command,
    cwd: relative(home, cwd) || ".",
    maxBytes,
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
