import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { dirname, join } from "@std/path";
import { createProviderRegistry } from "../../src/agent/llm.ts";
import { withChatSocket } from "../../src/core/owner_socket.ts";
import { createSqliteStorage } from "../../src/core/storage/sqlite.ts";
import type { ChatEvent } from "../../src/core/types/chat_event.ts";
import { createCodeRepositories } from "../../src/gateway/code_repositories.ts";
import { createCodingProjects } from "../../src/gateway/coding_projects.ts";
import { createOrchestratorFactory } from "../../src/gateway/startup/factory/orchestrator_factory.ts";
import type { GitHubRepoDetail } from "../../src/integrations/github/types.ts";

Deno.test({
  name: "Code builds on an authorized GitHub branch and reopens that exact session from the catalog",
  ignore: Deno.build.os !== "linux",
  async fn() {
    const base = await Deno.realPath(await Deno.makeTempDir());
    const origin = join(base, "origin");
    const database = join(base, "code.db");
    let storage = createSqliteStorage(database);
    const repository = "example/workstream";
    const branch = "review";
    const prompt = "Build and run the entry point in this checkout.";
    const output = "Hello from the authorized checkout";
    const source = `console.log(${JSON.stringify(output)})`;
    const answer = "Built and verified the entry point.";
    async function git(cwd: string, ...args: string[]) {
      const result = await new Deno.Command("git", {
        cwd,
        args: ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture",
          "-c", "user.email=fixture@example.test", ...args],
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(result.success, new TextDecoder().decode(result.stderr));
      return new TextDecoder().decode(result.stdout).trim();
    }
    try {
      await Deno.mkdir(origin);
      await git(origin, "init", "-qb", "main");
      await git(origin, "commit", "-qm", "baseline", "--allow-empty");
      await git(origin, "switch", "-qc", branch);
      await Deno.writeTextFile(join(origin, "branch.txt"), branch);
      await git(origin, "add", "branch.txt");
      await git(origin, "commit", "-qm", "review branch");
      const sha = await git(origin, "rev-parse", "HEAD");
      const remote: GitHubRepoDetail = {
        id: 123, fullName: repository, description: null, visibility: "public",
        defaultBranch: "main", htmlUrl: "https://github.com/" + repository,
        cloneUrl: "https://github.com/" + repository + ".git",
        sshUrl: "git@github.com:" + repository + ".git",
        language: null, stargazersCount: 0, forksCount: 0, topics: [], classification: "PUBLIC",
      };
      const branchInfo = { name: branch, protected: true, classification: "PUBLIC" as const };
      const registry = createProviderRegistry();
      let calls = 0;
      registry.register({
        name: "fixture", model: "fixture", supportsStreaming: false,
        complete(messages, tools) {
          const names = (tools as { function: { name: string } }[]).map(({ function: fn }) => fn.name);
          const reply = messages.findLast(({ role }) => role === "tool")?.content ?? "";
          const step = calls++;
          if (step === 0) {
            assertEquals(names.filter((name) => /^(subagent|coding_delegate(?:_job)?)$/.test(name)), ["subagent"]);
            for (const name of ["read_file", "write_file", "run_command"]) assert(names.includes(name), name);
          }
          if (step === 2) {
            assertStringIncludes(String(reply), "Exit status: 0");
            assertStringIncludes(String(reply), output);
          }
          const call = [
            { name: "write_file", args: { path: "repo/entry.ts", content: source } },
            { name: "run_command", args: { command: "deno run entry.ts" } },
          ][step];
          assert(step <= 2, "Unexpected model call");
          return Promise.resolve({
            content: call ? "" : answer, usage: { inputTokens: 1, outputTokens: 1 },
            toolCalls: call ? [{ id: crypto.randomUUID(), type: "function" as const,
              function: { name: call.name, arguments: JSON.stringify(call.args) } }] : [],
          });
        },
      });
      registry.setDefault("fixture");
      function open() {
        const repositories = createCodeRepositories(base, storage, () => Promise.resolve({
          token: "fixture-token", floor: "PUBLIC",
          client: {
            listRepos: () => Promise.resolve({ ok: true, value: [remote] }),
            getRepo: () => Promise.resolve({ ok: true, value: remote }),
            listBranches: () => Promise.resolve({ ok: true, value: Object.assign([branchInfo], { repositoryId: remote.id }) }),
            getBranch: (_owner, _repo, name) => {
              assertEquals(name, branch);
              return Promise.resolve({ ok: true, value: { ...branchInfo, repositoryId: remote.id, sha } });
            },
          },
        }), async (url, token, target, selected) => {
          assertEquals([url, token, selected], [remote.cloneUrl, "fixture-token", branch]);
          await git(dirname(target), "clone", "--quiet", "--no-local", "--single-branch", "--branch", branch, "--", origin, target);
          await git(target, "remote", "set-url", "origin", url);
          return await git(target, "rev-parse", "HEAD");
        });
        const factory = createOrchestratorFactory({
          models: { primary: { provider: "openai", model: "fixture" },
            providers: { openai: { apiKey: "fixture" } }, streaming: false },
          channels: {}, classification: { mode: "personal" },
        }, base, undefined, storage);
        const execute = createCodingProjects(base, {}, factory, registry, storage, undefined,
          { repositories, defaults: { subagent_depth: 1 } });
        return async (request: Record<string, unknown>) => {
          const events: ChatEvent[] = [];
          await withChatSocket({}, true, () => true, () =>
            execute(request, (event) => events.push(event), new AbortController().signal));
          const result = events.at(-1);
          assert(result?.type === "coding_result", JSON.stringify(events));
          return result;
        };
      }
      const request = open();
      const workspace = JSON.parse((await request({ action: "code_start", repository, branch })).text);
      assertEquals(workspace.branch, branch);
      const { project, worktree } = workspace;
      const checkout = join(base, "coding-projects", project, worktree, "public", "repo");
      assertEquals(await Deno.readTextFile(join(checkout, "branch.txt")), branch);
      const built = await request({ action: "run", project, worktree, mode: "build", prompt, requestId: crypto.randomUUID() });
      assertEquals(built.text, answer);
      const session = built.session;
      assert(session);
      assertEquals(await Deno.readTextFile(join(checkout, "entry.ts")), source);

      await storage.close();
      storage = createSqliteStorage(database);
      const reopened = open();
      const catalog = JSON.parse((await reopened({ action: "code_sessions", search: session })).text);
      assertEquals(catalog.sessions.map(({ project, worktree, session, repository, classification }: Record<string, string>) =>
        ({ project, worktree, session, repository, classification })), [{ project, worktree, session, repository, classification: "PUBLIC" }]);
      const history = JSON.parse((await reopened({ ...catalog.sessions[0], action: "history" })).text);
      assertStringIncludes(JSON.stringify(history), prompt);
      assertStringIncludes(JSON.stringify(history), answer);
      assertEquals(calls, 3);
    } finally {
      await storage.close();
      await Deno.remove(base, { recursive: true });
    }
  },
});
