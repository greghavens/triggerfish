/**
 * Masscan / nmap internet-scale discovery engine for Sentinel plugin calls.
 *
 * The Sentinel adapter enforces the case-run tier, budget, and evidence record.
 * This plugin owns only the scanning mechanics.
 *
 * Trusted because it executes local scanner binaries.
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
  name: "masscan",
  version: "0.1.0",
  description: "Internet-scale TCP discovery through masscan or nmap.",
  classification: "INTERNAL" as const,
  trust: "trusted" as const,
  declaredEndpoints: ["*"],
};

const ports = {
  type: "string",
  description: "Port list such as 22,80,443 or 1-65535.",
  required: true,
};

export const toolDefinitions = [
  {
    name: "scan",
    description:
      "Scan a target range or host with masscan, falling back to nmap when masscan is unavailable.",
    parameters: {
      target: {
        type: "string",
        description: "Host, CIDR range, or address list.",
        required: true,
      },
      ports,
      rate: {
        type: "integer",
        description: "Packets per second from 100 to 1000000 (default 1000).",
      },
      waitSeconds: {
        type: "integer",
        description: "Post-scan wait from 0 to 60 seconds (default 3).",
      },
      timeoutMs: {
        type: "integer",
        description: "Process timeout from 1000 to 600000 milliseconds.",
      },
    },
  },
  {
    name: "version",
    description: "Report the installed masscan or nmap version.",
    parameters: {},
  },
];

function boundedText(value: Uint8Array, limit: number) {
  return new TextDecoder("utf-8", { fatal: false })
    .decode(value.subarray(0, limit))
    .replace(/[\p{Cc}\p{Cf}]/gu, (
      character,
    ) => character === "\n" || character === "\t" ? character : " ");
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
  return merged;
}

async function run(
  program: string,
  args: readonly string[],
  timeoutMs: number,
) {
  const started = Date.now();
  const child = new Deno.Command(program, {
    args: [...args],
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  }, timeoutMs);
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.status,
      readAll(child.stdout, 64 * 1024),
      readAll(child.stderr, 8 * 1024),
    ]);
    return {
      program,
      exitCode: status.code,
      timedOut,
      durationMs: Date.now() - started,
      stdout: boundedText(stdout, 64 * 1024),
      stderr: boundedText(stderr, 8 * 1024),
    };
  } finally {
    clearTimeout(timer);
  }
}

async function available(program: string) {
  try {
    return (await run(program, ["--version"], 3000)).exitCode === 0;
  } catch {
    return false;
  }
}

function validTarget(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 &&
    !/[\p{Cc}\p{Cf}]/u.test(value) && !value.includes("\0");
}

function validPorts(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    value.length <= 4096 &&
    /^[0-9,-]+$/.test(value);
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

async function scan(input: Record<string, unknown>) {
  const target = input.target;
  const portList = input.ports;
  if (!validTarget(target) || !validPorts(portList)) {
    return "Error: Supply a bounded target and port list.";
  }
  const rate = boundedInt(input.rate, 100, 1_000_000, 1000);
  const wait = boundedInt(input.waitSeconds, 0, 60, 3);
  const timeoutMs = boundedInt(input.timeoutMs, 1000, 600_000, 120_000);
  if (await available("masscan")) {
    return JSON.stringify(
      await run(
        "masscan",
        [
          target,
          "-p",
          portList,
          "--rate",
          String(rate),
          "--wait",
          String(wait),
          "-oJ",
          "-",
        ],
        timeoutMs,
      ),
      null,
      2,
    );
  }
  if (await available("nmap")) {
    return JSON.stringify(
      await run(
        "nmap",
        [
          "-Pn",
          "-n",
          "--max-retries",
          "1",
          "--host-timeout",
          `${Math.min(timeoutMs, 300_000)}ms`,
          "-p",
          portList,
          target,
        ],
        timeoutMs,
      ),
      null,
      2,
    );
  }
  return "Error: Neither masscan nor nmap is installed.";
}

export function createExecutor(context: Context) {
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    switch (name) {
      case "scan":
        context.log.info("Running internet-scale scan", {
          target: input.target,
        });
        return await scan(input);
      case "version": {
        if (await available("masscan")) {
          return JSON.stringify(
            await run("masscan", ["--version"], 3000),
            null,
            2,
          );
        }
        if (await available("nmap")) {
          return JSON.stringify(
            await run("nmap", ["--version"], 3000),
            null,
            2,
          );
        }
        return "unavailable";
      }
      default:
        return null;
    }
  };
}
