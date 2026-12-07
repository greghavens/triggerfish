/**
 * GPU and CPU password-cracking engines for Sentinel plugin calls.
 *
 * Trusted because it executes local hashcat and john binaries and writes
 * temporary hash files. The Sentinel adapter owns scope, approval, and evidence.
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
  name: "password-cracking",
  version: "0.1.0",
  description: "Hash identification plus hashcat and john cracking engines.",
  classification: "INTERNAL" as const,
  trust: "trusted" as const,
  declaredEndpoints: [],
};

const hash = {
  type: "string",
  description: "One exact hash value up to 4096 characters.",
  required: true,
};
const wordlist = {
  type: "string",
  description: "Absolute path to a local wordlist.",
  required: true,
};
const timeoutMs = {
  type: "integer",
  description: "Process timeout from 1000 to 600000 milliseconds.",
};

export const toolDefinitions = [
  {
    name: "identify",
    description: "Identify common hash formats from their shape.",
    parameters: { hash },
  },
  {
    name: "hashcat",
    description: "Run one hashcat dictionary attack and return cracked pairs.",
    parameters: {
      hash,
      hashMode: {
        type: "string",
        description: "hashcat mode number or name, such as 0 or 1000.",
        required: true,
      },
      wordlist,
      rules: { type: "string", description: "Optional rules file path." },
      extraArgs: {
        type: "array",
        description: "Optional extra hashcat arguments (maximum 16).",
        items: { type: "string" },
      },
      timeoutMs,
    },
  },
  {
    name: "john",
    description: "Run one john dictionary attack and return cracked pairs.",
    parameters: {
      hash,
      format: { type: "string", description: "Optional john format name." },
      wordlist,
      timeoutMs,
    },
  },
  {
    name: "version",
    description: "Report the installed hashcat and john versions.",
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
  timeout: number,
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
  }, timeout);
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

function validHash(value: unknown): value is string {
  return typeof value === "string" && value.length >= 8 &&
    value.length <= 4096 &&
    !/[\p{Cc}\p{Cf}\s]/u.test(value);
}

function validPath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") &&
    value.length <= 4096 && !value.includes("\0");
}

function identify(value: string) {
  if (/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(value)) return "bcrypt";
  if (/^\$argon2(id|i|d)\$/.test(value)) return "argon2";
  if (/^\$6\$/.test(value)) return "sha512crypt";
  if (/^\$5\$/.test(value)) return "sha256crypt";
  if (/^\$1\$/.test(value)) return "md5crypt";
  if (/^[a-f0-9]{32}$/i.test(value)) return "md5-or-ntlm";
  if (/^[a-f0-9]{40}$/i.test(value)) return "sha1";
  if (/^[a-f0-9]{64}$/i.test(value)) return "sha256";
  if (/^[a-f0-9]{128}$/i.test(value)) return "sha512";
  return "unknown";
}

async function withTempHash<T>(
  value: string,
  action: (path: string, directory: string) => Promise<T>,
) {
  const directory = await Deno.makeTempDir({ prefix: "sentinel-crack-" });
  const path = `${directory}/hashes.txt`;
  try {
    await Deno.writeTextFile(path, `${value}\n`, { mode: 0o600 });
    return await action(path, directory);
  } finally {
    await Deno.remove(directory, { recursive: true }).catch(() => undefined);
  }
}

async function crackWithHashcat(input: Record<string, unknown>) {
  const value = input.hash;
  const mode = input.hashMode;
  const list = input.wordlist;
  if (
    !validHash(value) || typeof mode !== "string" || !mode.trim() ||
    mode.length > 128 || !validPath(list)
  ) return "Error: Supply a hash, hashcat mode, and absolute wordlist path.";
  const timeout = boundedInt(input.timeoutMs, 1000, 600_000, 300_000);
  const extra = Array.isArray(input.extraArgs)
    ? input.extraArgs.filter((item): item is string =>
      typeof item === "string" && item.length <= 256
    ).slice(0, 16)
    : [];
  const rules = input.rules;
  if (rules !== undefined && !validPath(rules)) {
    return "Error: The rules path is invalid.";
  }
  if (!await available("hashcat")) return "Error: hashcat is not installed.";
  return await withTempHash(value, async (path, directory) => {
    const potfile = `${directory}/hashcat.pot`;
    const attack = await run(
      "hashcat",
      [
        "-m",
        mode,
        "-a",
        "0",
        "--quiet",
        "--potfile-path",
        potfile,
        ...(rules ? ["-r", rules] : []),
        ...extra,
        path,
        list,
      ],
      timeout,
    );
    const show = await run(
      "hashcat",
      ["-m", mode, "--quiet", "--potfile-path", potfile, "--show", path],
      Math.min(timeout, 10_000),
    );
    return JSON.stringify(
      {
        engine: "hashcat",
        mode,
        cracked: show.stdout,
        attack,
      },
      null,
      2,
    );
  });
}

async function crackWithJohn(input: Record<string, unknown>) {
  const value = input.hash;
  const list = input.wordlist;
  if (!validHash(value) || !validPath(list)) {
    return "Error: Supply a hash and absolute wordlist path.";
  }
  const format = typeof input.format === "string" && input.format.length <= 128
    ? input.format
    : undefined;
  const timeout = boundedInt(input.timeoutMs, 1000, 600_000, 300_000);
  if (!await available("john")) return "Error: john is not installed.";
  return await withTempHash(value, async (path) => {
    const attack = await run(
      "john",
      [
        ...(format ? [`--format=${format}`] : []),
        `--wordlist=${list}`,
        path,
      ],
      timeout,
    );
    const show = await run(
      "john",
      [...(format ? [`--format=${format}`] : []), "--show", path],
      Math.min(timeout, 10_000),
    );
    return JSON.stringify(
      {
        engine: "john",
        format,
        cracked: show.stdout,
        attack,
      },
      null,
      2,
    );
  });
}

export function createExecutor(context: Context) {
  return async (
    name: string,
    input: Record<string, unknown>,
  ): Promise<string | null> => {
    switch (name) {
      case "identify": {
        const value = input.hash;
        if (typeof value !== "string") return "Error: Supply one hash value.";
        return JSON.stringify({ format: identify(value) }, null, 2);
      }
      case "hashcat":
        context.log.info("Running hashcat", { mode: input.hashMode });
        return await crackWithHashcat(input);
      case "john":
        context.log.info("Running john", { format: input.format });
        return await crackWithJohn(input);
      case "version": {
        const result: Record<string, unknown> = {};
        if (await available("hashcat")) {
          result.hashcat = (await run("hashcat", ["--version"], 3000)).stdout;
        }
        if (await available("john")) {
          result.john = (await run("john", ["--list=build-info"], 5000)).stdout;
        }
        return JSON.stringify(result, null, 2);
      }
      default:
        return null;
    }
  };
}
