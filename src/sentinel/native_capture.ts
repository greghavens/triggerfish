/**
 * Retain metadata for approved Triggerfish web fetches in a private case feed.
 * @module
 */

import { dirname } from "@std/path";
import { readSentinelChatSnapshot } from "./chat_mode.ts";
import { loadSentinelGraph } from "./graph.ts";
import {
  assertOperatorSourceDirectoryInfo,
  assertOperatorSourceSnapshotInfo,
} from "./source_snapshot_lock.ts";
import { importSentinelHar } from "./har.ts";
import { mergeSentinelSnapshots } from "./merge.ts";
import { publishSentinelInput } from "./published_input.ts";

export function sentinelCaptureOrigins(value: unknown): ReadonlySet<string> {
  if (value === undefined) return new Set();
  if (!Array.isArray(value) || value.length > 128) {
    throw new Error(
      "sentinel.capture_origins must list up to 128 exact HTTP origins",
    );
  }
  return new Set(value.map((item: unknown) => {
    const url = typeof item === "string" ? URL.parse(item) : null;
    if (
      !url || !["https:", "http:"].includes(url.protocol) || item !== url.origin
    ) {
      throw new Error(
        "sentinel.capture_origins entries must be canonical HTTP origins",
      );
    }
    return url.origin;
  }));
}

function nativeObservation(origin: string, status: number, timestamp: string) {
  const { snapshot, observations } = importSentinelHar({
    log: {
      version: "1.2",
      entries: [{
        startedDateTime: timestamp,
        request: { url: origin, method: "GET" },
        response: { status },
      }],
    },
  }, "triggerfish-web-fetch");
  const observed = observations[0];
  if (!observed?.startedAt) return;
  return {
    id: observed.evidenceId,
    timestamp: observed.startedAt,
    origin: observed.origin,
    snapshot,
  };
}

/** Restore only canonical metadata produced by this collector, including older HAR-labelled entries. */
async function readWindow(
  path: string,
  permitsOrigin: (origin: string) => boolean,
) {
  const window = new Map<
    string,
    NonNullable<ReturnType<typeof nativeObservation>>
  >();
  try {
    assertOperatorSourceSnapshotInfo(await Deno.lstat(path), path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return window;
    throw error;
  }
  const snapshot = loadSentinelGraph(await readSentinelChatSnapshot(path))
    .snapshot();
  for (const node of snapshot.nodes) {
    if (node.kind !== "evidence") continue;
    const fields = /^HAR GET (https?:\/\/[^\s]+) \(HTTP ([0-9]{3})\) at (\S+)$/
      .exec(node.label);
    if (!fields || !permitsOrigin(fields[1])) continue;
    const sample = nativeObservation(fields[1], Number(fields[2]), fields[3]);
    if (sample && sample.id === node.id && sample.origin === fields[1]) {
      window.set(sample.id, sample);
    }
  }
  return window;
}

export async function publishSentinelWebCapture(
  path: string,
  origin: string,
  status: number,
  timestamp: string,
  isCurrent?: () => boolean,
  permitsOrigin: (origin: string) => boolean = () => true,
): Promise<void> {
  const sample = nativeObservation(origin, status, timestamp);
  if (!sample || !permitsOrigin(sample.origin) || (isCurrent && !isCurrent())) {
    return;
  }
  const directory = dirname(path);
  await Deno.mkdir(directory, { mode: 0o700, recursive: true });
  assertOperatorSourceDirectoryInfo(await Deno.lstat(directory), directory);
  using lock = await Deno.open(path + ".lock", {
    create: true,
    write: true,
    mode: 0o600,
  });
  assertOperatorSourceSnapshotInfo(await Deno.lstat(path + ".lock"), path + ".lock");
  const deadline = performance.now() + 5_000;
  while (!await lock.tryLock(true)) {
    if (performance.now() >= deadline || (isCurrent && !isCurrent())) {
      throw new Error("The native capture publication lock is unavailable.");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const window = await readWindow(path, permitsOrigin);
  window.set(sample.id, sample);
  const recent = [...window.values()].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp) || a.id.localeCompare(b.id)
  ).slice(-100);
  await publishSentinelInput(
    path,
    mergeSentinelSnapshots(recent.map((row) => row.snapshot)),
    isCurrent,
  );
}
