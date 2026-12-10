/**
 * SOCKSv5 client CONNECT for literal-address upstreams (e.g. a local tor).
 * @module
 */

import { writeEgressFrame } from "./egress_protocol.ts";

/** Expand a compressed IPv6 literal into its eight 16-bit groups. */
function expandIPv6Groups(address: string): number[] | null {
  const compressed = address.split("::");
  if (compressed.length > 2) return null;
  const head = compressed[0] ? compressed[0].split(":") : [];
  const tail = compressed.length === 2 && compressed[1]
    ? compressed[1].split(":")
    : [];
  const missing = 8 - head.length - tail.length;
  if (missing < 0) return null;
  const groups = [
    ...head,
    ...Array<string>(missing).fill("0"),
    ...tail,
  ];
  if (groups.length !== 8) return null;
  const values: number[] = [];
  for (const group of groups) {
    const value = Number.parseInt(group, 16);
    if (!Number.isFinite(value) || value < 0 || value > 0xffff) return null;
    values.push(value);
  }
  return values;
}

/** Encode a literal IPv4/IPv6 address or a domain name as a SOCKSv5 ATYPE frame. */
export function encodeSocksAddress(address: string): Uint8Array | null {
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address)) {
    const parts = address.split(".").map(Number);
    if (parts.some((part) => part > 255)) return null;
    return new Uint8Array([1, ...parts]);
  }
  if (!address.includes(":")) {
    // Domain name (ATYP 3): the upstream proxy resolves remotely, which is
    // how .onion labels (unresolvable by regular DNS) reach Tor.
    if (address.length === 0 || address.length > 255) return null;
    if (!/^[a-zA-Z0-9.-]+$/.test(address)) return null;
    const bytes = new TextEncoder().encode(address);
    if (bytes.length > 255) return null;
    return new Uint8Array([3, bytes.length, ...bytes]);
  }
  const values = expandIPv6Groups(address.replace(/^\[|\]$/g, ""));
  if (!values) return null;
  const bytes = new Uint8Array(17);
  bytes[0] = 4;
  values.forEach((value, index) => {
    bytes[1 + index * 2] = (value >> 8) & 0xff;
    bytes[2 + index * 2] = value & 0xff;
  });
  return bytes;
}

/** Read exactly `size` bytes from the stream, throwing on early EOF. */
async function readExact(
  conn: Deno.TcpConn,
  size: number,
): Promise<Uint8Array> {
  const bytes = new Uint8Array(size);
  let offset = 0;
  while (offset < size) {
    const count = await conn.read(bytes.subarray(offset));
    if (count === null) {
      throw new Error("SOCKSv5 connection closed unexpectedly");
    }
    offset += count;
  }
  return bytes;
}

/** Check the external SOCKS listener without opening an outbound connection. */
export async function checkSocksProxy(
  proxy: { hostname: string; port: number },
): Promise<void> {
  const signal = AbortSignal.timeout(3000);
  const conn = await Deno.connect({ ...proxy, signal });
  const close = () => {
    try {
      conn.close();
    } catch { /* already closed */ }
  };
  signal.addEventListener("abort", close, { once: true });
  try {
    signal.throwIfAborted();
    await greet(conn);
  } finally {
    signal.removeEventListener("abort", close);
    close();
  }
}

async function greet(conn: Deno.TcpConn): Promise<void> {
  await writeEgressFrame(conn, new Uint8Array([5, 1, 0]));
  const greeting = await readExact(conn, 2);
  if (greeting[0] !== 5 || greeting[1] !== 0) {
    throw Error("SOCKSv5 greeting rejected");
  }
}

/** Exchange one request with the configured SOCKS service, including its bound address. */
async function socksRequest(
  operation: 1 | 0xf0,
  address: string,
  port: number,
  proxy: { readonly hostname: string; readonly port: number },
  signal?: AbortSignal,
): Promise<{ conn: Deno.TcpConn; boundAddress?: string }> {
  const conn = await Deno.connect({ ...proxy, signal });
  const close = () => {
    try {
      conn.close();
    } catch { /* already closed */ }
  };
  signal?.addEventListener("abort", close, { once: true });
  try {
    signal?.throwIfAborted();
    await greet(conn);
    const target = encodeSocksAddress(address);
    if (!target) throw Error("Cannot encode SOCKS target");
    await writeEgressFrame(
      conn,
      new Uint8Array([5, operation, 0, ...target, port >> 8, port & 255]),
    );
    const header = await readExact(conn, 4);
    if (header[0] !== 5 || header[1] !== 0 || header[2] !== 0) {
      throw Error(`SOCKSv5 request failed with code ${header[1]}`);
    }
    let boundAddress: string | undefined;
    if (header[3] === 1) {
      boundAddress = (await readExact(conn, 4)).join(".");
    } else if (header[3] === 4) {
      const bytes = await readExact(conn, 16);
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      boundAddress = Array.from(
        { length: 8 },
        (_, i) => view.getUint16(i * 2).toString(16),
      ).join(":");
    } else if (header[3] === 3) {
      const length = await readExact(conn, 1);
      await readExact(conn, length[0]);
    } else throw Error("Unexpected SOCKSv5 address type");
    await readExact(conn, 2);
    return { conn, boundAddress };
  } catch (err) {
    close();
    throw err;
  } finally {
    signal?.removeEventListener("abort", close);
  }
}

/** Connect to a policy-approved destination. */
export async function socks5Connect(
  address: string,
  port: number,
  proxy: { readonly hostname: string; readonly port: number },
  signal?: AbortSignal,
): Promise<Deno.TcpConn> {
  return (await socksRequest(1, address, port, proxy, signal)).conn;
}

/** Ask the configured Tor service for the exact address that will be checked and pinned. */
export async function resolveSocksAddress(
  hostname: string,
  proxy: { hostname: string; port: number },
): Promise<string> {
  const { conn, boundAddress } = await socksRequest(
    0xf0,
    hostname,
    0,
    proxy,
    AbortSignal.timeout(15_000),
  );
  conn.close();
  if (!boundAddress) {
    throw Error("Protected resolver returned no literal address.");
  }
  return boundAddress;
}
