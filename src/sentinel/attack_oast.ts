/**
 * HTTP and DNS out-of-band callback listeners for Sentinel.
 * @module
 */

import { join } from "node:path";
import { dirname } from "node:path";
import { recordSentinelAttackEvidence } from "./attack_evidence.ts";

export interface SentinelOastHit {
  readonly id: string;
  readonly at: string;
  readonly transport: "http" | "dns";
  readonly method?: string;
  readonly path?: string;
  readonly query?: string;
  readonly remote?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly dnsQuestion?: string;
  readonly dnsType?: string;
}

export interface SentinelOastListener {
  readonly id: string;
  readonly caseId: string;
  readonly runId: string;
  readonly evidenceRevision: number;
  readonly targetId: string;
  readonly token: string;
  readonly httpUrl?: string;
  readonly dnsName?: string;
  readonly startedAt: string;
  readonly stoppedAt?: string;
  readonly requestId: string;
  readonly hits: readonly SentinelOastHit[];
}

interface OastState {
  readonly version: 1;
  readonly listeners: readonly SentinelOastListener[];
}

const EMPTY: OastState = { version: 1, listeners: [] };
const MAX_LISTENERS = 8;
const MAX_HITS = 256;
const MAX_BODY = 4096;

function statePath(snapshotPath: string) {
  return join(dirname(snapshotPath), "sentinel-oast.json");
}

function readState(snapshotPath: string): OastState {
  try {
    const parsed = JSON.parse(Deno.readTextFileSync(statePath(snapshotPath)));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.listeners)) {
      return EMPTY;
    }
    return parsed as OastState;
  } catch {
    return EMPTY;
  }
}

function writeState(snapshotPath: string, state: OastState) {
  const target = statePath(snapshotPath);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  Deno.writeTextFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
  Deno.renameSync(temporary, target);
}

function updateListener(
  snapshotPath: string,
  id: string,
  operation: (listener: SentinelOastListener) => SentinelOastListener,
) {
  const state = readState(snapshotPath);
  const index = state.listeners.findIndex((listener) => listener.id === id);
  if (index === -1) return;
  const listeners = [...state.listeners];
  listeners[index] = operation(listeners[index]);
  writeState(snapshotPath, { version: 1, listeners });
  return listeners[index];
}

function appendHit(
  snapshotPath: string,
  listener: SentinelOastListener,
  hit: SentinelOastHit,
) {
  const recorded = recordSentinelAttackEvidence(snapshotPath, {
    caseId: listener.caseId,
    runId: listener.runId,
    evidenceRevision: listener.evidenceRevision,
    targetId: listener.targetId,
    kind: "oast",
    title: hit.transport === "dns" ? "OAST DNS callback" : "OAST HTTP callback",
    summary: hit.transport === "dns"
      ? `DNS ${hit.dnsType ?? "record"} query for ${
        hit.dnsQuestion ?? "unknown"
      }`
      : `${hit.method ?? "GET"} ${hit.path ?? "/"} from ${
        hit.remote ?? "unknown"
      }`,
    body: JSON.stringify(hit, null, 2),
    requestId: `oast-hit:${hit.id}`,
    metadata: {
      transport: hit.transport,
      ...(hit.method && { method: hit.method }),
      ...(hit.path && { path: hit.path }),
      ...(hit.dnsQuestion && { dns_question: hit.dnsQuestion }),
    },
  });
  updateListener(snapshotPath, listener.id, (current) => ({
    ...current,
    hits: [...current.hits, hit].slice(-MAX_HITS),
  }));
  return recorded;
}

interface RunningListener {
  readonly http?: Deno.HttpServer<Deno.NetAddr>;
  readonly udp?: Deno.DatagramConn;
  stopping: boolean;
}

const running = new Map<string, RunningListener>();

function dnsName(packet: Uint8Array) {
  const labels: string[] = [];
  let offset = 12;
  while (offset < packet.length) {
    const length = packet[offset];
    if (length === 0) {
      offset++;
      break;
    }
    if (length > 63 || offset + 1 + length > packet.length) return;
    labels.push(
      new TextDecoder().decode(
        packet.subarray(offset + 1, offset + 1 + length),
      ),
    );
    offset += length + 1;
  }
  const type = offset + 2 <= packet.length
    ? (packet[offset] << 8) | packet[offset + 1]
    : 1;
  return { name: labels.join("."), type, end: offset + 4 };
}

function dnsResponse(packet: Uint8Array, question: {
  readonly end: number;
  readonly type: number;
}) {
  const addressLength = question.type === 28 ? 16 : 4;
  const response = new Uint8Array(question.end + 12 + addressLength);
  response.set(packet.subarray(0, Math.min(question.end, packet.length)));
  if (response.length < 12) return;
  response[2] = 0x81;
  response[3] = 0x80;
  response[6] = 0;
  response[7] = 1;
  response[8] = 0;
  response[9] = 0;
  response[10] = 0;
  response[11] = 0;
  const answer = question.end;
  response[answer] = 0xc0;
  response[answer + 1] = 0x0c;
  response[answer + 2] = 0;
  response[answer + 3] = question.type === 28 ? 28 : 1;
  response[answer + 4] = 0;
  response[answer + 5] = 1;
  response.set([0, 0, 0, 0], answer + 6);
  const address = question.type === 28
    ? new Uint8Array(16)
    : new Uint8Array([0, 0, 0, 0]);
  response[answer + 10] = 0;
  response[answer + 11] = address.length;
  response.set(address, answer + 12);
  return response;
}

function boundedHeaders(headers: Headers) {
  const result: Record<string, string> = {};
  for (const [name, value] of headers) {
    if (Object.keys(result).length >= 24) break;
    result[name] = value.slice(0, 512);
  }
  return result;
}

export function startSentinelOast(
  snapshotPath: string,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly evidenceRevision: number;
    readonly targetId: string;
    readonly hostname?: string;
    readonly port?: number;
    readonly dnsPort?: number;
    readonly dnsSuffix?: string;
    readonly publicBaseUrl?: string;
    readonly requestId: string;
  },
) {
  const state = readState(snapshotPath);
  const existing = state.listeners.find((listener) =>
    listener.requestId === input.requestId
  );
  if (existing) return existing;
  if (
    state.listeners.filter((listener) => !listener.stoppedAt).length >=
      MAX_LISTENERS
  ) {
    return;
  }
  const token = crypto.randomUUID().replaceAll("-", "");
  const id = `oast:${token.slice(0, 16)}`;
  const hostname = input.hostname ?? "127.0.0.1";
  const port = input.port ?? 0;
  const http = (() => {
    try {
      return Deno.serve({
        hostname,
        port,
        onListen() {/* the address is read below */},
        handler: async (request) => {
          const listener = readState(snapshotPath).listeners.find((item) =>
            item.id === id
          );
          if (!listener) {
            return new Response("unknown listener", { status: 410 });
          }
          const url = new URL(request.url);
          const body = request.body
            ? await new Response(request.body).text().then((text) =>
              text.slice(0, MAX_BODY)
            ).catch(() => "")
            : "";
          const hit: SentinelOastHit = {
            id: crypto.randomUUID(),
            at: new Date().toISOString(),
            transport: "http",
            method: request.method,
            path: url.pathname,
            query: url.search,
            remote: request.headers.get("x-forwarded-for") ?? "unknown",
            headers: boundedHeaders(request.headers),
            ...(body && { body }),
          };
          appendHit(snapshotPath, listener, hit);
          return new Response("ok\n", {
            status: 200,
            headers: { "content-type": "text/plain" },
          });
        },
      });
    } catch {
      return;
    }
  })();
  if (!http) return;
  const address = http.addr as Deno.NetAddr;
  const publicBase = input.publicBaseUrl?.replace(/\/$/, "") ??
    `http://${hostname}:${address.port}`;
  let udp: Deno.DatagramConn | undefined;
  if (input.dnsPort !== undefined) {
    try {
      udp = Deno.listenDatagram({
        hostname,
        port: input.dnsPort,
        transport: "udp",
      });
    } catch {
      void http.shutdown().catch(() => undefined);
      return;
    }
    const socket = udp;
    const serveDns = async () => {
      const buffer = new Uint8Array(512);
      while (!running.get(id)?.stopping) {
        try {
          const [packet, remote] = await socket.receive(buffer);
          const question = dnsName(packet);
          if (!question) continue;
          const listener = readState(snapshotPath).listeners.find((item) =>
            item.id === id
          );
          if (listener) {
            appendHit(snapshotPath, listener, {
              id: crypto.randomUUID(),
              at: new Date().toISOString(),
              transport: "dns",
              remote: (() => {
                const address = remote as Deno.NetAddr;
                return `${address.hostname}:${address.port}`;
              })(),
              dnsQuestion: question.name,
              dnsType: question.type === 28 ? "AAAA" : "A",
            });
          }
          const response = dnsResponse(packet, question);
          if (response) await socket.send(response, remote);
        } catch (error) {
          if (running.get(id)?.stopping) break;
          if (error instanceof Deno.errors.BadResource) break;
        }
      }
    };
    void serveDns();
  }
  running.set(id, {
    http,
    ...(udp && { udp }),
    stopping: false,
  });
  const listener: SentinelOastListener = {
    id,
    caseId: input.caseId,
    runId: input.runId,
    evidenceRevision: input.evidenceRevision,
    targetId: input.targetId,
    token,
    httpUrl: `${publicBase}/${token}`,
    ...(input.dnsPort !== undefined && {
      dnsName: `${token}.${input.dnsSuffix ?? "oast.local"}`,
    }),
    startedAt: new Date().toISOString(),
    requestId: input.requestId,
    hits: [],
  };
  writeState(snapshotPath, {
    version: 1,
    listeners: [...state.listeners, listener],
  });
  return listener;
}

export function readSentinelOast(
  snapshotPath: string,
  id: string,
) {
  return readState(snapshotPath).listeners.find((listener) =>
    listener.id === id
  );
}

export function listSentinelOast(
  snapshotPath: string,
  caseId: string,
  runId: string,
) {
  return readState(snapshotPath).listeners.filter((listener) =>
    listener.caseId === caseId && listener.runId === runId
  ).map((listener) => ({
    ...listener,
    active: !!running.get(listener.id) && !running.get(listener.id)!.stopping,
  }));
}

export async function stopSentinelOast(
  snapshotPath: string,
  id: string,
) {
  const current = running.get(id);
  if (current) {
    current.stopping = true;
    try {
      current.udp?.close();
    } catch { /* closed */ }
    try {
      await current.http?.shutdown();
    } catch { /* stopped */ }
    running.delete(id);
  }
  const listener = readState(snapshotPath).listeners.find((item) =>
    item.id === id
  );
  if (!listener) return false;
  updateListener(snapshotPath, id, (item) => ({
    ...item,
    stoppedAt: item.stoppedAt ?? new Date().toISOString(),
  }));
  return true;
}

export function isSentinelOastActive(id: string) {
  return !!running.get(id) && !running.get(id)!.stopping;
}
