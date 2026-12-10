/** @module exec/netns_seal */

/**
 * Network-namespace seal primitives (runc veth pattern).
 *
 * While Tor egress is active, sealed tool execution runs inside a fresh
 * user+network namespace with no default route: nothing it opens — not even
 * external DNS — can leave the host. The only reachable service is the tool
 * egress proxy on 127.0.0.2, carried over a per-execution veth pair whose
 * host end stays in the gateway netns. Source-side CAP_NET_ADMIN (granted by
 * the systemd unit) is sufficient for the create/move; CAP_DAC_OVERRIDE is
 * needed for the root-owned route_localnet sysctls. When the child exits its
 * namespace dies and both veth ends are deleted automatically.
 */

/** Unique veth ends: the host stays in the gateway netns, the child is moved. */
export interface NetnsSeal {
  readonly host: string;
  readonly child: string;
  readonly hostIp: string;
  readonly childIp: string;
}

let sealSeq = Math.floor(Math.random() * 0xffffff);

/** Run an `ip` command, returning its exit status. */
export async function runIp(args: string[]): Promise<boolean> {
  try {
    const output = await new Deno.Command("ip", {
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
    return output.code === 0;
  } catch {
    return false;
  }
}

let sealCheck: Promise<boolean> | null = null;

/**
 * Cached probe: can the gateway create veth pairs in its own netns?
 * Requires ambient CAP_NET_ADMIN (granted by the systemd unit).
 */
export function netnsSealAvailable(): Promise<boolean> {
  sealCheck ??= (async () => {
    const dev = `tfprobe${Deno.pid % 100000}`;
    const created = await runIp([
      "link",
      "add",
      dev,
      "type",
      "veth",
      "peer",
      "name",
      `${dev}p`,
    ]);
    if (!created) return false;
    await runIp(["link", "del", `${dev}p`]);
    return true;
  })();
  return sealCheck;
}

/** Create a uniquely-named /30 veth pair inside the gateway netns. */
export async function createNetnsSeal(): Promise<NetnsSeal | null> {
  // The interface name identifies the /30. The kernel's exclusive link
  // creation also reserves the subnet across concurrent gateway processes.
  const n = ++sealSeq & 0x3fffff;
  const host = `tfv${n}`;
  const child = `tfp${n}`;
  const network = n * 4;
  const prefix = `10.${(network >> 16) & 255}.${(network >> 8) & 255}.`;
  const hostIp = prefix + ((network & 255) + 1);
  const childIp = prefix + ((network & 255) + 2);
  const created = await runIp([
    "link",
    "add",
    host,
    "type",
    "veth",
    "peer",
    "name",
    child,
  ]);
  if (!created) return null;
  if (
    !await runIp(["addr", "add", `${hostIp}/30`, "dev", host]) ||
    !await runIp(["link", "set", host, "up"])
  ) {
    await deleteNetnsSeal(host);
    return null;
  }
  // Accept loopback destinations (127.0.0.2) arriving on the veth and the
  // loopback-sourced replies leaving it; without this the kernel drops both
  // as martians. The sysctl file is root-owned 0644, so this needs
  // CAP_DAC_OVERRIDE (granted by the systemd unit); a failure here only
  // breaks proxy reachability.
  try {
    await Deno.writeTextFile(
      `/proc/sys/net/ipv4/conf/${host}/route_localnet`,
      "1",
    );
  } catch {
    // Best-effort.
  }
  return { host, child, hostIp, childIp };
}

/** Move the child end of a seal into the target process's network namespace. */
export async function moveNetnsSealIntoNamespace(
  seal: NetnsSeal,
  pid: number,
): Promise<boolean> {
  return await runIp([
    "link",
    "set",
    seal.child,
    "netns",
    `/proc/${pid}/ns/net`,
  ]);
}

/** Delete the host end of a seal (removes the peer too, if still attached). */
export async function deleteNetnsSeal(host: string): Promise<void> {
  await runIp(["link", "del", host]);
}

/**
 * Configure a moved seal inside the target netns via nsenter. A moved veth
 * arrives DOWN with no address, no routes and route_localnet reset, so the
 * whole device setup happens here: loopback (best-effort), the veth with the
 * child address, route_localnet for the loopback-sourced replies, and the
 * /32 route to the tool egress proxy on 127.0.0.2. nsenter's setns into a
 * child-userns netns needs only CAP_NET_ADMIN; the sysctl write needs DAC
 * rights (CAP_DAC_OVERRIDE).
 */
export async function configureNetnsSeal(
  seal: NetnsSeal,
  pid: number,
): Promise<boolean> {
  const script = [
    "ip link set lo up 2>/dev/null;",
    "ip addr add 127.0.0.1/8 dev lo 2>/dev/null;",
    `ip link set ${seal.child} up &&`,
    `ip addr add ${seal.childIp}/30 dev ${seal.child} &&`,
    `echo 1 > /proc/sys/net/ipv4/conf/${seal.child}/route_localnet &&`,
    `ip route add 127.0.0.2/32 via ${seal.hostIp}`,
  ].join(" ");
  try {
    const output = await new Deno.Command("nsenter", {
      args: ["--net", `/proc/${pid}/ns/net`, "/bin/sh", "-c", script],
      stdout: "piped",
      stderr: "piped",
    }).output();
    return output.code === 0;
  } catch {
    return false;
  }
}
