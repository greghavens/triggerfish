import { createLogger } from "../core/logger/mod.ts";
import type { CodingCliSelection } from "../core/coding_cli_selection.ts";
import { CodexCliConfigError, configureCodexCli } from "./codex_cli_config.ts";

const openCodePolicy = JSON.stringify({
  update: "disable",
  permissions: [{ action: "*", resource: "*", effect: "deny" }],
  policies: ["tool.use", "mcp.use", "plugin.use", "skill.use", "websearch.use"]
    .map((action) => ({ action, resource: "*", effect: "deny" })),
});
const log = createLogger("coding-cli-worker");
const maxAnswerBytes = 1024 * 1024;

interface CodingCommand {
  readonly executable: string;
  readonly args: string[];
  readonly env?: Record<string, string>;
}

const cliHostVariables = [
  "HOME",
  "USERPROFILE",
  "PATH",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "USER",
  "LOGNAME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "DBUS_SESSION_BUS_ADDRESS",
];

const cliAccountVariables = {
  "claude-code": [
    "CLAUDE_CONFIG_DIR",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
  ],
  "codex-cli": ["CODEX_HOME", "OPENAI_API_KEY", "CODEX_ACCESS_TOKEN"],
  opencode: ["OPENCODE_DISABLE_FREE_MODELS"],
} satisfies Record<CodingCliSelection["agent"], readonly string[]>;

function cliEnvironment(
  agent: CodingCliSelection["agent"],
): Record<string, string> {
  const variables = [...cliHostVariables, ...cliAccountVariables[agent]];
  return Object.fromEntries(variables.flatMap((name) => {
    const value = Deno.env.get(name);
    return value === undefined ? [] : [[name, value]];
  }));
}

async function command(selection: CodingCliSelection): Promise<CodingCommand> {
  const { agent, backend, model, reasoning } = selection;
  switch (agent) {
    case "claude-code":
      return {
        executable: "claude",
        args: [
          "--print",
          "--output-format",
          "text",
          "--tools",
          "",
          "--strict-mcp-config",
          "--safe-mode",
          "--no-session-persistence",
          ...(model ? ["--model", model] : []),
          ...(reasoning ? ["--effort", reasoning] : []),
        ],
      };
    case "codex-cli": {
      const { overrides, env } = await configureCodexCli(selection);
      return {
        executable: "codex",
        args: [
          "--ask-for-approval",
          "never",
          "exec",
          "--ephemeral",
          "--sandbox",
          "read-only",
          "--skip-git-repo-check",
          "--ignore-user-config",
          "--ignore-rules",
          "--disable",
          "shell_tool",
          "--disable",
          "shell_snapshot",
          "--disable",
          "view_image",
          "--disable",
          "multi_agent",
          "--disable",
          "multi_agent_v2",
          "--disable",
          "plugins",
          "--disable",
          "remote_plugin",
          "--disable",
          "apps",
          "--disable",
          "goals",
          "--disable",
          "hooks",
          "-c",
          'web_search="disabled"',
          ...overrides,
          "-",
        ],
        env,
      };
    }
    case "opencode": {
      const ref = backend && model ? `${backend}/${model}` : model;
      return {
        executable: "opencode",
        args: [
          "run",
          "--standalone",
          "--format",
          "json",
          "--archived",
          ...(ref ? ["--model", reasoning ? `${ref}#${reasoning}` : ref] : []),
        ],
      };
    }
  }
}

function openCodeText(stdout: string): string {
  const text: string[] = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (event.type === "error" || event.type === "tool_use") {
      throw new Error("OpenCode did not return a standalone answer.");
    }
    if (event.type === "text" && typeof event.part?.text === "string") {
      text.push(event.part.text);
    }
  }
  return text.join("\n");
}

async function readAnswer(child: Deno.ChildProcess): Promise<string> {
  const decoder = new TextDecoder();
  const text: string[] = [];
  let bytes = 0;
  for await (const chunk of child.stdout) {
    bytes += chunk.byteLength;
    if (bytes > maxAnswerBytes) {
      try {
        child.kill();
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      throw new Error("Coding CLI answer exceeded its size limit");
    }
    text.push(decoder.decode(chunk, { stream: true }));
  }
  text.push(decoder.decode());
  return text.join("");
}

async function prepareOpenCode(
  dir: string,
  signal: AbortSignal,
  env: Record<string, string>,
) {
  await Deno.writeTextFile(`${dir}/opencode.json`, openCodePolicy);
  const version = await new Deno.Command("opencode", {
    args: ["--version"],
    cwd: dir,
    clearEnv: true,
    env,
    signal,
    stdout: "piped",
    stderr: "null",
  }).output();
  signal.throwIfAborted();
  const match = /^(?:opencode v)?2\.(\d+)\.(\d+)/.exec(
    new TextDecoder().decode(version.stdout).trim(),
  );
  return version.success && !!match &&
    (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 3));
}

/**
 * Give the CLI the assignment text in an empty directory. The owner’s existing
 * account and model settings apply, and Triggerfish retains workspace actions.
 */
export async function runCodingCliWorker(
  selection: CodingCliSelection,
  task: string,
  parentSignal?: AbortSignal,
): Promise<string> {
  if (!selection.isCurrent() || parentSignal?.aborted) {
    return "Error: The coding assignment is no longer authorized.";
  }
  const dir = await Deno.makeTempDir({ prefix: "triggerfish-coding-worker-" });
  const timeout = AbortSignal.timeout(5 * 60_000);
  const signal = parentSignal
    ? AbortSignal.any([timeout, parentSignal])
    : timeout;
  let executable: string = selection.agent;
  try {
    const spec = await command(selection);
    executable = spec.executable;
    const env = { ...cliEnvironment(selection.agent), ...spec.env };
    if (
      selection.agent === "opencode" && !await prepareOpenCode(dir, signal, env)
    ) {
      return "Error: This worker requires OpenCode 2.2.3 or later in the 2.x series.";
    }
    if (!selection.isCurrent() || signal.aborted) {
      return "Error: The coding assignment is no longer authorized.";
    }
    const child = new Deno.Command(executable, {
      args: spec.args,
      clearEnv: true,
      env,
      cwd: dir,
      signal,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    const writer = child.stdin.getWriter();
    const [, stdout, output] = await Promise.all([
      writer.write(new TextEncoder().encode(task)).then(() => writer.close())
        .catch((err) => {
          if (!(err instanceof Deno.errors.BrokenPipe)) throw err;
        }),
      readAnswer(child),
      child.status,
    ]);
    if (!selection.isCurrent() || parentSignal?.aborted) {
      return "Error: The coding assignment is no longer authorized.";
    }
    if (signal.aborted) return "Error: The coding assignment was interrupted.";
    if (!output.success) {
      log.warn("Coding CLI exited unsuccessfully", {
        operation: "runCodingCliWorker",
        agent: selection.agent,
        exitCode: output.code,
      });
      return `Error: ${executable} exited with status ${output.code}.`;
    }
    const text =
      (selection.agent === "opencode" ? openCodeText(stdout) : stdout).trim();
    return text || `Error: ${executable} returned no answer.`;
  } catch (error) {
    if (error instanceof CodexCliConfigError) return `Error: ${error.message}`;
    if (error instanceof Deno.errors.NotFound) {
      return `Error: The ${executable} CLI is not installed on the gateway's PATH.`;
    }
    if (signal.aborted) return "Error: The coding assignment was interrupted.";
    log.warn("CLI analysis failed", {
      operation: "runCodingCliWorker",
      agent: selection.agent,
      errorType: error instanceof Error ? error.name : "Unknown",
    });
    return "Error: The coding CLI could not complete the assignment.";
  } finally {
    await Deno.remove(dir, { recursive: true }).catch((err) => {
      log.warn("Could not remove the CLI worker directory", {
        operation: "runCodingCliWorker",
        agent: selection.agent,
        err,
      });
    });
  }
}
