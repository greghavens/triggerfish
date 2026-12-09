import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { join } from "@std/path";
import { transcribeAttachment } from "../../src/core/image/local_documents.ts";
import {
  createMemoryJail,
  scopedMemoryJail,
} from "../../src/exec/memory_jail.ts";
import { createJailFilesystemSandbox } from "../../src/exec/sandbox/jail_filesystem.ts";
import { createExecTools } from "../../src/exec/tools.ts";
import { createWorkspace } from "../../src/exec/workspace.ts";

Deno.test("jail exports exact bytes and releases only the acknowledged revision", () => {
  const root = createMemoryJail({ maxBytes: 8 });
  const jail = scopedMemoryJail(root, "public");
  const snapshot = jail.snapshot();
  assert(
    jail.commit({
      ...snapshot,
      files: [{ path: "bin", data: new Uint8Array([0, 255]), mode: 0o600 }],
    }).ok,
  );
  const old = root.exportEntry("public/bin");
  assert(old.ok);
  assertEquals([...old.value.bytes], [0, 255]);
  old.value.bytes[1] = 5;
  const current = root.exportEntry("public/bin");
  assert(current.ok);
  assertEquals([...current.value.bytes], [0, 255]);
  assert(jail.write("bin", "new").ok);
  assert(!root.releaseExport("public/bin", old.value.version));
  const latest = root.exportEntry("public/bin");
  assert(latest.ok && root.releaseExport("public/bin", latest.value.version));
  assertEquals(root.bytes, 0);
});

Deno.test("command workspace commits preserve other partitions and reject stale or oversized results atomically", () => {
  const root = createMemoryJail({ maxBytes: 9 });
  const low = scopedMemoryJail(root, "public");
  const high = scopedMemoryJail(root, "restricted");
  assert(high.write("same", "secret").ok);
  assert(low.write("same", "ok").ok);
  const snapshot = low.snapshot();
  assertEquals(snapshot.files.map((f) => f.path), ["same"]);
  assert(
    !low.commit({
      ...snapshot,
      files: [{ path: "excess", mode: 0o600, data: new Uint8Array(4) }],
    }).ok,
  );
  assert(low.write("same", "new").ok);
  assert(!low.commit(snapshot).ok);
  assertEquals(low.read("same"), { ok: true, value: "new" });
  assertEquals(high.read("same"), { ok: true, value: "secret" });
});

Deno.test("jailed file tools list, glob and search the bytes written from the same classification", async () => {
  const root = createMemoryJail();
  const jail = scopedMemoryJail(root, "internal");
  const workspace = join(Deno.cwd(), "example");
  const sandbox = createJailFilesystemSandbox(jail, undefined, () => workspace);
  const run = async (
    op: Parameters<typeof sandbox.request>[0]["op"],
    args: Record<string, unknown>,
  ) => await sandbox.request({ id: "t", op, args });
  assert(
    (await run("write", {
      path: join(workspace, "reports", "memo.txt"),
      content: "sample\nline",
    })).ok,
  );
  assertEquals((await run("list", { path: "." })).result, "reports/");
  assertEquals(
    (await run("list", { path: "reports" })).result,
    "reports/memo.txt",
  );
  const glob = await run("glob", { path: ".", pattern: "**/*.txt" });
  assert(glob.ok);
  assertEquals(JSON.parse(glob.result!)[0].path, "reports/memo.txt");
  assertEquals(
    (await run("search", {
      path: ".",
      pattern: "*.txt",
      enumerate_names: true,
    })).result,
    '["reports/memo.txt"]',
  );
  assertStringIncludes(
    (await run("search", {
      path: join(workspace, "reports", "memo.txt"),
      pattern: "sample",
      output_mode: "content",
      content_search: true,
    })).result!,
    "reports/memo.txt:1:sample",
  );
  assert(
    !(await run("search", {
      path: ".",
      pattern: "sample",
      content_search: true,
      guard_directory: true,
    })).ok,
  );
  assert(!(await run("write", { path: "../outside", content: "no" })).ok);
  assertEquals(root.list().map((f) => f.path), ["internal/reports/memo.txt"]);
});

Deno.test("jailed shell shares ordinary files across commands, or fails closed without a supported sandbox", async () => {
  const temp = await Deno.makeTempDir();
  try {
    const ws = await createWorkspace({ agentId: "jailed", basePath: temp });
    const jail = createMemoryJail();
    assert(jail.write("note.txt", "in memory").ok);
    const exec = createExecTools(ws, {
      jail,
      jailed: true,
      cwdOverride: ws.publicPath,
      restrictCommandPaths: true,
    });
    const first = await exec.runCommand(
      "mkdir -p next && cp note.txt next/copy.txt",
    );
    await assertRejects(
      () => Deno.stat(join(ws.publicPath, "next", "copy.txt")),
      Deno.errors.NotFound,
    );
    if (!first.ok) {
      // If the kernel or the required runtime is unavailable, no host fallback.
      const supported = Deno.build.os === "linux" &&
        await new Deno.Command("/usr/bin/bwrap", {
          args: [
            "--unshare-user",
            "--disable-userns",
            "--unshare-pid",
            "--ro-bind",
            "/",
            "/",
            "--",
            "/usr/bin/python3",
            "-I",
            "-c",
            "pass",
          ],
          stdout: "null",
          stderr: "null",
        }).output().then((result) => result.success, () => false);
      assert(!supported, first.error);
      assertStringIncludes(first.error.toLowerCase(), "jail");
      assert(!jail.has("next/copy.txt"));
      return;
    }
    assertEquals(first.value.exitCode, 0);
    assertEquals(jail.read("next/copy.txt"), { ok: true, value: "in memory" });
    const second = await exec.runCommand("cat copy.txt", "next");
    assert(second.ok);
    assertEquals(second.value.stdout, "in memory");
    const rejected = await exec.runCommand(
      "echo changed > note.txt; mkfifo pipe; echo progress; echo warning >&2; exit 7",
    );
    assert(rejected.ok);
    assertEquals(rejected.value.exitCode, 7);
    assertEquals(rejected.value.stdout, "progress\n");
    assertEquals(rejected.value.stderr, "warning\n");
    assertStringIncludes(rejected.value.workspaceError!, "ordinary files");
    assertEquals(jail.read("note.txt"), { ok: true, value: "in memory" });
  } finally {
    await Deno.remove(temp, { recursive: true });
  }
});

Deno.test({
  name:
    "audio transcription delivers bytes on stdin without creating an attachment temp file",
  ignore: Deno.build.os === "windows",
  async fn() {
    const temp = await Deno.makeTempDir();
    const oldData = Deno.env.get("TRIGGERFISH_DATA_DIR");
    const oldTmp = Deno.env.get("TMPDIR");
    try {
      const bin = join(temp, "voice", "bin");
      await Deno.mkdir(bin, { recursive: true });
      await Deno.writeTextFile(join(bin, "python"), "#!/bin/sh\ncat\n", {
        mode: 0o700,
      });
      Deno.env.set("TRIGGERFISH_DATA_DIR", temp);
      // Any attempted temporary recording write would fail.
      Deno.env.set("TMPDIR", join(temp, "missing"));
      assertEquals(
        await transcribeAttachment({
          type: "file",
          name: "clip.wav",
          data: new TextEncoder().encode("sample audio").toBase64(),
        }),
        "sample audio",
      );
    } finally {
      if (oldTmp === undefined) Deno.env.delete("TMPDIR");
      else Deno.env.set("TMPDIR", oldTmp);
      if (oldData === undefined) Deno.env.delete("TRIGGERFISH_DATA_DIR");
      else Deno.env.set("TRIGGERFISH_DATA_DIR", oldData);
      await Deno.remove(temp, { recursive: true });
    }
  },
});

Deno.test("stale and over-quota command transactions report rollback with the original result", async () => {
  const { collectJailOutput } = await import("../../src/exec/jail_command.ts");
  const jail = createMemoryJail({ maxBytes: 4 });
  assert(jail.write("kept", "ok").ok);
  const output: Deno.CommandOutput = {
    success: true, code: 0, signal: null, stderr: new Uint8Array(),
    stdout: new TextEncoder().encode(JSON.stringify({
      stdout: btoa("hello"), stderr: btoa("warning"), code: 4,
      files: [{ path: "replacement", mode: 0o600, data: btoa("12345") }], directories: [],
    })),
  };
  for (const revision of [0, jail.snapshot().revision]) {
    const result = collectJailOutput(output, revision, jail, 0);
    assert(result.workspaceError);
    assertEquals([result.stdout, result.stderr, result.exitCode], ["hello", "warning", 4]);
    assertEquals(jail.read("kept"), { ok: true, value: "ok" });
    assert(!jail.has("replacement"));
  }
});
