/** Scope exact, live tool permission requests to an authorized Code checkout. */
import { createHash } from "node:crypto";

export const codeSessionPermissionActions = new Set([
  "session.permission.list",
  "session.permission.get",
  "session.permission.reply",
]);

export async function codeSessionPermissionScope(
  channel: string,
  repository: string,
): Promise<string> {
  if (await Deno.realPath(repository) !== repository) {
    throw Error("The Code checkout changed.");
  }
  const stat = await Deno.lstat(repository);
  if (!stat.isDirectory || stat.dev === null || stat.ino === null) {
    throw Error("The Code checkout identity is unavailable.");
  }
  const digest = createHash("sha256").update(JSON.stringify([
    channel,
    repository,
    stat.dev,
    stat.ino,
  ])).digest("hex");
  return "code:" + digest;
}
