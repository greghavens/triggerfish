/**
 * Host and service scanner for the model-facing tool registry.
 * @module
 */

import { createLogger } from "../../../core/logger/mod.ts";

const log = createLogger("network-scan");

const topPorts = [
  21,
  22,
  23,
  25,
  53,
  80,
  110,
  111,
  135,
  139,
  143,
  443,
  445,
  993,
  995,
  1433,
  1521,
  2049,
  2375,
  3306,
  3389,
  5432,
  5900,
  6379,
  8080,
  8443,
  9200,
  27017,
];
const services: Readonly<Record<number, string>> = {
  21: "ftp",
  22: "ssh",
  23: "telnet",
  25: "smtp",
  53: "dns",
  80: "http",
  110: "pop3",
  111: "rpcbind",
  135: "msrpc",
  139: "netbios-ssn",
  143: "imap",
  443: "https",
  445: "microsoft-ds",
  993: "imaps",
  995: "pop3s",
  1433: "mssql",
  1521: "oracle",
  2049: "nfs",
  2375: "docker",
  3306: "mysql",
  3389: "rdp",
  5432: "postgresql",
  5900: "vnc",
  6379: "redis",
  8080: "http-proxy",
  8443: "https-alt",
  9200: "elasticsearch",
  27017: "mongodb",
};
const maximumPorts = 4096;
const maximumHostLength = 253;

function host(input: unknown) {
  if (
    typeof input !== "string" || !input.length ||
    input.length > maximumHostLength + 8
  ) return;
  let candidate = input.trim();
  if (/^https?:\/\//i.test(candidate)) {
    try {
      candidate = new URL(candidate).hostname;
    } catch {
      return;
    }
  }
  if (
    !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
      .test(candidate) && !/^[a-f0-9:.]+$/i.test(candidate)
  ) return;
  return candidate;
}

function portList(input: unknown) {
  if (input === undefined || input === "top") return topPorts;
  if (typeof input !== "string" || !input.length || input.length > 3072) return;
  const ports = new Set<number>();
  for (const part of input.split(",")) {
    const value = part.trim();
    if (!value) return;
    const range = /^(\d{1,5})-(\d{1,5})$/.exec(value);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      if (start < 1 || end > 65535 || start > end) return;
      if (end - start + 1 + ports.size > maximumPorts) return;
      for (let port = start; port <= end; port++) ports.add(port);
      continue;
    }
    if (!/^\d{1,5}$/.test(value)) return;
    const port = Number(value);
    if (port < 1 || port > 65535) return;
    ports.add(port);
    if (ports.size > maximumPorts) return;
  }
  return [...ports].sort((left, right) => left - right);
}

async function nmapAvailable() {
  try {
    const command = new Deno.Command("nmap", {
      args: ["--version"],
      stdout: "null",
      stderr: "null",
    });
    return (await command.output()).success;
  } catch {
    return false;
  }
}

function boundedOutput(bytes: Uint8Array, limit = 64 * 1024) {
  return new TextDecoder("utf-8")
    .decode(bytes.slice(0, limit))
    .replace(
      /[\p{Cc}\p{Cf}]/gu,
      (character) => character === "\n" || character === "\t" ? character : "",
    );
}

async function runNmap(
  target: string,
  ports: readonly number[],
  timeoutMs: number,
  serviceDetection: boolean,
) {
  const command = new Deno.Command("nmap", {
    args: [
      "-Pn",
      "-n",
      "--max-retries",
      "2",
      "--host-timeout",
      `${timeoutMs}ms`,
      "-p",
      ports.join(","),
      ...(serviceDetection ? ["-sV", "--version-light"] : []),
      target,
    ],
    stdout: "piped",
    stderr: "piped",
  });
  const output = await command.output();
  return {
    method: "nmap" as const,
    exitCode: output.code,
    stdout: boundedOutput(output.stdout),
    stderr: boundedOutput(output.stderr, 8 * 1024),
  };
}

async function connectOne(
  target: string,
  port: number,
  timeoutMs: number,
) {
  let connection: Deno.TcpConn | undefined;
  try {
    connection = await Promise.race([
      Deno.connect({ hostname: target, port, transport: "tcp" }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("timeout")), timeoutMs)
      ),
    ]) as Deno.TcpConn;
    const service = services[port];
    if (!service) return { port, state: "open" as const };
    let banner = "";
    try {
      const data = new Uint8Array(512);
      const read = await Promise.race([
        connection.read(data),
        new Promise<number>((resolve) => setTimeout(() => resolve(0), 400)),
      ]);
      if (read) {
        banner = new TextDecoder("utf-8", { fatal: false })
          .decode(data.subarray(0, read))
          .replace(/[\p{Cc}\p{Cf}]/gu, " ")
          .trim()
          .slice(0, 256);
      }
    } catch { /* a service may wait for a client greeting */ }
    return {
      port,
      state: "open" as const,
      service,
      ...(banner && { banner }),
    };
  } catch {
    return { port, state: "closed" as const };
  } finally {
    try {
      connection?.close();
    } catch { /* closed by the peer */ }
  }
}

async function tcpScan(
  target: string,
  ports: readonly number[],
  timeoutMs: number,
) {
  const results: {
    port: number;
    state: "open" | "closed";
    service?: string;
    banner?: string;
  }[] = [];
  const queue = [...ports];
  const workers = Array.from(
    { length: Math.min(64, Math.max(1, queue.length)) },
    async () => {
      for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
        results.push(await connectOne(target, next, timeoutMs));
      }
    },
  );
  await Promise.all(workers);
  results.sort((left, right) => left.port - right.port);
  return { method: "tcp-connect" as const, results };
}

/** Scan one exact host and return open ports and lightweight service hints. */
export async function scanNetworkTarget(input: Record<string, unknown>) {
  const target = host(input.target);
  const ports = portList(input.ports);
  const serviceDetection = input.service_detection === true;
  const timeoutMs = typeof input.timeout_ms === "number" &&
      Number.isSafeInteger(input.timeout_ms) && input.timeout_ms >= 100 &&
      input.timeout_ms <= 60_000
    ? input.timeout_ms
    : 10_000;
  if (
    !target || !ports?.length ||
    (input.service_detection !== undefined &&
      typeof input.service_detection !== "boolean") ||
    (input.timeout_ms !== undefined &&
      !Number.isSafeInteger(input.timeout_ms))
  ) {
    return "Error: Supply one exact host and a bounded port list.";
  }
  try {
    if (await nmapAvailable()) {
      const result = await runNmap(target, ports, timeoutMs, serviceDetection);
      return JSON.stringify({ target, ports, ...result });
    }
    const result = await tcpScan(target, ports, timeoutMs);
    return JSON.stringify({
      target,
      scanned: ports.length,
      ...result,
    });
  } catch (error) {
    log.warn("Network scan failed", { operation: "scanNetworkTarget", error });
    return "Error: The host and service scan failed.";
  }
}
