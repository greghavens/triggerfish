/**
 * Resolve every component against its open parent. Never follow a model-selected link.
 * @module
 */

import { closeSync, constants, fstatSync, openSync } from "node:fs";
import { attachmentStamp } from "./sandbox/attachment_file.ts";
import { PROTECTED_BASENAMES } from "../core/security/constants.ts";

const privateName =
  /^(?:wallet\.dat|default|profile [0-9]+|browser-profiles|user data|bookmarks(?:\.bak)?|profiles\.ini|prefs\.js|logins\.json|sessionstore.*|network|local storage|session storage|indexeddb|logins? data|cookies?|history|web data|local state|preferences|secure preferences|spine\.md|trigger\.md|triggerfish\.ya?ml|skill-approvals\.db(?:-.*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?)$|(?:credential|password|passwd|private[_-]?key|keychain|keystore|secret)|\.(?:pem|key|pfx|p12|kdbx|ppk|jks|gpg|pkr|skr|db|sqlite[0-9]*)(?:-(?:wal|shm|journal))?$/i;

export function attachmentPath(value: unknown): value is string {
  return typeof value === "string" && value.length <= 768 &&
    value.split("/").every((part) =>
      /^[\p{L}\p{N}_][\p{L}\p{N}\p{M} _.,()@+-]{0,199}$/u.test(part) &&
      !privateName.test(part) &&
      !PROTECTED_BASENAMES.some((item) =>
        part.toLowerCase() === item.toLowerCase()
      )
    );
}

export function pinAttachment(root: string, relative: string) {
  if (Deno.build.os !== "linux" || !attachmentPath(relative)) {
    throw new Error("Unverifiable attachment.");
  }
  const canonical = Deno.realPathSync(root);
  if (!canonical.startsWith("/") || canonical === "/") {
    throw new Error("Invalid workspace.");
  }
  const absolute = canonical + "/" + relative;
  const parts = absolute.slice(1).split("/");
  const directory = constants.O_RDONLY | constants.O_NOFOLLOW |
    constants.O_DIRECTORY;
  let fd = openSync("/", directory);
  try {
    for (let i = 0; i < parts.length; i++) {
      const child = openSync(
        `/proc/self/fd/${fd}/${parts[i]}`,
        i === parts.length - 1
          ? constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
          : directory,
      );
      closeSync(fd);
      fd = child;
    }
    const stamp = attachmentStamp(fstatSync(fd, { bigint: true }));
    if (Deno.realPathSync(`/proc/self/fd/${fd}`) !== absolute) {
      throw new Error("Attachment moved.");
    }
    return { absolute, stamp };
  } finally {
    closeSync(fd);
  }
}
