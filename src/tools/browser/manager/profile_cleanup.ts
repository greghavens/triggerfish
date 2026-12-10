/**
 * Erase the one native profile beneath a configured agent directory on Linux.
 * @module
 */

import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  renameSync,
} from "node:fs";
import { resolve } from "@std/path";
import type { StorageProvider } from "../../../core/storage/provider.ts";
const flags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const procPath = (fd: number) => "/proc/self/fd/" + fd;
function mountId(fd: number) {
  const value = /^mnt_id:\s*(\d+)$/m.exec(
    readFileSync("/proc/self/fdinfo/" + fd, "utf8"),
  )?.[1];
  if (!value) throw new Error("Profile mount identity unavailable");
  return value;
}
function sameDirectory(fd: number, path: string) {
  const a = fstatSync(fd, { bigint: true }),
    b = lstatSync(path, { bigint: true });
  return b.isDirectory() && a.ino === b.ino && a.dev === b.dev;
}
function boundDirectory(path: string, parentMount?: string) {
  const fd = openSync(path, flags);
  try {
    const stat = fstatSync(fd);
    if (
      stat.uid !== Deno.uid() || (stat.mode & 0o022) !== 0 ||
      (parentMount && mountId(fd) !== parentMount)
    ) throw new Error("Untrusted browser profile directory");
    return fd;
  } catch (e) {
    closeSync(fd);
    throw e;
  }
}
// Each child directory is traversed by its own descriptor. Replacing a directory
// entry with a symlink can never redirect deletion into the symlink's target.
async function emptyDirectory(
  fd: number,
  mount: string,
  current: () => boolean,
) {
  for await (const entry of Deno.readDir(procPath(fd))) {
    if (!current()) throw new Error("Browser erasure authority changed");
    const name = procPath(fd) + "/" + entry.name;
    if (entry.isDirectory) {
      const child = boundDirectory(name, mount);
      try {
        await emptyDirectory(child, mount, current);
        if (!sameDirectory(child, name)) {
          throw new Error("Browser profile changed during cleanup");
        }
        await Deno.remove(name);
      } finally {
        closeSync(child);
      }
    } else {
      await Deno.remove(name);
    }
  }
  fsyncSync(fd);
}

export const profileEraseKey = (agent: string) =>
  "browser:profile:" + agent + ":erase";

export async function eraseManagedProfile(
  base: string,
  agent: string,
  current: () => boolean,
  storage: StorageProvider,
  authorize: () => Promise<boolean>,
  terminatedPid?: number,
) {
  if (
    Deno.build.os !== "linux" ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(agent)
  ) {
    throw new Error("Secure profile deletion is unavailable");
  }
  const fds: number[] = [];
  const open = (path: string, mount?: string) => {
    const fd = boundDirectory(path, mount);
    fds.push(fd);
    return fd;
  };
  try {
    const root = open(resolve(base)), mount = mountId(root);
    const parent = open(procPath(root) + "/" + agent, mount);
    const profilePath = procPath(parent) + "/profile";
    const key = profileEraseKey(agent);
    const finish = async (intent: string) => {
      fsyncSync(parent);
      if (!await storage.compareAndSet!(key, intent, "complete")) {
        throw new Error("Browser erase intent changed");
      }
    };
    // An older daemon may have created a fresh profile beside a retired one.
    // Finish the recorded inode, then bind and authorize the current one afresh.
    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = await storage.get(key);
      if (!current() || !storage.compareAndSet) {
        throw new Error("Browser erasure unavailable");
      }
      // The durable intent names one parked inode. A retry cannot select a
      // replacement profile merely because it now has the same pathname.
      const pending = previous && previous !== "complete"
        ? JSON.parse(previous)
        : undefined;
      if (
        pending &&
        (!/^[0-9a-f-]{36}$/.test(pending.id) ||
          !/^[0-9]+:[0-9]+$/.test(pending.identity))
      ) throw new Error("Invalid profile erase intent");
      const id = pending?.id ?? crypto.randomUUID();
      const parked = procPath(parent) + "/.retired-" + id;
      const retired = !!pending &&
        !!lstatSync(parked, { throwIfNoEntry: false });
      const path = retired ? parked : profilePath;
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        if (pending) await finish(previous!);
        return;
      }
      const profile = open(path, mount);
      const info = fstatSync(profile, { bigint: true });
      const identity = String(info.dev) + ":" + String(info.ino);
      if (pending && pending.identity !== identity) {
        if (retired) throw new Error("Retired profile was replaced");
        // No parked inode remains. The original was removed before the intent
        // could be acknowledged; the current directory needs a separate intent.
        await finish(previous!);
        continue;
      }
      const intent = JSON.stringify({ id, identity });
      if (!retired) {
        const localState = lstatSync(procPath(profile) + "/Local State", {
          throwIfNoEntry: false,
        });
        if (!localState?.isFile() || localState.uid !== Deno.uid()) {
          throw new Error("Unrecognized managed Chromium profile");
        }
        // Chrome leaves a host-PID symlink after SIGKILL. Refuse foreign,
        // live and unrecognizable locks; checking never sends a host signal.
        const lockPath = procPath(profile) + "/SingletonLock";
        const lock = lstatSync(lockPath, { throwIfNoEntry: false });
        if (lock) {
          if (!lock.isSymbolicLink()) {
            throw new Error("Browser profile is locked");
          }
          const link = readlinkSync(lockPath), prefix = Deno.hostname() + "-";
          const pid = link.slice(prefix.length);
          if (
            !link.startsWith(prefix) || String(terminatedPid) !== pid ||
            !/^[1-9][0-9]{0,9}$/.test(pid) ||
            lstatSync("/proc/" + pid, { throwIfNoEntry: false })
          ) throw new Error("Browser profile is locked");
        }
        if (
          (!pending && !await storage.compareAndSet(key, previous, intent)) ||
          !await authorize() || !current() ||
          !sameDirectory(profile, profilePath)
        ) {
          throw new Error("Browser profile authority changed");
        }
        renameSync(profilePath, parked);
        fsyncSync(parent);
      }
      if (!sameDirectory(profile, parked)) {
        throw new Error("Browser profile identity changed");
      }
      if (!await authorize() || !current()) {
        throw new Error("Browser erasure authority changed");
      }
      await emptyDirectory(profile, mount, current);
      if (!sameDirectory(profile, parked)) {
        throw new Error("Retired profile changed");
      }
      await Deno.remove(parked);
      await finish(intent);
      if (!lstatSync(profilePath, { throwIfNoEntry: false })) return;
    }
    throw new Error("Browser profile changed repeatedly");
  } finally {
    for (const fd of fds.reverse()) closeSync(fd);
  }
}
