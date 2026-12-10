/**
 * Bounded network primitives shared by Sentinel's active tools.
 * @module
 */

import { createHash } from "node:crypto";

export interface BoundedProgramResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

const MAX_PROGRAM_OUTPUT = 64 * 1024;
const MAX_PROGRAM_STDERR = 8 * 1024;

async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  limit: number,
) {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (bytes < limit) {
        const remaining = limit - bytes;
        text += decoder.decode(value.subarray(0, remaining), {
          stream: true,
        });
      }
      bytes += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  return text + decoder.decode();
}

/** Run one program without a shell, bounded by time, signal, and output size. */
export async function runBoundedProgram(
  program: string,
  args: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly env?: Readonly<Record<string, string>>;
    readonly cwd?: string;
    readonly stdin?: string;
  } = {},
): Promise<BoundedProgramResult> {
  const timeoutMs = Math.min(
    120_000,
    Math.max(100, options.timeoutMs ?? 10_000),
  );
  const started = Date.now();
  const command = new Deno.Command(program, {
    args: [...args],
    cwd: options.cwd,
    env: { ...Deno.env.toObject(), ...(options.env ?? {}) },
    stdin: options.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  });
  const child = command.spawn();
  let timedOut = false;
  const kill = () => {
    try {
      child.kill("SIGKILL");
    } catch { /* already exited */ }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  const onAbort = () => kill();
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.stdin !== undefined && child.stdin) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(options.stdin)).catch(
      () => undefined,
    );
    await writer.close().catch(() => undefined);
  }
  try {
    const [status, stdout, stderr] = await Promise.all([
      child.status,
      readLimited(child.stdout, MAX_PROGRAM_OUTPUT),
      readLimited(child.stderr, MAX_PROGRAM_STDERR),
    ]);
    return {
      exitCode: status.code,
      stdout,
      stderr,
      durationMs: Date.now() - started,
      timedOut,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  }
}

export async function programAvailable(program: string) {
  try {
    const result = await runBoundedProgram(program, ["--version"], {
      timeoutMs: 2_000,
    });
    return result.exitCode === 0;
  } catch {
    return false;
  }
}

function printable(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, (
    character,
  ) => character === "\n" || character === "\t" ? character : " ");
}

export interface TlsInspection {
  readonly host: string;
  readonly port: number;
  readonly method: "openssl" | "deno";
  readonly protocol?: string;
  readonly cipher?: string;
  readonly verification?: string;
  readonly subject?: string;
  readonly issuer?: string;
  readonly notBefore?: string;
  readonly notAfter?: string;
  readonly subjectAltNames?: readonly string[];
  readonly fingerprintSha256?: string;
  readonly certificateBytes?: number;
  readonly certificateSha256?: string;
}

function firstMatch(text: string, patterns: readonly RegExp[]) {
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) return match[1].trim();
  }
}

function parseSubjectAltNames(text: string) {
  const match = /X509v3 Subject Alternative Name:\s*\n\s*([^\n]+)/i.exec(text);
  return match?.[1]
    ? match[1].split(",").map((item) => item.trim()).filter(Boolean)
    : [];
}

async function inspectWithOpenSsl(
  host: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<TlsInspection | undefined> {
  if (!await programAvailable("openssl")) return;
  const session = await runBoundedProgram(
    "openssl",
    [
      "s_client",
      "-connect",
      `${host}:${port}`,
      "-servername",
      host,
      "-brief",
      "-showcerts",
    ],
    { timeoutMs, signal },
  );
  if (session.timedOut || !session.stdout) return;
  const text = printable(session.stdout);
  const certificate =
    /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/
      .exec(text)?.[0];
  let details = "";
  if (certificate) {
    const parsed = await runBoundedProgram(
      "openssl",
      [
        "x509",
        "-noout",
        "-subject",
        "-issuer",
        "-dates",
        "-ext",
        "subjectAltName",
        "-fingerprint",
        "-sha256",
      ],
      { timeoutMs: 5_000, signal, stdin: `${certificate}\n` },
    );
    details = printable(parsed.stdout);
  }
  const pemBytes = certificate
    ? new TextEncoder().encode(certificate.replace(/\s+/g, ""))
    : new Uint8Array();
  return {
    host,
    port,
    method: "openssl",
    protocol: firstMatch(text, [
      /Protocol version:\s*([^\n]+)/i,
      /New,\s*([^,]+),/i,
    ]),
    cipher: firstMatch(text, [
      /Ciphersuite:\s*([^\n]+)/i,
      /Cipher is\s*([^\n]+)/i,
    ]),
    verification: firstMatch(text, [
      /Verification:\s*([^\n]+)/i,
      /Verify return code:\s*([^\n]+)/i,
    ]),
    subject: firstMatch(details, [/subject=\s*([^\n]+)/i]),
    issuer: firstMatch(details, [/issuer=\s*([^\n]+)/i]),
    notBefore: firstMatch(details, [/notBefore=\s*([^\n]+)/i]),
    notAfter: firstMatch(details, [/notAfter=\s*([^\n]+)/i]),
    subjectAltNames: parseSubjectAltNames(details),
    fingerprintSha256: firstMatch(details, [
      /SHA256 Fingerprint=\s*([0-9A-F:]+)/i,
    ]),
    certificateBytes: certificate?.length,
    certificateSha256: certificate
      ? createHash("sha256").update(pemBytes).digest("hex")
      : undefined,
  };
}

async function inspectWithDeno(
  host: string,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<TlsInspection | undefined> {
  const connection = await Promise.race([
    Deno.connectTls({ hostname: host, port }),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), timeoutMs)
    ),
  ]).catch(() => undefined);
  if (!connection) return;
  try {
    if (signal?.aborted) return;
    const certificate = await (connection as Deno.TlsConn & {
      readonly peerCertificate?: Promise<Uint8Array> | Uint8Array;
    }).peerCertificate;
    return {
      host,
      port,
      method: "deno",
      ...(certificate && {
        certificateBytes: certificate.length,
        certificateSha256: createHash("sha256").update(certificate).digest(
          "hex",
        ),
      }),
    };
  } finally {
    try {
      connection.close();
    } catch { /* closed */ }
  }
}

export async function inspectTlsEndpoint(
  host: string,
  port: number,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TlsInspection | undefined> {
  return await inspectWithOpenSsl(host, port, timeoutMs, signal) ??
    await inspectWithDeno(host, port, timeoutMs, signal);
}

export const sentinelDnsRecordTypes = [
  "A",
  "AAAA",
  "CNAME",
  "MX",
  "TXT",
  "NS",
  "SRV",
  "PTR",
] as const;
export type SentinelDnsRecordType = typeof sentinelDnsRecordTypes[number];

function reverseIp(name: string) {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(name)) return;
  return `${name.split(".").reverse().join(".")}.in-addr.arpa`;
}

/** Resolve bounded DNS records. PTR accepts an IPv4 address directly. */
export async function queryDnsRecords(
  names: readonly string[],
  types: readonly SentinelDnsRecordType[],
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const results: {
    name: string;
    type: SentinelDnsRecordType;
    records?: readonly unknown[];
    error?: string;
  }[] = [];
  for (const original of names) {
    if (signal?.aborted) break;
    for (const type of types) {
      if (signal?.aborted) break;
      const name = type === "PTR" ? reverseIp(original) : original;
      if (!name) {
        results.push({ name: original, type, error: "invalid_ptr_target" });
        continue;
      }
      try {
        const records = await Promise.race([
          Deno.resolveDns(name, type),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error("timeout")), timeoutMs)
          ),
        ]);
        results.push({ name: original, type, records: [...records] });
      } catch (error) {
        results.push({
          name: original,
          type,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return results;
}

export interface RawProbeResult {
  readonly transport: "tcp" | "udp";
  readonly host: string;
  readonly port: number;
  readonly sentBytes: number;
  readonly receivedBytes: number;
  readonly receivedText: string;
  readonly receivedBase64: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
}

function bytesOf(value: string) {
  return new TextEncoder().encode(value);
}

function describeBytes(value: Uint8Array) {
  return {
    receivedText: printable(new TextDecoder("utf-8", { fatal: false })
      .decode(value.subarray(0, 4096))),
    receivedBase64: btoa(String.fromCharCode(...value.subarray(0, 4096))),
  };
}

async function readWithTimeout(
  read: () => Promise<number | null>,
  timeoutMs: number,
) {
  return await Promise.race([
    read().then((value) => value ?? -1).catch(() => -1),
    new Promise<number>((resolve) => setTimeout(() => resolve(-1), timeoutMs)),
  ]);
}

export async function probeRawEndpoint(input: {
  readonly host: string;
  readonly port: number;
  readonly transport: "tcp" | "udp";
  readonly send: string;
  readonly readBytes: number;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}): Promise<RawProbeResult | undefined> {
  if (input.signal?.aborted) return;
  const started = Date.now();
  const sent = bytesOf(input.send);
  const limit = Math.min(64 * 1024, Math.max(1, input.readBytes));
  if (input.transport === "udp") {
    const socket = (() => {
      try {
        return Deno.listenDatagram({
          hostname: "0.0.0.0",
          port: 0,
          transport: "udp",
        });
      } catch {
        return;
      }
    })();
    if (!socket) return;
    try {
      await socket.send(sent, {
        hostname: input.host,
        port: input.port,
        transport: "udp",
      });
      const buffer = new Uint8Array(limit);
      const receivedPacket = await Promise.race([
        socket.receive(buffer).then(([bytes]) => bytes).catch(() => undefined),
        new Promise<undefined>((resolve) =>
          setTimeout(() => resolve(undefined), input.timeoutMs)
        ),
      ]);
      const received = receivedPacket ?? new Uint8Array();
      return {
        transport: "udp",
        host: input.host,
        port: input.port,
        sentBytes: sent.length,
        receivedBytes: received.length,
        ...describeBytes(received),
        durationMs: Date.now() - started,
        timedOut: receivedPacket === undefined,
      };
    } finally {
      try {
        socket.close();
      } catch { /* closed */ }
    }
  }
  const connection = await Deno.connect({
    hostname: input.host,
    port: input.port,
    transport: "tcp",
  }).catch(() => undefined);
  if (!connection) return;
  try {
    if (sent.length) await connection.write(sent);
    const buffer = new Uint8Array(limit);
    const read = await readWithTimeout(
      () => connection.read(buffer),
      input.timeoutMs,
    );
    const received = read > 0 ? buffer.subarray(0, read) : new Uint8Array();
    return {
      transport: "tcp",
      host: input.host,
      port: input.port,
      sentBytes: sent.length,
      receivedBytes: received.length,
      ...describeBytes(received),
      durationMs: Date.now() - started,
      timedOut: read === -1,
    };
  } finally {
    try {
      connection.close();
    } catch { /* closed */ }
  }
}

export type SentinelCloudProvider = "aws" | "gcp" | "azure";

const cloudEndpoints: Readonly<
  Record<
    SentinelCloudProvider,
    { readonly url: string; readonly headers: Record<string, string> }
  >
> = {
  aws: {
    url: "http://169.254.169.254/latest/meta-data/",
    headers: {},
  },
  gcp: {
    url: "http://metadata.google.internal/computeMetadata/v1/",
    headers: { "metadata-flavor": "Google" },
  },
  azure: {
    url: "http://169.254.169.254/metadata/instance?api-version=2021-02-01",
    headers: { metadata: "true" },
  },
};

export async function checkCloudMetadata(
  provider: SentinelCloudProvider,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const endpoint = cloudEndpoints[provider];
  const started = Date.now();
  try {
    const response = await fetch(endpoint.url, {
      headers: endpoint.headers,
      redirect: "manual",
      signal: AbortSignal.any([
        AbortSignal.timeout(timeoutMs),
        ...(signal ? [signal] : []),
      ]),
    });
    const body = await response.text();
    return {
      provider,
      url: endpoint.url,
      status: response.status,
      reachable: true,
      body: body.slice(0, 4_096),
      durationMs: Date.now() - started,
    };
  } catch (error) {
    return {
      provider,
      url: endpoint.url,
      reachable: false,
      error: error instanceof Error ? error.message : String(error),
      durationMs: Date.now() - started,
    };
  }
}
