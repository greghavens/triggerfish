import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { createMemoryStorage } from "../../src/core/storage/memory.ts";
import { createMessageStore } from "../../src/core/conversation/mod.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import type { ChatEvent } from "../../src/core/types/chat_event.ts";
import { createSession } from "../../src/core/types/session.ts";
import type { ChannelId, UserId } from "../../src/core/types/session.ts";
import { createCodingProjects } from "../../src/gateway/coding_projects.ts";
import { projectFormattedInput } from "../../src/gateway/project_format.ts";
import type { OrchestratorFactory } from "../../src/scheduler/service_types.ts";

async function git(cwd: string, ...args: string[]) {
  const result = await new Deno.Command("git", {
    cwd,
    args: [
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    stdout: "null",
    stderr: "piped",
  }).output();
  assert(result.success, new TextDecoder().decode(result.stderr));
}

Deno.test("authenticated project sessions isolate worktrees, instructions, usage, and undo", async () => {
  const base = await Deno.realPath(await Deno.makeTempDir());
  const source = join(base, "source");
  const storage = createMemoryStorage();
  const messages = createMessageStore(storage);
  let builds = 0;
  let stopAfterEdit: AbortController | undefined;
  let pauseAfterEdit: (() => Promise<void>) | undefined;
  const factory: OrchestratorFactory = {
    async create(channel, options) {
      const key = "session-id:" + channel;
      const runtime = createSession({
        userId: "owner" as UserId,
        channelId: channel as ChannelId,
      });
      const existing = await storage.get(key);
      const session = existing
        ? { ...runtime, id: JSON.parse(existing).id }
        : runtime;
      await storage.set(
        key,
        JSON.stringify({ id: session.id, createdAt: runtime.createdAt }),
      );
      const coding = options?.codingTurn;
      assert(coding);
      assertStringIncludes(
        options.systemPromptSections?.join("\n") ?? "",
        "Root guidance",
      );
      assertStringIncludes(
        options.systemPromptSections?.join("\n") ?? "",
        "Scoped guidance",
      );
      return {
        session,
        getSessionTaint: () => "INTERNAL",
        toolExecutor: () => Promise.resolve(""),
        orchestrator: {
          async executeAgentTurn({ message }) {
            await messages.append({
              role: "user",
              content: String(message),
              classification: coding.classification,
              session_id: String(session.id),
            });
            if (coding.mode === "build") {
              await coding.beforeFileEdit?.("src/example.ts");
              await Deno.writeTextFile(
                join(coding.repository, "src/example.ts"),
                `export const value = ${++builds};\n`,
              );
            }
            if (message === "fail after editing") throw new Error("private fixture detail");
            if (message === "stop after editing") stopAfterEdit?.abort();
            if (message === "pause after editing") await pauseAfterEdit?.();
            return {
              ok: true,
              value: {
                response: String(message),
                tokenUsage: {
                  inputTokens: 3,
                  outputTokens: 2,
                  reasoningTokens: 1,
                },
              },
            };
          },
        } as Awaited<ReturnType<OrchestratorFactory["create"]>>["orchestrator"],
      };
    },
  };
  try {
    await Deno.mkdir(join(source, "src"), { recursive: true });
    await Deno.writeTextFile(join(source, "AGENTS.md"), "Root guidance");
    await Deno.writeTextFile(
      join(source, "src", "AGENTS.md"),
      "Scoped guidance",
    );
    await Deno.writeTextFile(
      join(source, "src", "example.ts"),
      "export const value = 0;\n",
    );
    await Deno.writeTextFile(
      join(source, "command.json"),
      `{"prompt":"Set to \${value}","arguments":{"value":"number"}}`,
    );
    await git(source, "init", "-q");
    await git(source, "add", ".");
    await git(source, "commit", "-qm", "fixture");
    const project = createCodingProjects(
      base,
      {
        fixture: {
          repository: source,
          classification: "INTERNAL",
          commands: { set: "command.json" },
        },
      },
      factory,
      createProviderRegistry(),
      storage,
    );
    const endpoint = {};
    const request = async (
      action: string,
      options: Record<string, unknown> = {},
      authenticated = true,
      signal?: AbortSignal,
      connected: () => boolean = () => true,
    ) => {
      const events: ChatEvent[] = [];
      await withChatSocket(
        endpoint,
        authenticated,
        connected,
        () =>
          project(
            { project: "fixture", action, ...options },
            (event) => events.push(event),
            signal,
          ),
        endpoint,
      );
      return events;
    };
    assertEquals(await request("list", {}, false), []);
    assertEquals((await request("prepare")).at(-1)?.type, "coding_result");
    assertEquals(
      (await request("prepare", { worktree: "second" })).at(-1)?.type,
      "coding_result",
    );
    const turn = (await request("command", {
      command: "set",
      arguments: { value: 4 },
      directory: "src",
    })).at(-1);
    assert(turn?.type === "coding_result" && turn.snapshot && turn.session);
    assertEquals(turn.text, "Set to 4");
    assertEquals(turn.usage?.reasoningTokens, 1);
    const file = join(
      base,
      "coding-projects",
      "fixture",
      "main",
      "internal",
      "repo",
      "src",
      "example.ts",
    );
    const history = (await request("history", { session: turn.session })).at(
      -1,
    );
    assert(history?.type === "coding_result");
    assertStringIncludes(history.text, "Set to 4");
    const usage = (await request("usage", { session: turn.session })).at(-1);
    assert(usage?.type === "coding_result");
    assertEquals(
      JSON.parse(usage.text).sessions[0].turns[0].reasoningTokens,
      1,
    );
    assertEquals(
      (await request("run", {
        worktree: "second",
        session: turn.session,
        directory: "src",
        prompt: "unavailable",
      })).at(-1)?.type,
      "error",
    );

    const preview = (await request("undo", { snapshot: turn.snapshot })).at(-1);
    assert(preview?.type === "coding_result");
    assertEquals(JSON.parse(preview.text).files[0].action, "replace");
    const undo =
      (await request("undo", { snapshot: turn.snapshot, apply: true })).at(-1);
    assert(undo?.type === "coding_result");
    assertEquals(JSON.parse(undo.text).applied, true);
    assertEquals(await Deno.readTextFile(file), "export const value = 0;\n");
    const redo =
      (await request("redo", { snapshot: turn.snapshot, apply: true })).at(-1);
    assert(redo?.type === "coding_result");
    assertEquals(JSON.parse(redo.text).applied, true);
    await Deno.writeTextFile(file, "export const value = 99;\n");
    const conflict =
      (await request("undo", { snapshot: turn.snapshot, apply: true })).at(-1);
    assert(conflict?.type === "coding_result");
    assertEquals(JSON.parse(conflict.text).files[0].action, "conflict");
    assertEquals(await Deno.readTextFile(file), "export const value = 99;\n");
    assertEquals(
      await Deno.readTextFile(join(source, "src", "example.ts")),
      "export const value = 0;\n",
    );
    const queued = (await request("command", {
      command: "set",
      arguments: { value: 20 },
      background: true,
      mode: "plan",
      directory: "src",
    })).at(-1);
    assert(queued?.type === "coding_result");
    const id = JSON.parse(queued.text).job;
    let finished = false;
    for (let attempt = 0; attempt < 30; attempt++) {
      const status = (await request("jobs")).at(-1);
      assert(status?.type === "coding_result");
      const job = JSON.parse(status.text).jobs.find((item: { id: string }) =>
        item.id === id
      );
      if (job?.status === "finished") {
        assertEquals(job.result.text, "Set to 20");
        finished = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert(finished);
    const patch = (await request("patch", {
      apply: true,
      files: [{ path: "src/example.ts", old_text: "99", new_text: "100" }, {
        path: "src/AGENTS.md",
        old_text: "Scoped",
        new_text: "Nested",
      }],
    })).at(-1);
    assert(patch?.type === "coding_result" && patch.snapshot);
    assertEquals(JSON.parse(patch.text).applied, true);
    assertEquals(await Deno.readTextFile(file), "export const value = 100;\n");
    const rejected = (await request("import", {
      transcript: {
        version: 1,
        entries: [{
          role: "user",
          classification: "RESTRICTED",
          content: "fixture",
        }],
      },
    })).at(-1);
    assertEquals(rejected?.type, "error");
    assertEquals(
      (await request("remove", { worktree: "second" })).at(-1)?.type,
      "coding_result",
    );
    const reverted = (await request("undo", {
      snapshot: patch.snapshot,
      apply: true,
    })).at(-1);
    assert(reverted?.type === "coding_result");
    assertEquals(JSON.parse(reverted.text).applied, true);
    const failed = (await request("run", {
      prompt: "fail after editing",
      directory: "src",
    })).at(-1);
    assert(failed?.type === "coding_result" && failed.snapshot);
    assertEquals(failed.outcome, "failed");
    assert(!failed.text.includes("private fixture detail"));

    stopAfterEdit = new AbortController();
    const stopped = (await request("run", {
      prompt: "stop after editing",
      directory: "src",
    }, true, stopAfterEdit.signal)).at(-1);
    assert(stopped?.type === "coding_result" && stopped.snapshot);
    assertEquals(stopped.outcome, "stopped");
    const session = stopped.session;
    assert(session);
    const readReceipt = async () => {
      const response = (await request("history", { session })).at(-1);
      assert(response?.type === "coding_result");
      return JSON.parse(response.text).lastTurn;
    };
    assertEquals(await readReceipt(), { outcome: "stopped", snapshot: stopped.snapshot });

    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    pauseAfterEdit = () => {
      paused.resolve();
      return release.promise;
    };
    const pending = request("run", {
      session,
      prompt: "pause after editing",
      directory: "src",
    });
    try {
      await Promise.race([
        paused.promise,
        pending.then(() => Promise.reject(new Error("Expected a live coding turn"))),
      ]);
      assertEquals(await readReceipt(), { outcome: "running" });
      const concurrent = (await request("patch", { files: [] })).at(-1);
      assert(concurrent?.type === "error" && concurrent.message.includes("busy"));
    } finally {
      release.resolve();
      await pending;
    }
    const completed = (await pending).at(-1);
    assert(completed?.type === "coding_result" && completed.snapshot);
    assertEquals(await readReceipt(), { outcome: "completed", snapshot: completed.snapshot });
    await storage.set("coding-last-turn:coding:fixture:main:INTERNAL:" + session,
      JSON.stringify({ outcome: "running" }));
    assertEquals(await readReceipt(), { outcome: "interrupted" });

    let connected = true;
    pauseAfterEdit = () => {
      connected = false;
      return Promise.resolve();
    };
    const disconnected = await request("run", {
      session,
      prompt: "pause after editing",
      directory: "src",
    }, true, undefined, () => connected);
    assert(!disconnected.some(({ type }) => type === "coding_result"));
    const receipt = await readReceipt();
    assertEquals(receipt.outcome, "interrupted");
    assert(typeof receipt.snapshot === "string");

    assertEquals(
      (await request("steer", { session: stopped.session, prompt: "unavailable" })).at(-1)?.type,
      "coding_steer_rejected",
    );
  } finally {
    await Deno.remove(base, { recursive: true });
  }
});

Deno.test("project formatting preserves the old file as the edit precondition", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  try {
    const before = "const fixture = { test: 1 };\n";
    await Deno.writeTextFile(join(root, "fixture.ts"), before);
    const prepared = await projectFormattedInput(
      root,
      "fixture.ts",
      "edit_file",
      {
        path: "repo/fixture.ts",
        old_text: "test: 1",
        new_text: "test:2,newField:3",
      },
    );
    assertEquals(prepared, {
      path: "repo/fixture.ts",
      old_text: before,
      new_text: "const fixture = { test: 2, newField: 3 };\n",
    });
    assertEquals(await Deno.readTextFile(join(root, "fixture.ts")), before);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("native transcripts can fork beyond export-import limits and failed imports purge their private rows", async () => {
  const { handleProjectTranscript } = await import("../../src/gateway/project_transcripts.ts");
  const { assertRejects } = await import("@std/assert");
  const storage = createMemoryStorage(), messages = createMessageStore(storage);
  const session = crypto.randomUUID();
  const prefix = "test-project:";
  await storage.set("session-id:" + prefix + session, JSON.stringify({id:"source"}));
  for (let sequence = 0; sequence < 201; sequence++) {
    await messages.append({session_id:"source",classification:"INTERNAL",role:"user",content:"turn " + sequence});
  }
  const fork = await handleProjectTranscript({action:"fork",session},prefix,"INTERNAL",storage,messages);
  assert("imported" in fork);
  assertEquals(fork.imported,201);
  const keys = (await storage.list("")).sort();
  let rows = 0;
  await assertRejects(() => handleProjectTranscript({action:"import",transcript:{version:1,
    entries:[{role:"user",classification:"INTERNAL",content:"one"},{role:"assistant",classification:"INTERNAL",content:"two"}]}},
    prefix,"INTERNAL",storage,{...messages,append(input){
      if (++rows === 2) throw Error("Injected append failure");
      return messages.append(input);
    }}), Error, "Injected append failure");
  assertEquals((await storage.list("")).sort(),keys);
  const { recoverProjectTranscripts, publishedProjectSession } = await import("../../src/gateway/project_transcripts.ts");
  let published = "", purgeAttempts = 0;
  const failing = {
    ...storage,
    async set(key: string, value: string) {
      await storage.set(key,value);
      if (key.startsWith("session-id:") && key !== "session-id:" + prefix + session) {
        published = key;
        throw Error("Publish acknowledgement lost");
      }
    },
    async delete(key: string) {
      if (key === published && ++purgeAttempts <= 4) throw Error("Pointer storage unavailable");
      await storage.delete(key);
    },
  };
  await assertRejects(() => handleProjectTranscript({action:"fork",session},prefix,"INTERNAL",failing,messages), Error);
  assert(await storage.get(published));
  assertEquals(await publishedProjectSession(failing,published), null);
  const visible = await handleProjectTranscript({action:"sessions"}, prefix, "INTERNAL", failing, messages);
  assert("sessions" in visible && visible.sessions);
  assert(!visible.sessions.includes(published.slice(("session-id:"+prefix).length)));
  assertEquals(purgeAttempts,4);
  await recoverProjectTranscripts(storage,messages);
  assertEquals((await storage.list("")).sort(),keys);

});

Deno.test("project patches retain the UTF-8 BOM and bound deterministically ordered undo history", async () => {
  const {applyProjectEdits,listProjectSnapshots} = await import("../../src/gateway/project_snapshots.ts");
  const repo = await Deno.realPath(await Deno.makeTempDir());
  const storage = join(repo, "history");
  try {
    await Deno.mkdir(storage);
    const ids = Array.from({length:101}, () => crypto.randomUUID()).sort();
    for (const id of ids) {
      const path = join(storage, id + ".json");
      await Deno.writeTextFile(path,"[]");
      await Deno.utime(path, 1, 1);
    }
    assertEquals(await listProjectSnapshots(storage), ids);
    await Deno.writeTextFile(join(repo, "file.txt"), "\uFEFFbefore");
    const result = await applyProjectEdits(repo, storage, [{path:"file.txt",old_text:"before",new_text:"after"}], true, () => {});
    assertEquals(result.applied, true);
    assertEquals(await Deno.readFile(join(repo, "file.txt")), new TextEncoder().encode("\uFEFFafter"));
    const kept = await listProjectSnapshots(storage);
    assertEquals(kept.length, 100);
    assertEquals(kept.slice(1), ids.slice(0, 99));
  } finally { await Deno.remove(repo, {recursive:true}); }
});
