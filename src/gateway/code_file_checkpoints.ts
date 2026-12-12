/** Private Git commits for the edits made by one Code conversation. */
import { join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";
import { sameFileVersion } from "./project_file_versions.ts";
import type { SnapshotChange } from "./project_snapshots.ts";

interface Edit {
  readonly turnId: string;
  readonly anchorMessageId: string;
  readonly changes: readonly SnapshotChange[];
}

export interface CodeFileCheckpoint extends Edit {
  readonly id: string;
}

const ref = "refs/heads/edits";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function git(directory: string, args: string[], input?: Uint8Array) {
  const child = new Deno.Command("git", {
    args: ["-c", "core.hooksPath=/dev/null", ...args],
    cwd: directory,
    clearEnv: true,
    env: {
      ...Object.fromEntries(
        ["PATH", "SystemRoot", "WINDIR", "TMPDIR", "TEMP"].flatMap((key) => {
          const value = Deno.env.get(key);
          return value ? [[key, value]] : [];
        }),
      ),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
      GIT_AUTHOR_NAME: "Triggerfish",
      GIT_COMMITTER_NAME: "Triggerfish",
      GIT_AUTHOR_EMAIL: "file-rewind@localhost",
      GIT_COMMITTER_EMAIL: "file-rewind@localhost",
    },
    stdin: input ? "piped" : "null",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const output = child.output();
  if (input) {
    const writer = child.stdin.getWriter();
    try {
      await writer.write(input);
    } finally {
      await writer.close();
    }
  }
  const result = await output;
  if (!result.success) {
    throw Error("Git could not access the File Rewind checkpoints.");
  }
  return result.stdout;
}

export function codeFileCheckpoints(snapshotDir: string, session: string) {
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(session)) {
    throw Error("Invalid Code session.");
  }
  const directory = join(snapshotDir, "file-rewind", session + ".git");
  const lock = "file-rewind-git:" + directory;
  const command = async (args: string[], text?: string) =>
    decoder.decode(
      await git(
        directory,
        args,
        text === undefined ? undefined : encoder.encode(text),
      ),
    ).trim();

  async function exists() {
    try {
      if (await Deno.realPath(directory) !== directory) {
        throw Error("Invalid checkpoint directory.");
      }
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  }

  async function head() {
    // for-each-ref succeeds with empty output before the first edit.
    return await command(["for-each-ref", "--format=%(objectname)", ref]);
  }

  async function record(
    turnId: string,
    anchorMessageId: string,
    changes: readonly SnapshotChange[],
  ) {
    if (
      !turnId || !anchorMessageId ||
      changes.some((change) => !isCodingPath(change.path))
    ) {
      throw Error("Invalid File Rewind checkpoint.");
    }
    const edits = changes.filter((change) =>
      !sameFileVersion(change.before, change.after)
    );
    if (!edits.length) return;
    return await navigator.locks.request(lock, async () => {
      if (!await exists()) {
        await Deno.mkdir(directory, { recursive: true, mode: 0o700 });
        if (!await exists()) throw Error("Invalid checkpoint directory.");
      }
      // Initializing an existing bare repo is safe, including after an interrupted first edit.
      try {
        await Deno.stat(join(directory, "HEAD"));
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
        await command(["init", "--bare", "--template=", "."]);
      }
      const parent = await head();
      // The manifest keeps both versions and their permission bits, including additions and deletions.
      // Git deduplicates immutable objects; only the final ref update publishes the edit.
      const blob = await command(
        ["hash-object", "-w", "--stdin"],
        JSON.stringify({ turnId, anchorMessageId, changes: edits }),
      );
      const tree = await command(
        ["mktree"],
        "100644 blob " + blob + "\tedit.json\n",
      );
      if (parent && await command(["rev-parse", parent + "^{tree}"]) === tree) {
        return parent;
      }
      const commit = await command([
        "commit-tree",
        tree,
        ...(parent ? ["-p", parent] : []),
        "-m",
        "File edit",
      ]);
      await command([
        "update-ref",
        ref,
        commit,
        parent || "0".repeat(commit.length),
      ]);
      return commit;
    });
  }

  async function list(): Promise<CodeFileCheckpoint[]> {
    return await navigator.locks.request(lock, async () => {
      if (!await exists()) return [];
      const latest = await head();
      if (!latest) return [];
      const ids = (await command(["rev-list", "--reverse", latest])).split(
        "\n",
      );
      const batch = await git(
        directory,
        ["cat-file", "--batch"],
        encoder.encode(ids.map((id) => id + ":edit.json\n").join("")),
      );
      let offset = 0;
      return ids.map((id) => {
        const end = batch.indexOf(10, offset);
        const header = end >= offset &&
          /^\w+ blob (\d+)$/.exec(decoder.decode(batch.subarray(offset, end)));
        if (!header) throw Error("Unreadable File Rewind checkpoint.");
        const length = Number(header[1]);
        offset = end + 1 + length;
        if (batch[offset++] !== 10) {
          throw Error("Incomplete File Rewind checkpoint.");
        }
        const edit: Edit = JSON.parse(
          decoder.decode(batch.subarray(end + 1, end + 1 + length)),
        );
        if (
          !Array.isArray(edit.changes) ||
          !edit.changes.every((change) => isCodingPath(change.path))
        ) {
          throw Error("Invalid File Rewind checkpoint.");
        }
        return { ...edit, id };
      });
    });
  }

  async function copyPrefix(
    destination: { record: typeof record },
    mapping: ReadonlyMap<string, string>,
    include: (checkpoint: CodeFileCheckpoint) => boolean,
  ) {
    for (const edit of await list()) {
      const anchor = mapping.get(edit.anchorMessageId);
      if (anchor && include(edit)) {
        await destination.record(edit.turnId, anchor, edit.changes);
      }
    }
  }

  async function clear() {
    await navigator.locks.request(lock, async () => {
      if (await exists()) await Deno.remove(directory, { recursive: true });
    });
  }
  return { record, list, copyPrefix, clear };
}
