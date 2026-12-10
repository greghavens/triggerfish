/** @module gateway/coding_projects */

import type { StorageProvider } from "../core/storage/provider.ts";
import { createMessageStore } from "../core/conversation/mod.ts";
import { handleProjectTranscript, publishedProjectSession, recoverProjectTranscripts } from "./project_transcripts.ts";
import {
  applyProjectEdits,
  listProjectSnapshots,
  projectChangeJournal,
  restoreProjectSnapshot,
} from "./project_snapshots.ts";
import { isAbsolute, join } from "@std/path";
import {
  codingNamePattern,
  type CodingProjectConfig,
  isCodingPath,
} from "../core/coding_config.ts";
import type { LlmProviderRegistry } from "../core/types/llm.ts";
import { canFlowTo } from "../core/types/classification.ts";
import type { ChatEventSender } from "../core/types/chat_event.ts";
import { createWorkspace } from "../exec/workspace.ts";
import type { OrchestratorFactory } from "../scheduler/service_types.ts";
import {
  authenticatedChatEndpoint,
  captureOwnerSocket,
  withChatSocket,
} from "../core/owner_socket.ts";
import {
  canSelectChatModel,
  findChatModel,
  withOwnerChatModel,
} from "./chat_models.ts";
import type { ModelProfileAllowlistSource } from "../core/model_profile_selection.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import {
  projectPath,
  readProjectInstructions,
  readProjectText,
} from "./project_instructions.ts";

interface ProjectRequest extends Readonly<Record<string, unknown>> {
  readonly action?: string;
  readonly project?: string;
  readonly worktree?: string;
  readonly session?: string;
  readonly prompt?: string;
  readonly model?: string;
  readonly directory?: string;
  readonly mode?: string;
}

function name(value: unknown): value is string {
  return typeof value === "string" && codingNamePattern.test(value);
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

async function runGit(args: string[], cwd: string, signal?: AbortSignal) {
  const result = await new Deno.Command("git", {
    args: [
      "--no-pager",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    cwd,
    clearEnv: true,
    env: {
      ...Object.fromEntries(["PATH", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR", "LANG"].flatMap(key => {
        const value = Deno.env.get(key);
        return value ? [[key, value]] : [];
      })),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: Deno.build.os === "windows" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdout: "piped",
    stderr: "piped",
    signal,
  }).output();
  if (!result.success && !(args.includes("--no-index") && result.code === 1)) {
    throw new Error("Git could not complete the project operation.");
  }
  return new TextDecoder().decode(result.stdout).slice(0, 131_072);
}

/**
 * Create the owner coding-project executor. A getter for `configured` is
 * read once per request, so a reloaded project map applies to the next
 * request while a running one keeps its snapshot.
 */
export function createCodingProjects(
  baseDir: string,
  configured:
    | Readonly<Record<string, CodingProjectConfig>>
    | (() => Readonly<Record<string, CodingProjectConfig>>),
  factory: OrchestratorFactory,
  registry: LlmProviderRegistry,
  storage: StorageProvider,
  live?: ModelProfileAllowlistSource,
) {
  const projectBase = join(baseDir, "coding-projects");
  const active = new Set<string>();
  const turns = new WeakMap<
    object,
    { key: string; session: string; guidance: string[] }
  >();
  const background = new Map<string, {
    key: string;
    controller: AbortController;
    status: "running" | "finished" | "failed" | "cancelled";
    result?: Extract<
      import("../core/types/chat_event.ts").ChatEvent,
      { type: "coding_result" }
    >;
  }>();
  const messages = createMessageStore(storage);
  void recoverProjectTranscripts(storage, messages);

  async function execute(
    input: unknown,
    send: ChatEventSender,
    signal?: AbortSignal,
  ): Promise<void> {
    const current = captureOwnerSocket();
    if (
      !current() || !input || typeof input !== "object" || Array.isArray(input)
    ) return;
    const request = input as ProjectRequest;
    const projects = typeof configured === "function"
      ? configured()
      : configured;
    const endpoint = authenticatedChatEndpoint();
    if (request.action === "list") {
      send({
        type: "coding_result",
        project: "",
        text: JSON.stringify(
          Object.entries(projects).map(([id, config]) => ({
            id,
            classification: config.classification,
          })),
        ),
      });
      return;
    }
    const project = request.project;
    const tree = request.worktree ?? "main";
    if (!name(project) || !name(tree) || !Object.hasOwn(projects, project)) {
      send({
        type: "error",
        message: "Choose a configured coding project and worktree.",
      });
      return;
    }
    const config = projects[project];
    const key = `${project}:${tree}`;
    if (request.action === "jobs" || request.action === "cancel_job") {
      if (request.action === "cancel_job" && typeof request.job === "string") {
        const job = background.get(request.job);
        if (job?.key === key && job.status === "running") {
          job.controller.abort();
        }
      }
      const jobs = [...background.entries()].flatMap(([id, value]) =>
        value.key === key
          ? [{ id, status: value.status, result: value.result }]
          : []
      );
      send({ type: "coding_result", project, text: JSON.stringify({ jobs }) });
      return;
    }
    if (request.action === "command" && request.background === true) {
      if (
        signal?.aborted || active.has(key) || !name(request.command) ||
        !Object.hasOwn(config.commands ?? {}, request.command)
      ) {
        send({
          type: "error",
          message: "Choose an available project and configured command.",
        });
        return;
      }
      if (background.size >= 32) {
        const completed = [...background.entries()].find(([, job]) =>
          job.status !== "running"
        );
        if (completed) background.delete(completed[0]);
        else {
          send({
            type: "error",
            message: "The background command limit was reached.",
          });
          return;
        }
      }
      const jobId = crypto.randomUUID();
      const job: NonNullable<ReturnType<typeof background.get>> = {
        key,
        controller: new AbortController(),
        status: "running",
      };
      const duration = typeof request.timeout === "number" &&
          Number.isSafeInteger(request.timeout) &&
          request.timeout >= 1 && request.timeout <= 3600
        ? request.timeout
        : 180;
      const lifetime = AbortSignal.any([
        job.controller.signal,
        AbortSignal.timeout(duration * 1000),
      ]);
      background.set(jobId, job);
      void withChatSocket(job, true, () => !lifetime.aborted, () =>
        execute(
          { ...request, background: false },
          (event) => {
            if (event.type === "coding_result") {
              job.result = { ...event, text: event.text.slice(0, 24000) };
              job.status = "finished";
            } else if (event.type === "error") job.status = "failed";
          },
          lifetime,
        )).finally(() => {
          if (lifetime.aborted) job.status = "cancelled";
          else if (job.status === "running") job.status = "failed";
        });
      send({
        type: "coding_result",
        project,
        text: JSON.stringify({ job: jobId }),
      });
      return;
    }
    if (request.action === "steer") {
      const running = endpoint && turns.get(endpoint);
      if (
        running?.key === key && running.session === request.session &&
        typeof request.prompt === "string" && request.prompt.trim() &&
        request.prompt.length <= 8000 && running.guidance.length < 8
      ) {
        running.guidance.push(request.prompt.trim());
        send({ type: "coding_steered" });
      }
      return;
    }
    if (active.has(key)) {
      send({ type: "error", message: "The project worktree is busy." });
      return;
    }
    active.add(key);
    const checked = () => {
      signal?.throwIfAborted();
      if (!current()) throw new Error("The owner connection expired.");
    };
    try {
      checked();
      await Deno.mkdir(projectBase, { recursive: true, mode: 0o700 });
      if (
        await Deno.realPath(projectBase) !==
          join(await Deno.realPath(baseDir), "coding-projects")
      ) {
        throw new Error("The coding workspace path is invalid.");
      }
      const canonicalBase = await Deno.realPath(projectBase);
      const classificationDir = config.classification.toLowerCase();
      const workspacePath = join(canonicalBase, project, tree);
      const repo = join(workspacePath, classificationDir, "repo");
      const main = join(
        canonicalBase,
        project,
        "main",
        classificationDir,
        "repo",
      );
      if (request.action === "prepare") {
        const source = await Deno.realPath(config.repository);
        if (!isAbsolute(source)) {
          throw new Error("Invalid repository location.");
        }
        await createWorkspace({
          basePath: join(canonicalBase, project),
          agentId: tree,
        });
        if (
          await Deno.realPath(join(workspacePath, classificationDir)) !==
            join(workspacePath, classificationDir)
        ) {
          throw new Error("The working directory is invalid.");
        }
        checked();
        if (tree === "main") {
          await runGit(
            ["clone", "--no-local", "--", source, repo],
            canonicalBase,
            signal,
          );
        } else {
          if (await Deno.realPath(main) !== main) {
            throw new Error("Prepare the main checkout first.");
          }
          await runGit(
            ["worktree", "add", "--detach", "--", repo, "HEAD"],
            main,
            signal,
          );
        }
        send({
          type: "coding_result",
          project,
          text: `Prepared ${project}/${tree}.`,
        });
        return;
      }
      if (await Deno.realPath(repo) !== repo) {
        throw new Error("The project checkout is invalid.");
      }
      const channelPrefix =
        `coding:${project}:${tree}:${config.classification}:`;
      const snapshotDir = join(
        await Deno.realPath(baseDir),
        "coding-snapshots",
        project,
        tree,
        classificationDir,
      );
      if (request.action === "snapshots") {
        const snapshots = (await listProjectSnapshots(snapshotDir)).slice(0, 100);
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify({ snapshots }),
        });
        return;
      }
      if (request.action === "patch") {
        const result = await applyProjectEdits(
          repo,
          snapshotDir,
          request.files,
          request.apply === true,
          checked,
        );
        send({
          type: "coding_result",
          project,
          text: JSON.stringify(result),
          snapshot: "snapshot" in result ? result.snapshot : undefined,
        });
        return;
      }
      if (request.action === "undo" || request.action === "redo") {
        if (typeof request.snapshot !== "string") {
          throw new Error("A snapshot ID is required.");
        }
        const result = await restoreProjectSnapshot(
          repo,
          snapshotDir,
          request.snapshot,
          request.action,
          request.apply === true,
          checked,
        );
        send({ type: "coding_result", project, text: JSON.stringify(result) });
        return;
      }
      if (
        ["sessions", "history", "export", "import", "fork"].includes(
          request.action ?? "",
        )
      ) {
        const result = await handleProjectTranscript(
          request,
          channelPrefix,
          config.classification,
          storage,
          messages,
        );
        checked();
        send({ type: "coding_result", project, text: JSON.stringify(result) });
        return;
      }
      if (request.action === "usage") {
        if (
          request.session !== undefined &&
          (typeof request.session !== "string" || !uuid.test(request.session))
        ) {
          throw new Error("Invalid usage scope.");
        }
        const prefix = "coding-usage:" + channelPrefix;
        const keys = request.session
          ? [prefix + request.session]
          : (await storage.list(prefix)).slice(0, 200);
        const sessions = await Promise.all(keys.map(async (key) => ({
          session: key.slice(prefix.length),
          turns: JSON.parse(await storage.get(key) ?? "[]"),
        })));
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify({ sessions }),
        });
        return;
      }
      if (
        request.action === "status" || request.action === "diff" ||
        request.action === "worktrees"
      ) {
        const args = request.action === "status"
          ? ["status", "--short", "--branch", "--untracked-files=normal"]
          : request.action === "diff"
          ? ["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--"]
          : ["worktree", "list", "--porcelain"];
        let output = await runGit(args, repo, signal);
        if (request.action === "diff") {
          const newPaths = (await runGit(
            ["ls-files", "--others", "--exclude-standard", "-z"],
            repo,
            signal,
          ))
            .split("\0").filter(isCodingPath).slice(0, 40);
          for (const relative of newPaths) {
            if (output.length >= 128_000) break;
            const path = await projectPath(repo, relative).catch(() =>
              undefined
            );
            const info = path && await Deno.lstat(path).catch(() => undefined);
            if (info && info.isFile && info.size <= 64_000) {
              output += await runGit(
                [
                  "diff",
                  "--no-index",
                  "--no-ext-diff",
                  "--no-textconv",
                  "--",
                  "/dev/null",
                  "./" + relative,
                ],
                repo,
                signal,
              );
            }
          }
        }
        const text = redactCredentialText(output.slice(0, 131_072));
        checked();
        send({ type: "coding_result", project, text });
        return;
      }
      if (request.action === "files") {
        const prefix = typeof request.prefix === "string"
          ? request.prefix.toLowerCase().slice(0, 256)
          : "";
        const matches = (await runGit(
          ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
          repo,
          signal,
        ))
          .split("\0").filter((path) =>
            isCodingPath(path) && path.toLowerCase().includes(prefix)
          );
        checked();
        send({
          type: "coding_result",
          project,
          text: JSON.stringify([...new Set(matches)].slice(0, 50)),
        });
        return;
      }
      if (request.action === "preview") {
        if (!isCodingPath(request.path)) throw new Error("Choose a file.");
        const start = request.start ?? 1;
        const end = request.end ?? (typeof start === "number" ? start + 49 : 0);
        if (
          typeof start !== "number" || typeof end !== "number" ||
          !Number.isSafeInteger(start) ||
          !Number.isSafeInteger(end) || start < 1 || end < start ||
          end - start > 199
        ) {
          throw new Error("Choose a line range of up to 200 lines.");
        }
        const lines = (await readProjectText(repo, request.path, 256_000))
          .split("\n").slice(start - 1, end);
        checked();
        send({
          type: "coding_result",
          project,
          text: redactCredentialText(
            lines.map((line, index) => `${start + index}  ${line}`).join("\n"),
          ),
        });
        return;
      }
      if (request.action === "commands") {
        send({
          type: "coding_result",
          project,
          text: JSON.stringify(Object.keys(config.commands ?? {})),
        });
        return;
      }
      if (request.action === "checks" || request.action === "check") {
        const checks = config.checks ?? {};
        if (request.action === "checks") {
          send({
            type: "coding_result",
            project,
            text: JSON.stringify(Object.keys(checks)),
          });
          return;
        }
        const kind = request.check;
        if (
          (kind !== "format" && kind !== "lint" && kind !== "types") ||
          !Object.hasOwn(checks, kind)
        ) {
          throw new Error("Choose a configured project check.");
        }
        const files = checks[kind] ?? [];
        for (const path of files) {
          if (!(await Deno.lstat(await projectPath(repo, path))).isFile) {
            throw new Error("Check path is unavailable.");
          }
        }
        const timeout = AbortSignal.timeout(30_000);
        const options = kind === "format"
          ? ["fmt", "--check"]
          : kind === "lint"
          ? ["lint"]
          : ["check", "--cached-only", "--no-lock", "--no-npm"];
        checked();
        const result = await new Deno.Command("deno", {
          cwd: repo,
          args: [
            ...options,
            "--no-config",
            "--",
            ...files.map((path) => "./" + path),
          ],
          stdout: "piped",
          stderr: "piped",
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          env: { NO_COLOR: "1" },
        }).output();
        checked();
        const decode = (bytes: Uint8Array) =>
          new TextDecoder().decode(bytes.subarray(0, 24_000));
        send({
          type: "coding_result",
          project,
          code: result.code,
          text: redactCredentialText(
            [
              decode(result.stdout),
              decode(result.stderr),
              `Exit status ${result.code}`,
            ].join("\n"),
          ),
        });
        return;
      }
      if (request.action === "remove") {
        if (tree === "main" || await Deno.realPath(main) !== main) {
          throw new Error("Choose a secondary worktree to remove.");
        }
        await runGit(["worktree", "remove", "--", repo], main, signal);
        send({
          type: "coding_result",
          project,
          text: `Removed ${project}/${tree}.`,
        });
        return;
      }

      if (
        !["run", "command"].includes(request.action ?? "") ||
        (request.session !== undefined &&
          (typeof request.session !== "string" ||
            !uuid.test(request.session))) ||
        (request.mode !== undefined && request.mode !== "plan" &&
          request.mode !== "build") ||
        (request.directory !== undefined && !isCodingPath(request.directory))
      ) {
        throw new Error("Invalid coding request.");
      }
      let prompt = request.prompt;
      if (request.action === "command") {
        const commands = config.commands ?? {};
        if (
          !name(request.command) || !Object.hasOwn(commands, request.command)
        ) throw new Error("Choose a configured project command.");
        const path = commands[request.command];
        prompt = renderProjectCommand(
          await readProjectText(repo, path),
          path.endsWith(".json"),
          request.arguments,
        );
      }
      if (
        typeof prompt !== "string" || !prompt.trim() || prompt.length > 100_000
      ) throw new Error("Invalid coding prompt.");
      if (
        request.directory &&
        !(await Deno.lstat(await projectPath(repo, request.directory)))
          .isDirectory
      ) {
        throw new Error("Choose a project directory.");
      }
      const session = request.session ?? crypto.randomUUID();
      // The channel key binds every persisted conversation to one exact checkout and classification.
      const channel = channelPrefix + session;
      if (
        request.session !== undefined &&
        !await publishedProjectSession(storage, "session-id:" + channel)
      ) {
        throw new Error("The coding session was not found.");
      }
      const model = request.model ?? config.model;
      const mode = request.mode ?? config.mode ?? "build";
      const selection = model && typeof model === "string"
        ? findChatModel(registry.listModels?.() ?? [], model)
        : undefined;
      if (
        model !== undefined &&
        (!selection ||
          !canSelectChatModel(registry, config.classification, live))
      ) {
        throw new Error(
          "That model is unavailable for the project classification.",
        );
      }
      const workspace = await createWorkspace({
        basePath: join(canonicalBase, project),
        agentId: tree,
      });
      const instructions = await readProjectInstructions(
        repo,
        request.directory,
        config.instructions,
      );
      const seenInstructions = new Set(instructions);
      const checkedDirectories = new Set([request.directory]);
      const journal = mode === "plan"
        ? undefined
        : projectChangeJournal(repo, snapshotDir);
      checked();
      const runtime = await factory.create(channel, {
        persistent: true,
        workspace,
        ceiling: config.classification,
        maxIterations: 16,
        codingTurn: {
          repository: repo,
          formatOnEdit: config.format_on_edit,
          classification: config.classification,
          registry: withOwnerChatModel(
            registry,
            () => selection || undefined,
            live,
          ),
          mode,
          beforeFileEdit: journal?.record,
          async pathInstructions(directory) {
            if (checkedDirectories.has(directory)) return [];
            const scoped = await readProjectInstructions(
              repo,
              directory,
              config.instructions,
            );
            const unseen = scoped.filter((section) =>
              !seenInstructions.has(section)
            );
            for (const section of unseen) seenInstructions.add(section);
            checkedDirectories.add(directory);
            return unseen;
          },
          onEvent: (event) => {
            if (
              current() && !signal?.aborted &&
              (event.type === "llm_start" || event.type === "llm_complete")
            ) {
              send(event);
            }
          },
        },
        systemPromptSections: [
          `Work on the repository at repo/${
            request.directory ?? ""
          }. Tool paths are relative to the classification workspace.`,
          ...instructions,
          ...(mode === "plan"
            ? ["Inspect the repository and describe a plan."]
            : []),
        ],
      });
      checked();
      checked();
      send({ type: "coding_started", project, session });
      let snapshot: string | undefined;
      let snapshotFailed = false;
      const guidance: string[] = [];
      if (endpoint) turns.set(endpoint, { key, session, guidance });
      const started = performance.now();
      const result = await runtime.orchestrator.executeAgentTurn({
        session: runtime.session,
        message: prompt,
        targetClassification: config.classification,
        signal,
        workerBoundary: (phase) => ({
          ...(!current() && { stop: true as const }),
          ...(phase !== "before_tool" && { instructions: guidance.splice(0) }),
        }),
      }).finally(async () => {
        try {
          snapshot = await journal?.save();
        } catch {
          snapshotFailed = true;
        }
      });
      checked();
      if (!result.ok) throw new Error(result.error);
      if (!canFlowTo(runtime.getSessionTaint(), config.classification)) {
        throw new Error("Output blocked by policy.");
      }
      const elapsedMs = Math.round(performance.now() - started);
      const usage = result.value.tokenUsage;
      const storageKey = "coding-usage:" + channel;
      const previous = JSON.parse(
        await storage.get(storageKey) ?? "[]",
      ) as unknown[];
      await storage.set(
        storageKey,
        JSON.stringify([
          ...previous.slice(-49),
          { at: new Date().toISOString(), elapsedMs, ...usage },
        ]),
      );
      checked();
      send({
        type: "coding_result",
        project,
        session,
        snapshot,
        usage,
        elapsedMs,
        text: snapshotFailed
          ? result.value.response + "\n\nThe turn completed, but its undo snapshot could not be saved. Applied edits remain in the checkout."
          : result.value.response,
      });
    } catch {
      if (current() && !signal?.aborted) {
        send({
          type: "error",
          message:
            "The project operation could not be completed. Check the checkout, classification, and configured model.",
        });
      }
    } finally {
      if (endpoint && turns.get(endpoint)?.key === key) turns.delete(endpoint);
      active.delete(key);
    }
  }
  return execute;
}

function renderProjectCommand(
  text: string,
  json: boolean,
  input: unknown,
): string {
  const values = input ?? {};
  const command: unknown = json ? JSON.parse(text) : { prompt: text };
  if (
    !command || typeof command !== "object" || Array.isArray(command) ||
    !values || typeof values !== "object" || Array.isArray(values)
  ) throw new Error("Invalid project command.");
  const { prompt, arguments: schema = {} } = command as Record<string, unknown>;
  if (
    typeof prompt !== "string" || !schema || typeof schema !== "object" ||
    Array.isArray(schema)
  ) {
    throw new Error("Invalid project command template.");
  }
  const args = values as Record<string, unknown>;
  const definitions = Object.entries(schema);
  if (
    definitions.some(([key, type]) =>
      !name(key) || !["string", "number", "boolean"].includes(type) ||
      !Object.hasOwn(args, key) || typeof args[key] !== type ||
      (typeof args[key] === "string" && args[key].length > 8000)
    ) ||
    Object.keys(args).length !== definitions.length
  ) throw new Error("Invalid project command arguments.");
  return prompt.replace(
    /\$\{([a-z0-9_-]+)\}/g,
    (placeholder, key) =>
      Object.hasOwn(args, key) ? JSON.stringify(args[key]) : placeholder,
  );
}
