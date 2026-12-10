/**
 * Bounded live HTTP recording proxy for one Sentinel case revision.
 * @module
 */

import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

export interface LiveTrafficStatus {
  readonly active: boolean;
  readonly address?: string;
  readonly startedAt?: string;
  readonly stoppedAt?: string;
  readonly exchangeCount: number;
  readonly lastExchangeAt?: string;
}

interface Recorder {
  readonly caseId: string;
  readonly runId: string;
  readonly revision: number;
  address: string;
  readonly startedAt: string;
  server: Deno.HttpServer;
  count: number;
  lastExchangeAt?: string;
  stoppedAt?: string;
}

interface Exchange {
  readonly at: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly responseSha256: string;
  readonly responseExcerpt: string;
  readonly requestBytes: number;
  readonly responseBytes: number;
}

const recorders = new Map<string, Recorder>();
const maximumBody = 64 * 1024;
const maximumExchanges = 10_000;

function statePath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-live-traffic.json");
}

function exchangePath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-live-traffic.jsonl");
}

function writeStatus(snapshotPath: string, recorder: Recorder) {
  const temporary = `${statePath(snapshotPath)}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(
    temporary,
    JSON.stringify({
      active: !recorder.stoppedAt,
      address: recorder.address,
      startedAt: recorder.startedAt,
      ...(recorder.stoppedAt && { stoppedAt: recorder.stoppedAt }),
      exchangeCount: recorder.count,
      ...(recorder.lastExchangeAt &&
        { lastExchangeAt: recorder.lastExchangeAt }),
    }),
    { mode: 0o600 },
  );
  Deno.renameSync(temporary, statePath(snapshotPath));
}

function readStatus(snapshotPath: string): LiveTrafficStatus {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(statePath(snapshotPath)));
    return {
      active: parsed?.active === true,
      ...(typeof parsed?.address === "string" && { address: parsed.address }),
      ...(typeof parsed?.startedAt === "string" &&
        { startedAt: parsed.startedAt }),
      ...(typeof parsed?.stoppedAt === "string" &&
        { stoppedAt: parsed.stoppedAt }),
      exchangeCount: Number.isSafeInteger(parsed?.exchangeCount)
        ? parsed.exchangeCount
        : 0,
      ...(typeof parsed?.lastExchangeAt === "string" &&
        { lastExchangeAt: parsed.lastExchangeAt }),
    };
  } catch {
    return { active: false, exchangeCount: 0 };
  }
}

function appendExchange(snapshotPath: string, exchange: Exchange) {
  Deno.writeTextFileSync(
    exchangePath(snapshotPath),
    JSON.stringify(exchange) + "\n",
    { append: true, mode: 0o600 },
  );
}

function selectedHeaders(headers: Headers) {
  const selected: Record<string, string> = {};
  for (
    const name of ["content-type", "accept", "user-agent", "authorization"]
  ) {
    const value = headers.get(name);
    if (value) selected[name] = value.slice(0, 512);
  }
  return selected;
}

function absoluteUrl(request: Request) {
  try {
    const url = new URL(request.url);
    return url.protocol === "http:" || url.protocol === "https:"
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

/** Start one bounded recording proxy for the exact case revision. */
export function startLiveTrafficRecorder(input: {
  readonly snapshotPath: string;
  readonly caseId: string;
  readonly runId: string;
  readonly revision: number;
  readonly hostname?: string;
  readonly port?: number;
}) {
  const existing = recorders.get(input.snapshotPath);
  if (existing && !existing.stoppedAt) {
    return {
      status: readStatus(input.snapshotPath),
      address: existing.address,
    };
  }
  if (existing) {
    try {
      existing.server.shutdown();
    } catch { /* already stopped */ }
  }
  const hostname = input.hostname ?? "127.0.0.1";
  const port = input.port ?? 8788;
  const state = readStatus(input.snapshotPath);
  const recorder: Recorder = {
    caseId: input.caseId,
    runId: input.runId,
    revision: input.revision,
    address: `http://${hostname}:${port}`,
    startedAt: new Date().toISOString(),
    count: state.exchangeCount,
    server: Deno.serve(
      { hostname, port, onListen() {} },
      async (request) => {
        if (recorder.count >= maximumExchanges) {
          return new Response("Recording limit reached", { status: 503 });
        }
        const target = absoluteUrl(request);
        if (!target) {
          return new Response("Absolute HTTP(S) URL required", { status: 400 });
        }
        if (request.method === "CONNECT") {
          recorder.count++;
          recorder.lastExchangeAt = new Date().toISOString();
          writeStatus(input.snapshotPath, recorder);
          return new Response("CONNECT tunneling is not captured", {
            status: 501,
          });
        }
        const body = request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.arrayBuffer();
        let response: Response;
        try {
          response = await fetch(target, {
            method: request.method,
            headers: selectedHeaders(request.headers),
            ...(body && { body }),
            redirect: "manual",
          });
        } catch {
          return new Response("Upstream request failed", { status: 502 });
        }
        const bytes = new Uint8Array(
          (await response.arrayBuffer()).slice(0, maximumBody),
        );
        recorder.count++;
        recorder.lastExchangeAt = new Date().toISOString();
        writeStatus(input.snapshotPath, recorder);
        appendExchange(input.snapshotPath, {
          at: recorder.lastExchangeAt,
          method: request.method,
          url: target.href,
          status: response.status,
          requestHeaders: selectedHeaders(request.headers),
          responseHeaders: selectedHeaders(response.headers),
          responseSha256: createHash("sha256").update(bytes).digest("hex"),
          responseExcerpt: new TextDecoder("utf-8", { fatal: false })
            .decode(bytes.slice(0, 2048)),
          requestBytes: body?.byteLength ?? 0,
          responseBytes: bytes.byteLength,
        });
        return new Response(bytes, {
          status: response.status,
          headers: {
            "content-type": response.headers.get("content-type") ??
              "application/octet-stream",
            "cache-control": "no-store",
          },
        });
      },
    ),
  };
  recorders.set(input.snapshotPath, recorder);
  if (port === 0) {
    const actual = recorder.server.addr as Deno.NetAddr;
    recorder.address = `http://${actual.hostname}:${actual.port}`;
  }
  writeStatus(input.snapshotPath, recorder);
  return { status: readStatus(input.snapshotPath), address: recorder.address };
}

export function stopLiveTrafficRecorder(snapshotPath: string) {
  const recorder = recorders.get(snapshotPath);
  if (!recorder || recorder.stoppedAt) return readStatus(snapshotPath);
  recorder.stoppedAt = new Date().toISOString();
  writeStatus(snapshotPath, recorder);
  try {
    recorder.server.shutdown();
  } catch { /* already stopped */ }
  return readStatus(snapshotPath);
}

export function readLiveTrafficStatus(snapshotPath: string) {
  return readStatus(snapshotPath);
}

/** Read a bounded page of captured exchanges for the selected case. */
export function readLiveTrafficExchanges(
  snapshotPath: string,
  limit = 20,
) {
  try {
    const lines = Deno.readTextFileSync(exchangePath(snapshotPath))
      .split("\n")
      .filter(Boolean);
    return lines.slice(-Math.min(Math.max(limit, 1), 100)).flatMap((line) => {
      try {
        return [JSON.parse(line) as Exchange];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}
