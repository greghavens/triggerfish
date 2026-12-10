/** @module gateway/startup/services/tidepool_proposal_store */

import { createHash } from "node:crypto";
import { join } from "@std/path";
import { isRealPathWithinJail } from "../../../core/security/path_jail.ts";
import { createLogger } from "../../../core/logger/mod.ts";

const log = createLogger("tidepool-proposal-store");

export function tidepoolProposalDigest(source: string): string {
  return createHash("sha256").update(source).digest("hex");
}

/** Save a validated operator draft; existing changes require its exact prior digest. */
export function stageTidepoolProposal(
  baseDir: string,
  folder: "custom-tool-proposals" | "mcp-proposals",
  filename: string,
  source: string,
  expected: string | undefined,
  current: () => boolean,
): string {
  const directory = join(baseDir, folder);
  if (!current() || !/^[a-z\d_-]+\.(?:json|yaml)$/i.test(filename)) {
    throw new Error("Invalid proposal destination.");
  }
  try {
    Deno.mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
  }
  const root = Deno.lstatSync(directory);
  if (
    !root.isDirectory || ((root.mode ?? 0) & 0o022) !== 0 ||
    !isRealPathWithinJail(directory, baseDir)
  ) {
    throw new Error("Proposal directory is unavailable.");
  }
  const path = join(directory, filename);
  const digest = tidepoolProposalDigest(source);
  let prior: string | undefined;
  try {
    const file = Deno.lstatSync(path);
    if (
      !file.isFile || (file.nlink ?? 1) !== 1 ||
      ((file.mode ?? 0) & 0o077) !== 0 || file.size > 32_768
    ) {
      throw new Error("Existing proposal is unavailable.");
    }
    prior = tidepoolProposalDigest(Deno.readTextFileSync(path));
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (digest === prior) return digest;
  if (prior !== expected) {
    throw new Error(
      "The saved proposal changed. Review its current revision before replacing it.",
    );
  }
  const temp = Deno.makeTempFileSync({ dir: directory, prefix: ".draft-" });
  try {
    Deno.writeTextFileSync(temp, source, { mode: 0o600 });
    if (!current()) throw new Error("Owner socket closed.");
    if (prior === undefined) {
      Deno.linkSync(temp, path);
      Deno.removeSync(temp);
    } else {
      const file = Deno.lstatSync(path);
      if (
        !file.isFile || (file.nlink ?? 1) !== 1 ||
        ((file.mode ?? 0) & 0o077) !== 0 || file.size > 32_768 ||
        tidepoolProposalDigest(Deno.readTextFileSync(path)) !== prior
      ) throw new Error("The saved proposal changed.");
      Deno.renameSync(temp, path);
    }
    return digest;
  } finally {
    try {
      Deno.removeSync(temp);
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) {
        log.warn("Could not remove an operator draft temporary file.");
      }
    }
  }
}
