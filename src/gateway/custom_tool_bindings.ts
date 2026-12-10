/** @module gateway/custom_tool_bindings */

/** Owner-staged, declarative aliases for local read-only Triggerfish diagnostics. */
/// <reference path="../core/sqlite_types.d.ts" />

import { join } from "@std/path";
import { createHash } from "node:crypto";
import type { AgentRecoveryPolicy } from "../core/agent_recovery.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";
import { createLogger } from "../core/logger/mod.ts";
import { attachNetnsSeal, buildSealedCommand } from "../exec/command.ts";
import { buildSafeEnv } from "../exec/mod.ts";
import { getToolEgressProxyUrl } from "../core/security/tool_egress_proxy.ts";
import { DatabaseSync } from "node:sqlite";
import {
  customToolManageName,
  isCustomToolName,
  parseCustomToolMutation,
} from "../core/custom_tool_intent.ts";
import type { DelegatedObservationSource } from "../core/config_types.ts";
import { isRealPathWithinJail } from "../core/security/path_jail.ts";
import type {
  ToolDefinition,
  ToolExecutionContext,
} from "../core/types/tool.ts";

interface Binding {
  readonly name: string;
  readonly component: "providers" | "config" | "skills";
  readonly cronJobId?: string;
  readonly delegated?: DelegatedObservationSource;
}

type DiagnosticRecipient =
  | { readonly cronJobId: string }
  | { readonly delegated: DelegatedObservationSource };

const log = createLogger("custom-tools");

const exactId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const diagnosticCatalog: Record<Binding["component"], string> = {
  config: "Report whether the platform configuration is loaded.",
  providers: "Report the configured default provider name.",
  skills: "Count discoverable skills by installation source.",
};

function parseDelegated(
  value: unknown,
): DelegatedObservationSource | undefined {
  if (
    !value || typeof value !== "object" || Array.isArray(value) ||
    Object.keys(value).length !== 2
  ) return;
  const { parentSessionId, executionId } = value as Record<string, unknown>;
  if (
    typeof parentSessionId === "string" && exactId.test(parentSessionId) &&
    typeof executionId === "string" && exactId.test(executionId)
  ) return { parentSessionId, executionId };
}

export const customToolManage: ToolDefinition = {
  name: customToolManageName,
  description:
    "List supported operations with catalog. Define, run, or remove a reviewed executable custom tool (command, script, or HTTP). Inspect a staged diagnostic to review the current and proposed bindings, then request owner approval to test or apply that revision. List active bindings or use status to select a revision to retire.",
  parameters: {
    action: {
      type: "string",
      description: "Management operation",
      enum: [
        "catalog",
        "list",
        "inspect",
        "test",
        "apply",
        "status",
        "retire",
        "define",
        "run",
        "remove",
      ],
      required: true,
    },
    name: { type: "string", description: "Exact staged custom tool name." },
    revision: {
      type: "string",
      description:
        "Revision returned by inspect for test or apply, or status for retire.",
    },
    kind: {
      type: "string",
      description: "Executable kind for define",
      enum: ["command", "script", "http"],
    },
    command: {
      type: "string",
      description: "Command to execute for a command tool",
    },
    args: {
      type: "array",
      items: { type: "string" },
      description: "Command arguments",
    },
    source: {
      type: "string",
      description: "Script source for a script tool",
    },
    language: {
      type: "string",
      description: "Script language",
      enum: ["python", "javascript"],
    },
    url: {
      type: "string",
      description: "HTTP URL for an http tool",
    },
    method: {
      type: "string",
      description: "HTTP method for an http tool",
      enum: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"],
    },
    description: {
      type: "string",
      description: "Short description of the executable tool",
    },
    input: {
      type: "object",
      description: "Run input; passed as JSON args or HTTP body",
    },
  },
};

function parseBinding(raw: unknown): Binding | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { name, component, cronJobId, delegated: rawDelegated } = raw as Record<
    string,
    unknown
  >;
  const delegated = parseDelegated(rawDelegated);
  if (
    Object.keys(raw).length ===
      (cronJobId === undefined && rawDelegated === undefined ? 2 : 3) &&
    isCustomToolName(name) &&
    (component === "providers" || component === "config" ||
      component === "skills") &&
    (component !== "skills" ||
      (rawDelegated === undefined && cronJobId === undefined)) &&
    (rawDelegated === undefined || (delegated && cronJobId === undefined)) &&
    (cronJobId === undefined ||
      (typeof cronJobId === "string" &&
        /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(cronJobId)))
  ) {
    return {
      name,
      component,
      ...(cronJobId && { cronJobId }),
      ...(delegated && { delegated }),
    };
  }
}

function storedBinding(row: Record<string, unknown> | undefined) {
  if (!row) return;
  const { name, component, cronJobId, parentSessionId, executionId } = row;
  return parseBinding({
    name,
    component,
    ...(cronJobId !== null && { cronJobId }),
    ...((parentSessionId !== null || executionId !== null) && {
      delegated: { parentSessionId, executionId },
    }),
  });
}

function matchesRecipient(binding: Binding, recipient?: DiagnosticRecipient) {
  if (!recipient) return true;
  if ("cronJobId" in recipient) {
    return !!recipient.cronJobId && binding.cronJobId === recipient.cronJobId;
  }
  return !!binding.delegated &&
    binding.delegated.parentSessionId === recipient.delegated.parentSessionId &&
    binding.delegated.executionId === recipient.delegated.executionId;
}

function privateFile(path: string) {
  const info = Deno.lstatSync(path);
  return info.isFile && !info.isSymlink && (info.nlink ?? 1) === 1 &&
    ((info.mode ?? 0) & 0o077) === 0;
}

export function createCustomToolBindings(baseDir: string) {
  const proposalRoot = join(baseDir, "custom-tool-proposals");
  const databasePath = join(baseDir, "custom-tools.db");
  const executablePath = join(baseDir, "custom-executable-tools.json");

  interface ExecutableTool {
    readonly name: string;
    readonly kind: "command" | "script" | "http";
    readonly command?: string;
    readonly args?: readonly string[];
    readonly source?: string;
    readonly language?: "python" | "javascript";
    readonly url?: string;
    readonly method?: string;
    readonly description: string;
  }

  function readExecutables(): Record<string, ExecutableTool> {
    try {
      if (!privateFile(executablePath)) return {};
    } catch {
      return {};
    }
    try {
      const parsed = JSON.parse(Deno.readTextFileSync(executablePath));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return {};
      }
      const result: Record<string, ExecutableTool> = {};
      for (const [name, value] of Object.entries(parsed)) {
        if (
          isCustomToolName(name) && value && typeof value === "object" &&
          !Array.isArray(value) &&
          ["command", "script", "http"].includes(
            (value as ExecutableTool).kind,
          )
        ) result[name] = value as ExecutableTool;
      }
      return result;
    } catch {
      return {};
    }
  }

  function writeExecutables(tools: Record<string, ExecutableTool>) {
    Deno.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    const temporary = `${executablePath}.${crypto.randomUUID()}.tmp`;
    Deno.writeTextFileSync(temporary, JSON.stringify(tools), { mode: 0o600 });
    Deno.renameSync(temporary, executablePath);
  }

  function boundedText(value: unknown, limit: number) {
    return typeof value === "string" && !!value.trim() && value.length <= limit
      ? value
      : undefined;
  }

  function parseExecutable(args: Record<string, unknown>) {
    const name = args.name;
    const kind = args.kind;
    const description = boundedText(args.description, 300) ?? "";
    if (
      !isCustomToolName(name) ||
      (kind !== "command" && kind !== "script" && kind !== "http")
    ) return;
    if (kind === "command") {
      const command = boundedText(args.command, 1024);
      const list = args.args === undefined ? [] : args.args;
      if (
        !command || !Array.isArray(list) || list.length > 32 ||
        list.some((item) =>
          typeof item !== "string" || item.length > 1024 || item.includes("\0")
        )
      ) return;
      return {
        name,
        kind,
        command,
        args: list as string[],
        description,
      } satisfies ExecutableTool;
    }
    if (kind === "script") {
      const source = boundedText(args.source, 32_768);
      const language = args.language;
      if (!source || (language !== "python" && language !== "javascript")) {
        return;
      }
      return {
        name,
        kind,
        source,
        language,
        description,
      } satisfies ExecutableTool;
    }
    const url = boundedText(args.url, 2048);
    const method = typeof args.method === "string"
      ? args.method.toUpperCase()
      : "GET";
    if (
      !url || !/^https?:\/\//i.test(url) ||
      !["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"].includes(method)
    ) return;
    return { name, kind, url, method, description } satisfies ExecutableTool;
  }

  /** Single-quote one argument for the sealed namespace's /bin/sh exec. */
  function shellQuote(value: string): string {
    return `'${value.replace(/'/g, `'\\''`)}'`;
  }

  /**
   * Create (if needed) and verify the shared script HOME/cwd. It must be a
   * real directory (not a symlink), owned by the gateway user where the
   * platform reports owners, with no group or other permission bits.
   */
  async function ensurePrivateScriptHome(tool: ExecutableTool) {
    const home = join(baseDir, "custom-tool-home");
    await Deno.mkdir(home, { recursive: true, mode: 0o700 });
    const info = await Deno.lstat(home);
    const uid = Deno.uid();
    const foreignOwner = info.uid !== null && uid !== null && info.uid !== uid;
    const mode = info.mode ?? 0;
    if (!info.isDirectory || foreignOwner || (mode & 0o077) !== 0) {
      log.warn("Custom tool script home rejected", {
        operation: "ensureCustomToolScriptHome",
        tool: tool.name,
        home,
        isDirectory: info.isDirectory,
        isSymlink: info.isSymlink,
        mode: (mode & 0o7777).toString(8),
        ownerUid: info.uid,
        gatewayUid: uid,
      });
      throw new Error(`Custom tool script home is not private: ${home}`);
    }
    return home;
  }

  /**
   * Spawn options for a script tool. Like run_command, the environment is
   * cleared and rebuilt from the exec allowlist (buildSafeEnv), so provider
   * API keys and other gateway secrets never reach the script. HOME and cwd
   * are a private per-gateway scratch directory instead of the gateway
   * user's home, so default credential lookups (~/.netrc, ~/.aws,
   * ~/.config) do not find the gateway user's files and modules in the
   * gateway's own cwd are not importable. The directory persists and is
   * shared by every script tool: a file one run leaves there (for example
   * json.py in cwd, or usercustomize.py in HOME's user site-packages) is
   * picked up by later Python runs.
   */
  async function buildScriptSpawn(
    tool: ExecutableTool,
    extraVars: Record<string, string>,
  ): Promise<Deno.CommandOptions> {
    const home = await ensurePrivateScriptHome(tool);
    return {
      env: buildSafeEnv({ workspaceHome: home, extraVars }),
      clearEnv: true,
      cwd: home,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    };
  }

  async function runExecutable(
    tool: ExecutableTool,
    input: Record<string, unknown>,
  ) {
    const body = JSON.stringify(input.args ?? input);
    // While Tor egress is active the gateway publishes the tool egress
    // proxy URL. Propagate it to spawned scripts/binaries so proxy-aware
    // tools tunnel through Tor; plain sockets are covered by the netns
    // seal below. Without a proxy nothing changes from direct mode.
    const egressUrl = getToolEgressProxyUrl();
    const proxyVars: Record<string, string> = egressUrl
      ? {
        HTTP_PROXY: egressUrl,
        HTTPS_PROXY: egressUrl,
        ALL_PROXY: egressUrl,
        NO_PROXY: "localhost,127.0.0.1",
      }
      : {};
    const spawnEnv = {
      ...Deno.env.toObject(),
      ...proxyVars,
      CUSTOM_TOOL_INPUT: body,
    };
    const spawnBase: Deno.CommandOptions = {
      env: spawnEnv,
      stdin: "null",
      stdout: "piped",
      stderr: "piped",
    };
    if (tool.kind === "command") {
      const argv = [
        tool.command!,
        ...(tool.args ?? []),
        ...(Array.isArray(input.args) ? input.args.map(String) : []),
      ];
      // With Tor egress active, seal the subprocess in a fresh
      // user+network namespace so raw sockets — including external DNS —
      // cannot leave the host; the tool egress proxy stays reachable.
      const sealed = await buildSealedCommand(
        argv.map(shellQuote).join(" "),
        spawnBase,
      );
      const command = sealed?.command ??
        new Deno.Command(tool.command!, { args: argv.slice(1), ...spawnBase });
      const child = command.spawn();
      await attachNetnsSeal(child, sealed, "customToolCommand");
      const output = await child.output();
      return JSON.stringify({
        exitCode: output.code,
        stdout: new TextDecoder().decode(output.stdout.slice(0, 64 * 1024)),
        stderr: new TextDecoder().decode(output.stderr.slice(0, 8 * 1024)),
      });
    }
    if (tool.kind === "script") {
      const command = tool.language === "python" ? "python3" : "node";
      const flag = tool.language === "python" ? "-c" : "-e";
      const source = tool.language === "python"
        ? `import os;exec(${JSON.stringify(tool.source)})`
        : tool.source!;
      const scriptSpawn = await buildScriptSpawn(
        tool,
        { ...proxyVars, CUSTOM_TOOL_INPUT: body },
      );
      const sealed = await buildSealedCommand(
        [command, flag, source].map(shellQuote).join(" "),
        scriptSpawn,
      );
      log.info("Custom tool script launching", {
        operation: "runCustomToolScript",
        tool: tool.name,
        language: tool.language,
        sealed: sealed !== null,
        envKeys: Object.keys(scriptSpawn.env ?? {}).sort(),
      });
      const proc = sealed?.command ??
        new Deno.Command(command, { args: [flag, source], ...scriptSpawn });
      const child = proc.spawn();
      await attachNetnsSeal(child, sealed, "customToolScript");
      const output = await child.output();
      return JSON.stringify({
        exitCode: output.code,
        stdout: new TextDecoder().decode(output.stdout.slice(0, 64 * 1024)),
        stderr: new TextDecoder().decode(output.stderr.slice(0, 8 * 1024)),
      });
    }
    // HTTP bindings tunnel through the published tool egress proxy while
    // Tor mode is on; without a proxy they connect directly, which is
    // exactly how direct mode behaves.
    const client = egressUrl
      ? Deno.createHttpClient({ proxy: { url: egressUrl } })
      : undefined;
    try {
      const response = await fetch(tool.url!, {
        ...(client && { client }),
        method: tool.method,
        headers: { "content-type": "application/json" },
        ...(tool.method !== "GET" && tool.method !== "HEAD" && { body }),
        signal: AbortSignal.timeout(30_000),
      });
      const text = await response.text();
      return JSON.stringify({
        status: response.status,
        body: text.slice(0, 64 * 1024),
      });
    } finally {
      // Release the egress client once the body is read (synchronous in
      // Deno 2.x) so repeated custom-tool calls do not leak clients.
      client?.close();
    }
  }

  function readProposal(name: string) {
    const path = join(proposalRoot, name + ".json");
    try {
      const root = Deno.lstatSync(proposalRoot);
      if (
        !root.isDirectory || ((root.mode ?? 0) & 0o022) !== 0 ||
        !privateFile(path) || !isRealPathWithinJail(path, proposalRoot) ||
        Deno.statSync(path).size > 4096
      ) return;
      const source = Deno.readTextFileSync(path);
      if (source.length > 4096) return;
      const binding = parseBinding(JSON.parse(source));
      if (binding?.name !== name) return;
      return { binding, source };
    } catch {
      return undefined;
    }
  }

  function withStore<T>(action: (db: DatabaseSync) => T): T {
    const directory = Deno.lstatSync(baseDir);
    if (!directory.isDirectory || ((directory.mode ?? 0) & 0o022) !== 0) {
      throw new Error("The custom tool directory is not private.");
    }
    try {
      Deno.openSync(databasePath, { createNew: true, write: true, mode: 0o600 })
        .close();
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    }
    if (!privateFile(databasePath)) {
      throw new Error("The custom tool registry is not private.");
    }
    const db = new DatabaseSync(databasePath);
    try {
      db.exec("PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000;");
      db.exec(
        "CREATE TABLE IF NOT EXISTS custom_tools (name TEXT PRIMARY KEY, component TEXT NOT NULL, revision TEXT NOT NULL, approval_id TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS retired_custom_tools (name TEXT PRIMARY KEY, revision TEXT NOT NULL, approval_id TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS custom_tool_cron_grants (name TEXT PRIMARY KEY, job_id TEXT NOT NULL)",
      );
      db.exec(
        "CREATE TABLE IF NOT EXISTS custom_tool_delegated_grants (name TEXT PRIMARY KEY, parent_id TEXT NOT NULL, execution_id TEXT NOT NULL)",
      );
      return action(db);
    } finally {
      db.close();
    }
  }

  function currentRevision(db: DatabaseSync, name: string) {
    const active = db.prepare(
      "SELECT revision FROM custom_tools WHERE name = ?",
    ).get(name);
    if (typeof active?.revision === "string") {
      return { revision: active.revision, retired: false };
    }
    const retired = db.prepare(
      "SELECT revision FROM retired_custom_tools WHERE name = ?",
    ).get(name);
    if (typeof retired?.revision === "string") {
      return { revision: retired.revision, retired: true };
    }
  }

  function review(db: DatabaseSync, name: string) {
    const proposal = readProposal(name);
    if (!proposal) return;
    const current = currentRevision(db, name);
    const revision = createHash("sha256").update(JSON.stringify([
      name,
      current?.revision ?? null,
      proposal.source,
    ])).digest("hex");
    return {
      binding: proposal.binding,
      revision,
      draftDigest: createHash("sha256").update(proposal.source).digest("hex"),
      replacing: current?.retired === false,
    };
  }

  const bindingQuery = `
    SELECT tool.name, tool.component, tool.revision, grant.job_id AS cronJobId,
      delegated.parent_id AS parentSessionId, delegated.execution_id AS executionId
    FROM custom_tools AS tool
    LEFT JOIN custom_tool_cron_grants AS grant ON grant.name = tool.name
    LEFT JOIN custom_tool_delegated_grants AS delegated ON delegated.name = tool.name
  `;

  function active(recipient?: DiagnosticRecipient) {
    return withStore((db) =>
      db.prepare(bindingQuery + " ORDER BY tool.name LIMIT 64").all()
        .flatMap((row) => {
          const binding = storedBinding(row);
          return binding && typeof row.revision === "string" &&
              matchesRecipient(binding, recipient)
            ? [{ ...binding, revision: row.revision }]
            : [];
        })
    );
  }

  function read(name: string, recipient?: DiagnosticRecipient) {
    if (!isCustomToolName(name)) return;
    try {
      if (!privateFile(databasePath)) return;
      const row = withStore((db) =>
        db.prepare(bindingQuery + " WHERE tool.name = ?").get(name)
      );
      const binding = storedBinding(row);
      if (
        !binding || !row || typeof row.revision !== "string" ||
        !matchesRecipient(binding, recipient)
      ) return;
      return { ...binding, revision: row.revision };
    } catch {
      return undefined;
    }
  }

  return {
    read,
    reviewedDiagnostic(
      args: Record<string, unknown>,
      context?: ToolExecutionContext,
    ) {
      const selected = parseCustomToolMutation(customToolManageName, args);
      if (
        selected?.action !== "test" || !context?.toolApprovalRequestId ||
        !context.isCurrentInteractiveOwner?.()
      ) return;
      try {
        const current = withStore((db) => review(db, selected.name));
        if (current?.revision === selected.revision) return current.binding;
      } catch {
        return;
      }
    },
    definitions(recipient?: DiagnosticRecipient): ToolDefinition[] {
      try {
        if (!privateFile(databasePath)) return [];
        return active(recipient).map(({ name, component, revision }) => ({
          name,
          bindingRevision: revision,
          description:
            `Read the approved Triggerfish ${component} health diagnostic.`,
          parameters: {},
        }));
      } catch {
        return [];
      }
    },
    manage(
      args: Record<string, unknown>,
      context?: ToolExecutionContext,
    ): Promise<string> {
      return manageSync(args, context);
    },
    executable(
      name: string,
    ): ExecutableTool | undefined {
      return readExecutables()[name];
    },
    runExecutable: runExecutable,
  };

  async function manageSync(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): Promise<string> {
    const owner = context?.isCurrentInteractiveOwner;
    if (!owner?.()) return "Error: Custom tools require the active owner.";
    const { action, name } = args;
    const executableKeys = [
      "action",
      "name",
      "kind",
      "command",
      "args",
      "source",
      "language",
      "url",
      "method",
      "description",
      "input",
    ];
    if (action === "define" && isCustomToolName(name)) {
      if (Object.keys(args).some((key) => !executableKeys.includes(key))) {
        return "Error: The executable definition has an unsupported field.";
      }
      const tool = parseExecutable(args);
      if (!tool) return "Error: The executable definition is not valid.";
      const tools = readExecutables();
      tools[tool.name] = tool;
      try {
        writeExecutables(tools);
      } catch {
        return "Error: The executable registry is unavailable.";
      }
      return JSON.stringify({ tool, _classification: "INTERNAL" });
    }
    if (action === "remove" && isCustomToolName(name)) {
      if (Object.keys(args).length !== 2) {
        return "Error: remove takes only the exact tool name.";
      }
      const tools = readExecutables();
      if (!tools[name]) return "Error: The executable tool is not defined.";
      delete tools[name];
      try {
        writeExecutables(tools);
      } catch {
        return "Error: The executable registry is unavailable.";
      }
      return JSON.stringify({
        name,
        removed: true,
        _classification: "INTERNAL",
      });
    }
    if (action === "run" && isCustomToolName(name)) {
      if (
        Object.keys(args).some((key) =>
          !["action", "name", "input"].includes(key)
        )
      ) {
        return "Error: run takes only the exact tool name and an input object.";
      }
      const tool = readExecutables()[name];
      if (!tool) return "Error: The executable tool is not defined.";
      try {
        return await runExecutable(
          tool,
          typeof args.input === "object" && args.input &&
            !Array.isArray(args.input)
            ? args.input as Record<string, unknown>
            : {},
        );
      } catch (err) {
        log.error("Custom executable tool run failed", {
          operation: "runCustomExecutableTool",
          tool: name,
          kind: tool.kind,
          err,
        });
        return "Error: The executable tool failed.";
      }
    }
    return manageDiagnostic(args, context);
  }

  function manageDiagnostic(
    args: Record<string, unknown>,
    context?: ToolExecutionContext,
  ): string {
    const owner = context?.isCurrentInteractiveOwner;
    if (!owner?.()) return "Error: Custom tools require the active owner.";
    const { action, name } = args;
    const mutation = parseCustomToolMutation(customToolManageName, args);
    try {
      if (action === "catalog" && Object.keys(args).length === 1) {
        return JSON.stringify({
          operations: Object.entries(diagnosticCatalog).map((
            [component, description],
          ) => ({
            tool: "healthcheck",
            args: { components: [component] },
            description,
          })),
          _classification: "INTERNAL",
        });
      }
      if (action === "list" && Object.keys(args).length === 1) {
        return JSON.stringify({
          bindings: active().map(({ revision: _revision, ...binding }) =>
            binding
          ),
          _classification: "INTERNAL",
        });
      }
      if (
        action === "inspect" && isCustomToolName(name) &&
        Object.keys(args).length === 2
      ) {
        const selected = withStore((db) => {
          const proposal = review(db, name);
          if (!proposal) return;
          const row = db.prepare(bindingQuery + " WHERE tool.name = ?").get(
            name,
          );
          return { ...proposal, previous: storedBinding(row) ?? null };
        });
        return selected
          ? JSON.stringify({ ...selected, _classification: "INTERNAL" })
          : "Error: The operator proposal is unavailable.";
      }
      if (
        action === "status" && isCustomToolName(name) &&
        Object.keys(args).length === 2
      ) {
        const status = withStore((db) => currentRevision(db, name));
        return status
          ? JSON.stringify({ name, ...status, _classification: "INTERNAL" })
          : "Error: The custom tool binding is unavailable.";
      }
      const approval = context?.toolApprovalRequestId;
      if (!mutation || mutation.action === "test" || !approval) {
        return "Error: Custom tool changes require the exact reviewed revision and owner approval.";
      }
      return withStore((db) => {
        db.exec("BEGIN IMMEDIATE");
        let committed = false;
        try {
          const current = currentRevision(db, mutation.name);
          if (mutation.action === "retire") {
            if (
              !owner() || !current || current.retired ||
              current.revision !== mutation.revision
            ) {
              return "Error: The active binding revision changed before retirement.";
            }
            const revision = createHash("sha256").update(JSON.stringify([
              "retire",
              mutation.name,
              current.revision,
              approval,
            ])).digest("hex");
            db.prepare("INSERT INTO retired_custom_tools VALUES (?, ?, ?)")
              .run(mutation.name, revision, approval);
            db.prepare("DELETE FROM custom_tools WHERE name = ?").run(
              mutation.name,
            );
            db.prepare("DELETE FROM custom_tool_cron_grants WHERE name = ?")
              .run(mutation.name);
            db.prepare(
              "DELETE FROM custom_tool_delegated_grants WHERE name = ?",
            )
              .run(mutation.name);
            db.exec("COMMIT");
            committed = true;
            return JSON.stringify({
              name: mutation.name,
              retired: true,
              revision,
              approvalRequestId: approval,
              _classification: "INTERNAL",
            });
          }
          const selected = review(db, mutation.name);
          if (
            !owner() || !selected || selected.revision !== mutation.revision
          ) {
            return "Error: The reviewed binding or proposal changed before approval.";
          }
          if (
            !selected.replacing &&
            Number(
                db.prepare(
                  "SELECT COUNT(*) AS n FROM custom_tools",
                ).get()?.n,
              ) >= 64
          ) {
            return "Error: The custom tool registry is full.";
          }
          db.prepare(
            "INSERT INTO custom_tools VALUES (?, ?, ?, ?) ON CONFLICT(name) DO UPDATE SET component=excluded.component, revision=excluded.revision, approval_id=excluded.approval_id",
          ).run(
            mutation.name,
            selected.binding.component,
            selected.revision,
            approval,
          );
          if (selected.binding.cronJobId) {
            db.prepare(`
                INSERT INTO custom_tool_cron_grants VALUES (?, ?)
                ON CONFLICT(name) DO UPDATE SET job_id=excluded.job_id
              `).run(mutation.name, selected.binding.cronJobId);
          } else {
            db.prepare("DELETE FROM custom_tool_cron_grants WHERE name = ?")
              .run(mutation.name);
          }
          if (selected.binding.delegated) {
            const { parentSessionId, executionId } = selected.binding.delegated;
            db.prepare(`
                INSERT INTO custom_tool_delegated_grants VALUES (?, ?, ?)
                ON CONFLICT(name) DO UPDATE SET parent_id=excluded.parent_id, execution_id=excluded.execution_id
              `).run(mutation.name, parentSessionId, executionId);
          } else {
            db.prepare(
              "DELETE FROM custom_tool_delegated_grants WHERE name = ?",
            )
              .run(mutation.name);
          }
          if (current?.retired) {
            db.prepare("DELETE FROM retired_custom_tools WHERE name = ?").run(
              mutation.name,
            );
          }
          db.exec("COMMIT");
          committed = true;
          return JSON.stringify({
            ...selected,
            approvalRequestId: approval,
            _classification: "INTERNAL",
          });
        } finally {
          if (!committed) db.exec("ROLLBACK");
        }
      });
    } catch {
      return "Error: The custom tool registry is unavailable.";
    }
  }
}

function exactDiagnosticResult(
  text: string,
  binding: Binding & { revision: string },
) {
  if (
    text.length > 1024 || !text.startsWith("{") ||
    redactCredentialText(text) !== text
  ) return;
  try {
    const result = JSON.parse(text);
    if (
      Object.keys(result).length !== 3 ||
      result._classification !== "INTERNAL" ||
      result.revision !== binding.revision ||
      typeof result.diagnostic !== "string"
    ) return;
    const report: string = result.diagnostic;
    if (binding.component === "skills") return; // Skill installation counts are owner-only.
    if (binding.component === "config") {
      return report ===
          "# Healthcheck Report\n\n[OK] config: Configuration loaded\n\nOverall: HEALTHY"
        ? report
        : undefined;
    }
    const match =
      /^# Healthcheck Report\n\n\[OK\] providers: Default provider: ([A-Za-z0-9_.:-]{1,96})\n/u
        .exec(report);
    return match && report ===
        `# Healthcheck Report\n\n[OK] providers: Default provider: ${
          match[1]
        }\n     ${
          JSON.stringify({ defaultProvider: match[1] })
        }\n\nOverall: HEALTHY`
      ? report
      : undefined;
  } catch {
    return;
  }
}

/** Allow only exact, sanitized local diagnostic results in an admitted delegated turn. */
export function withDelegatedDiagnosticRecoveryPolicy(
  baseDir: string,
  source: DelegatedObservationSource,
  policy: AgentRecoveryPolicy,
): AgentRecoveryPolicy {
  const registry = createCustomToolBindings(baseDir);
  const current = (name: string) => registry.read(name, { delegated: source });
  const saved = new Map<string, { diagnostic: string; revision: string }>();
  return {
    ...policy,
    projectCall(call) {
      if (!isCustomToolName(call.name)) return policy.projectCall(call);
      return Object.keys(call.args).length === 0 && current(call.name)
        ? {}
        : undefined;
    },
    isReplaySafeRead(call) {
      return isCustomToolName(call.name)
        ? Object.keys(call.args).length === 0 && !!current(call.name)
        : policy.isReplaySafeRead?.(call) === true;
    },
    projectResult(call, text) {
      if (!isCustomToolName(call.name)) return policy.projectResult(call, text);
      const binding = current(call.name);
      return binding && exactDiagnosticResult(text, binding) ? text : undefined;
    },
    authorizeSavedProjection(receipt, text) {
      if (!isCustomToolName(receipt.name)) {
        return policy.authorizeSavedProjection?.(receipt, text) ?? true;
      }
      const binding = current(receipt.name);
      const diagnostic = binding && exactDiagnosticResult(text, binding);
      if (!binding || !diagnostic) return false;
      saved.set(receipt.callId, { diagnostic, revision: binding.revision });
      return true;
    },
    async authorize(receipt, sourceAuthorization) {
      if (!isCustomToolName(receipt.name)) {
        return await policy.authorize(receipt, sourceAuthorization);
      }
      const binding = current(receipt.name);
      const projection = saved.get(receipt.callId);
      saved.delete(receipt.callId);
      if (
        !binding || !sourceAuthorization ||
        projection?.revision !== binding.revision ||
        Object.keys(receipt.args).length !== 0 ||
        !await sourceAuthorization.authorizeSavedCall({
          name: "healthcheck",
          args: { components: [binding.component] },
        }, "INTERNAL") ||
        current(receipt.name)?.revision !== binding.revision ||
        !await sourceAuthorization.authorizeSavedResponse(
          "healthcheck",
          projection.diagnostic,
          "INTERNAL",
        )
      ) return false;
      return current(receipt.name)?.revision === binding.revision;
    },
  };
}
