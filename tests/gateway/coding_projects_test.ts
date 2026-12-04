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
    ) => {
      const events: ChatEvent[] = [];
      await withChatSocket(
        endpoint,
        authenticated,
        () => true,
        () =>
          project(
            { project: "fixture", action, ...options },
            (event) => events.push(event),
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
