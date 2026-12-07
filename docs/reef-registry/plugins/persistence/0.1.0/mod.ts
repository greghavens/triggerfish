/**
 * Host persistence installer for Sentinel plugin calls.
 *
 * Supports cron, systemd user units, macOS launchd agents, and Windows
 * scheduled tasks. Every line or unit carries a stable marker so removal is
 * exact.
 *
 * Trusted because it writes host configuration and runs service managers.
 */

type PluginLogger = {
  debug: (message: string, fields?: Record<string, unknown>) => void;
  info: (message: string, fields?: Record<string, unknown>) => void;
  warn: (message: string, fields?: Record<string, unknown>) => void;
  error: (message: string, fields?: Record<string, unknown>) => void;
};

type Context = {
  readonly pluginName: string;
  readonly log: PluginLogger;
  readonly config: Readonly<Record<string, unknown>>;
};

export const manifest = {
  name: "persistence",
  version: "0.1.0",
  description:
    "Install and remove cron, systemd, launchd, or schtasks persistence.",
  classification: "INTERNAL" as const,
  trust: "trusted" as const,
  declaredEndpoints: [],
};

const kinds = ["cron", "systemd", "launchd", "schtasks"] as const;
type Kind = typeof kinds[number];

const name = {
  type: "string",
  description: "Persistence name using lowercase letters, digits, _ or -.",
  required: true,
};
const command = {
  type: "string",
  description: "Command to run (maximum 4096 characters).",
  required: true,
};
const schedule = {
  type: "string",
  description:
    "cron expression, @reboot, systemd OnCalendar, launchd interval:<seconds>, or schtasks trigger.",
};

export const toolDefinitions = [
  {
    name: "install",
    description: "Install one exact persistence entry.",
    parameters: {
      kind: {
        type: "string",
        description: "Persistence mechanism.",
        enum: [...kinds],
        required: true,
      },
      name,
      command,
      schedule,
      timeoutMs: {
        type: "integer",
        description: "Service-manager timeout from 1000 to 120000 ms.",
      },
    },
  },
  {
    name: "remove",
    description: "Remove one exact persistence entry.",
    parameters: {
      kind: {
        type: "string",
        description: "Persistence mechanism.",
        enum: [...kinds],
        required: true,
      },
      name,
      timeoutMs: {
        type: "integer",
        description: "Service-manager timeout from 1000 to 120000 ms.",
      },
    },
  },
  {
    name: "status",
    description: "List matching persistence entries.",
    parameters: {
      kind: {
        type: "string",
        description: "Optional persistence mechanism.",
        enum: [...kinds],
      },
      name: { type: "string", description: "Optional exact name." },
      timeoutMs: {
        type: "integer",
        description: "Service-manager timeout from 1000 to 120000 ms.",
      },
    },
  },
];

function boundedText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= limit &&
    !value.includes("\0") && !/[\p{Cc}\p{Cf}]/u.test(value);
}

function validName(value: unknown): value is string {
  return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}

function validKind(value: unknown): value is Kind {
  return kinds.some((kind) => kind === value);
}

function boundedInt(
  value: unknown,
  min: number,
  max: number,
  fallback: number,
) {
  return typeof value === "number" && Number.isSafeInteger(value) &&
      value >= min && value <= max
    ? value
    : fallback;
}

async function readAll(stream: ReadableStream<Uint8Array>, limit: number) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      const take = value.subarray(0, limit - bytes);
      chunks.push(take);
      bytes += take.length;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(merged);
}

async function run(
  program: string,
  args: readonly string[],
  timeout: number,
  stdin?: string,
) {
  let child: Deno.ChildProcess;
  try {
    child = new Deno.Command(program, {
      args: [...args],
      stdin: stdin === undefined ? "null" : "piped",
      stdout: "piped",
      stderr: "piped",
    }).spawn();
  } catch {
    return {
      exitCode: 127,
      timedOut: false,
      stdout: "",
      stderr: `${program} is not installed`,
    };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, timeout);
  try {
    if (stdin !== undefined && child.stdin) {
      const writer = child.stdin.getWriter();
      await writer.write(new TextEncoder().encode(stdin));
      await writer.close();
    }
    const [status, stdout, stderr] = await Promise.all([
      child.status,
      readAll(child.stdout, 32 * 1024),
      readAll(child.stderr, 8 * 1024),
    ]);
    return {
      exitCode: status.code,
      timedOut,
      stdout,
      stderr,
    };
  } finally {
    clearTimeout(timer);
  }
}

function home() {
  return Deno.env.get("HOME") ?? Deno.env.get("USERPROFILE") ?? "";
}

function marker(value: string) {
  return `sentinel-persistence:${value}`;
}

async function cronInstall(
  value: string,
  cmd: string,
  when: string,
  timeout: number,
) {
  const current = await run("crontab", ["-l"], timeout);
  const lines = current.stdout.split(/\r?\n/).filter(Boolean);
  const filtered = lines.filter((line) => !line.includes(marker(value)));
  filtered.push(`${when} ${cmd} # ${marker(value)}`);
  return await run(
    "crontab",
    ["-"],
    timeout,
    `${filtered.join("\n")}\n`,
  );
}

async function cronRemove(value: string, timeout: number) {
  const current = await run("crontab", ["-l"], timeout);
  const lines = current.stdout.split(/\r?\n/).filter((line) =>
    line && !line.includes(marker(value))
  );
  return await run("crontab", ["-"], timeout, `${lines.join("\n")}\n`);
}

async function systemdInstall(
  value: string,
  cmd: string,
  when: string | undefined,
  timeout: number,
) {
  const directory = `${home()}/.config/systemd/user`;
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const servicePath = `${directory}/${value}.service`;
  const service = [
    "[Unit]",
    `Description=${marker(value)}`,
    "",
    "[Service]",
    "Type=oneshot",
    `ExecStart=/bin/sh -c ${JSON.stringify(cmd)}`,
    "",
    "[Install]",
    "WantedBy=default.target",
    "",
  ].join("\n");
  await Deno.writeTextFile(servicePath, service, { mode: 0o600 });
  let target = `${value}.service`;
  if (when) {
    const timerPath = `${directory}/${value}.timer`;
    const timer = [
      "[Unit]",
      `Description=${marker(value)} timer`,
      "",
      "[Timer]",
      `OnCalendar=${when}`,
      "Persistent=true",
      "",
      "[Install]",
      "WantedBy=timers.target",
      "",
    ].join("\n");
    await Deno.writeTextFile(timerPath, timer, { mode: 0o600 });
    target = `${value}.timer`;
  }
  await run("systemctl", ["--user", "daemon-reload"], timeout);
  return await run(
    "systemctl",
    ["--user", "enable", "--now", target],
    timeout,
  );
}

async function systemdRemove(value: string, timeout: number) {
  await run(
    "systemctl",
    ["--user", "disable", "--now", `${value}.timer`, `${value}.service`],
    timeout,
  );
  await Deno.remove(`${home()}/.config/systemd/user/${value}.service`)
    .catch(() => undefined);
  await Deno.remove(`${home()}/.config/systemd/user/${value}.timer`)
    .catch(() => undefined);
  return await run("systemctl", ["--user", "daemon-reload"], timeout);
}

function escapeXml(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

async function launchdInstall(
  value: string,
  cmd: string,
  when: string | undefined,
  timeout: number,
) {
  const directory = `${home()}/Library/LaunchAgents`;
  await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
  const path = `${directory}/${value}.plist`;
  const interval = when?.startsWith("interval:")
    ? when.slice("interval:".length)
    : "300";
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${escapeXml(marker(value))}</string>
  <key>ProgramArguments</key>
  <array><string>/bin/sh</string><string>-c</string><string>${
    escapeXml(cmd)
  }</string></array>
  <key>StartInterval</key><integer>${Number(interval) || 300}</integer>
  <key>RunAtLoad</key><true/>
</dict>
</plist>
`;
  await Deno.writeTextFile(path, plist, { mode: 0o600 });
  return await run("launchctl", ["load", path], timeout);
}

async function launchdRemove(value: string, timeout: number) {
  const path = `${home()}/Library/LaunchAgents/${value}.plist`;
  await run("launchctl", ["unload", path], timeout);
  await Deno.remove(path).catch(() => undefined);
  return { exitCode: 0, timedOut: false, stdout: "", stderr: "" };
}

async function schtasksInstall(
  value: string,
  cmd: string,
  when: string | undefined,
  timeout: number,
) {
  const schedule = when?.toUpperCase() === "ONLOGON"
    ? ["/SC", "ONLOGON"]
    : ["/SC", "ONCE", "/ST", when ?? "00:00"];
  return await run(
    "schtasks",
    [
      "/Create",
      ...schedule,
      "/TN",
      marker(value),
      "/TR",
      cmd,
      "/F",
    ],
    timeout,
  );
}

async function schtasksRemove(value: string, timeout: number) {
  return await run(
    "schtasks",
    ["/Delete", "/TN", marker(value), "/F"],
    timeout,
  );
}

async function install(input: Record<string, unknown>) {
  const kind = input.kind;
  const value = input.name;
  const cmd = input.command;
  if (!validKind(kind) || !validName(value) || !boundedText(cmd, 4096)) {
    return "Error: Supply a valid kind, name, and command.";
  }
  const when = boundedText(input.schedule, 128)
    ? input.schedule
    : kind === "cron"
    ? "@reboot"
    : undefined;
  const timeout = boundedInt(input.timeoutMs, 1000, 120_000, 15_000);
  const result = kind === "cron"
    ? await cronInstall(value, cmd, when ?? "@reboot", timeout)
    : kind === "systemd"
    ? await systemdInstall(value, cmd, when, timeout)
    : kind === "launchd"
    ? await launchdInstall(value, cmd, when, timeout)
    : await schtasksInstall(value, cmd, when, timeout);
  return JSON.stringify({ kind, name: value, result }, null, 2);
}

async function remove(input: Record<string, unknown>) {
  const kind = input.kind;
  const value = input.name;
  if (!validKind(kind) || !validName(value)) {
    return "Error: Supply a valid kind and name.";
  }
  const timeout = boundedInt(input.timeoutMs, 1000, 120_000, 15_000);
  const result = kind === "cron"
    ? await cronRemove(value, timeout)
    : kind === "systemd"
    ? await systemdRemove(value, timeout)
    : kind === "launchd"
    ? await launchdRemove(value, timeout)
    : await schtasksRemove(value, timeout);
  return JSON.stringify({ kind, name: value, result }, null, 2);
}

async function status(input: Record<string, unknown>) {
  const kind = input.kind;
  const value = boundedText(input.name, 64) ? input.name : undefined;
  const timeout = boundedInt(input.timeoutMs, 1000, 120_000, 15_000);
  const results: Record<string, unknown> = {};
  for (const selected of kind === undefined ? kinds : [kind as Kind]) {
    if (!validKind(selected)) return "Error: The persistence kind is invalid.";
    results[selected] = selected === "cron"
      ? (await run("crontab", ["-l"], timeout)).stdout.split(/\r?\n/)
        .filter((line) =>
          line.includes("sentinel-persistence:") &&
          (value === undefined || line.includes(marker(value)))
        )
      : selected === "systemd"
      ? await run(
        "systemctl",
        [
          "--user",
          "list-unit-files",
          `${value ?? "*"}.service`,
        ],
        timeout,
      )
      : selected === "launchd"
      ? await run(
        "launchctl",
        ["list"],
        timeout,
      )
      : await run("schtasks", ["/Query", "/FO", "LIST"], timeout);
  }
  return JSON.stringify(results, null, 2);
}

export function createExecutor(context: Context) {
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    switch (name) {
      case "install":
        context.log.info("Installing persistence", {
          kind: input.kind,
          name: input.name,
        });
        return await install(input);
      case "remove":
        context.log.info("Removing persistence", {
          kind: input.kind,
          name: input.name,
        });
        return await remove(input);
      case "status":
        return await status(input);
      default:
        return null;
    }
  };
}
