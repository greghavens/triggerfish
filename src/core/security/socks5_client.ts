/** SOCKSv5 client CONNECT for literal-address upstreams (e.g. a local tor). */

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

/** Perform a SOCKSv5 CONNECT and return the established tunnel. */
export async function socks5Connect(
  address: string,
  port: number,
  proxy: { readonly hostname: string; readonly port: number },
  signal?: AbortSignal,
): Promise<Deno.TcpConn> {
  const conn = await Deno.connect(
    { hostname: proxy.hostname, port: proxy.port, signal },
  );
  try {
    // Greeting: no authentication.
    await writeEgressFrame(conn, new Uint8Array([5, 1, 0]));
    const greeting = await readExact(conn, 2);
    if (greeting[0] !== 5) {
      throw new Error("SOCKSv5 greeting rejected");
    }
    const target = encodeSocksAddress(address);
    if (!target) throw new Error(`Cannot encode SOCKS target: ${address}`);
    // CONNECT with the approved target: literal IPs skip DNS entirely,
    // domain names (e.g. .onion) are resolved by the upstream proxy.
    await writeEgressFrame(
      conn,
      new Uint8Array([
        5,
        1,
        0,
        ...target,
        (port >> 8) & 0xff,
        port & 0xff,
      ]),
    );
    const header = await readExact(conn, 4);
    if (header[1] !== 0) {
      throw new Error(`SOCKSv5 CONNECT failed with code ${header[1]}`);
    }
    // Drain the bound-address field so the stream starts aligned.
    let remaining = 0;
    if (header[3] === 1) remaining = 4;
    else if (header[3] === 3) {
      const length = await readExact(conn, 1);
      remaining = length[0];
    } else if (header[3] === 4) remaining = 16;
    else throw new Error(`Unknown SOCKSv5 ATYPE ${header[3]}`);
    await readExact(conn, 2); // bound port
    if (remaining > 0) {
      const drain = new Uint8Array(remaining);
      let offset = 0;
      while (offset < remaining) {
        const count = await conn.read(drain.subarray(offset));
        if (count === null) break;
        offset += count;
      }
    }
    return conn;
  } catch (err) {
    try {
      conn.close();
    } catch { /* connection already closed */ }
    throw err;
  }
}
