/**
 * The restricted filesystem worker reads a single unchanged regular inode.
 * @module
 */

import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { resolveSafePath } from "./worker_paths.ts";

export const attachmentLimit = 2 * 1024 * 1024;
export function attachmentStamp(stat: BigIntStats) {
  if (
    !stat.isFile() || stat.nlink !== 1n || stat.ino === 0n ||
    stat.size > BigInt(attachmentLimit)
  ) {
    throw new Error("Invalid workspace attachment.");
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

export function readPinnedAttachment(
  root: string,
  args: Readonly<Record<string, unknown>>,
) {
  if (
    typeof args.path !== "string" || typeof args.stamp !== "string" ||
    typeof args.budget !== "number" || !Number.isSafeInteger(args.budget) ||
    args.budget < 0 || args.budget > attachmentLimit
  ) throw new Error("Invalid attachment.");
  const path = resolveSafePath(args.path, root);
  if (!path.ok) throw new Error("Invalid attachment.");
  const fd = openSync(
    path.path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (
      attachmentStamp(stat) !== args.stamp || stat.size > BigInt(args.budget)
    ) throw new Error("Attachment changed.");
    const bytes = Buffer.alloc(Number(stat.size));
    for (let used = 0; used < bytes.length;) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) throw new Error("Attachment changed.");
      used += count;
    }
    if (attachmentStamp(fstatSync(fd, { bigint: true })) !== args.stamp) {
      throw new Error("Attachment changed.");
    }
    return bytes.toString("base64");
  } finally {
    closeSync(fd);
  }
}
