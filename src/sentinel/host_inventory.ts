/**
 * Read local process names and listening TCP ports for defensive indicator matching.
 * @module
 */

import { basename, join } from "@std/path";

async function inventory(command: string, args: string[]) {
  const result = await new Deno.Command(command, {
    args,
    stdin: "null",
    stdout: "piped",
    stderr: "null",
    signal: AbortSignal.timeout(15_000),
  }).output();
  if (!result.success) throw new Error("Operating system inventory failed.");
  return new TextDecoder().decode(result.stdout).split(/\r?\n/);
}

function powershell(script: string) {
  const executable = join(
    Deno.env.get("SystemRoot") ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  return inventory(executable, [
    "-NoProfile",
    "-NonInteractive",
    "-Command",
    "$ErrorActionPreference='Stop';[Console]::OutputEncoding=[Text.Encoding]::UTF8;" +
    script,
  ]);
}

export async function* localProcesses(): AsyncGenerator<
  { pid: string; name?: string }
> {
  if (Deno.build.os === "linux") {
    for await (const entry of Deno.readDir("/proc")) {
      if (!entry.isDirectory || !/^\d+$/.test(entry.name)) continue;
      let name;
      try {
        name = (await Deno.readTextFile(`/proc/${entry.name}/comm`)).trimEnd();
      } catch (error) {
        if (
          !(error instanceof Deno.errors.NotFound ||
            error instanceof Deno.errors.PermissionDenied)
        ) throw error;
      }
      yield { pid: entry.name, name };
    }
    return;
  }
  const rows = Deno.build.os === "windows"
    ? await powershell(
      "[System.Diagnostics.Process]::GetProcesses() | ForEach-Object { '{0} {1}' -f $_.Id, $_.ProcessName }",
    )
    : await inventory("/bin/ps", ["-A", "-o", "pid=,comm="]);
  for (const row of rows) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(row);
    if (match) yield { pid: match[1], name: basename(match[2]) };
  }
}

export async function systemListenerPorts() {
  const windows = Deno.build.os === "windows";
  const rows = windows
    ? await powershell(
      "[System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | ForEach-Object { $_.Port }",
    )
    : await inventory("/usr/sbin/netstat", ["-an", "-p", "tcp"]);
  const ports = new Set<number>();
  for (const row of rows) {
    const value = windows
      ? row.trim()
      : /^tcp\S*\s+\d+\s+\d+\s+\S+\.(\d+)\s+\S+\s+LISTEN\s*$/.exec(row)?.[1];
    if (
      value && /^\d+$/.test(value) && Number(value) > 0 &&
      Number(value) <= 65535
    ) ports.add(Number(value));
  }
  return { ports, unavailable: [], truncated: false };
}
