import { assert, assertEquals } from "@std/assert";
import { join } from "@std/path";
import { beginCheckoutCommandJournal } from "../../src/gateway/coding_projects.ts";
import {
  projectChangeJournal,
  readProjectSnapshotChanges,
} from "../../src/gateway/project_snapshots.ts";

async function git(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    args: ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args],
    cwd,
    stdout: "null",
    stderr: "null",
  }).output();
  assert(result.success, `git ${args.join(" ")}`);
}

const text = (base64: string | undefined) =>
  base64 === undefined ? undefined : new TextDecoder().decode(Uint8Array.fromBase64(base64));

Deno.test("a live-checkout command journals the files it adds, edits, and deletes for session results", async () => {
  const base = await Deno.realPath(await Deno.makeTempDir());
  const repo = join(base, "repo");
  const snapshots = join(base, "snapshots");
  try {
    await Deno.mkdir(repo);
    await Deno.mkdir(snapshots);
    for (const [name, content] of [["edited.txt", "one\n"], ["kept.txt", "keep\n"], ["deleted.txt", "gone\n"], ["dirty.txt", "base\n"], [".gitignore", "ignored.txt\n"]]) {
      await Deno.writeTextFile(join(repo, name), content);
    }
    await git(repo, "init", "-q");
    await git(repo, "add", ".");
    await git(repo, "commit", "-qm", "fixture");
    await Deno.writeTextFile(join(repo, "dirty.txt"), "edited before the command\n");

    const journal = projectChangeJournal(repo, snapshots);
    const finish = await beginCheckoutCommandJournal(repo, journal);
    await Deno.writeTextFile(join(repo, "edited.txt"), "two\n");
    await Deno.writeTextFile(join(repo, "added.txt"), "new\n");
    await Deno.remove(join(repo, "deleted.txt"));
    await Deno.writeTextFile(join(repo, "ignored.txt"), "build output\n");
    await finish();

    const id = await journal.save();
    assert(id);
    const changes = await readProjectSnapshotChanges(snapshots, id);
    assertEquals(
      changes.map(({ path, before, after }) => ({ path, before: text(before?.content), after: text(after?.content) }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: "added.txt", before: undefined, after: "new\n" },
        { path: "deleted.txt", before: "gone\n", after: undefined },
        { path: "edited.txt", before: "one\n", after: "two\n" },
      ],
    );
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});
