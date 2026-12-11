/** @module cli/commands/coding */

import { readGatewayToken } from "../config/paths.ts";

type Flags = Readonly<Record<string, string | boolean>>;

const actions = new Set([
  "list",
  "prepare",
  "worktrees",
  "status",
  "diff",
  "remove",
  "run",
  "sessions",
  "history",
  "export",
  "fork",
  "import",
  "undo",
  "redo",
  "snapshots",
  "commands",
  "command",
  "files",
  "preview",
  "checks",
  "check",
  "patch",
  "usage",
  "jobs",
  "cancel_job",
  "session.move",
  "reload_models",
  "reconnect_connector",
]);

export async function runCodingCommand(
  action: string,
  flags: Flags,
): Promise<void> {
  const token = readGatewayToken();
  if (!token) {
    console.error("An authenticated gateway connection is required.");
    Deno.exitCode = 1;
    return;
  }
  const timeout = flags.timeout === undefined
    ? 180
    : typeof flags.timeout === "string"
    ? Number(flags.timeout)
    : NaN;
  const port = flags.port === undefined
    ? 18789
    : typeof flags.port === "string"
    ? Number(flags.port)
    : NaN;
  if (
    !actions.has(action) || !Number.isSafeInteger(timeout) || timeout < 1 ||
    timeout > 3600 || !Number.isSafeInteger(port) || port < 1 || port > 65535
  ) {
    console.error(
      "Invalid coding command, timeout, or loopback port.",
    );
    Deno.exitCode = 2;
    return;
  }
  const prompt = typeof flags.text === "string" ? flags.text : undefined;
  if (action === "run" && !prompt?.trim()) {
    console.error("Provide the prompt after --.");
    Deno.exitCode = 2;
    return;
  }
  const url = new URL("ws://127.0.0.1:18789/chat");
  url.port = String(port);
  url.searchParams.set("token", token);
  let request;
  try {
    request = {
      action,
      id: flags.connector_id,
      project: flags.project,
      worktree: flags.worktree,
      directory: flags.directory,
      session: flags.session,
      ...(action === "session.move" && {
        targetWorktree: flags["target-worktree"],
        token: flags.token,
      }),
      mode: flags.plan === true ? "plan" : undefined,
      model: flags.model,
      prompt,
      snapshot: flags.snapshot,
      apply: flags.apply === true,
      full: flags.full === true,
      command: flags.command,
      background: flags.background === true,
      job: flags.job,
      timeout,
      check: flags.check,
      arguments: typeof flags.args === "string"
        ? JSON.parse(flags.args)
        : undefined,
      path: flags.path,
      prefix: flags.prefix,
      start: typeof flags.start === "string" ? Number(flags.start) : undefined,
      end: typeof flags.end === "string" ? Number(flags.end) : undefined,
      ...(action === "import" &&
        { transcript: await loadJsonFile(flags.file, 96_000) }),
      ...(action === "patch" &&
        { files: await loadJsonFile(flags.file, 128_000) }),
    };
  } catch (error) {
    console.error(
      error instanceof Error ? error.message : "Invalid coding arguments.",
    );
    Deno.exitCode = 2;
    return;
  }
  const result = await query(url, request, timeout, flags.json === true);
  Deno.exitCode = result;
}

async function loadJsonFile(
  path: string | boolean | undefined,
  maxBytes: number,
) {
  if (typeof path !== "string") {
    throw new Error("Supply a JSON file using --file.");
  }
  const info = await Deno.lstat(path);
  if (!info.isFile || info.isSymlink || info.size > maxBytes) {
    throw new Error("Invalid or oversized JSON file.");
  }
  return JSON.parse(await Deno.readTextFile(path));
}

function query(
  url: URL,
  request: object,
  seconds: number,
  json: boolean,
): Promise<number> {
  const socket = new WebSocket(url);
  return new Promise((resolve) => {
    let sent = false;
    let received = false;
    let finished = false;
    let code = 1;
    const timeout = setTimeout(() => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: "cancel" }));
      }
      console.error("The coding request timed out.");
      done(124);
    }, seconds * 1000);
    function done(status: number) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      if (socket.readyState <= WebSocket.OPEN) socket.close();
      resolve(status);
    }
    socket.addEventListener("close", () => done(1));
    socket.addEventListener("error", () => {
      console.error("The gateway connection failed.");
      done(1);
    });
    socket.addEventListener("message", (event) => {
      let value: Record<string, unknown>;
      try {
        value = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (value.type === "connected" && !sent) {
        sent = true;
        socket.send(JSON.stringify({ type: "coding", request }));
        return;
      }
      if (!sent) return;
      if (value.type === "turn_end") {
        if (!received) {
          console.error("The gateway did not return a coding result.");
        }
        done(code);
        return;
      }
      if (value.type === "error") {
        code = 1;
        received = true;
        if (json) {
          console.log(
            JSON.stringify({ type: "error", message: value.message }),
          );
        } else console.error(value.message);
        return;
      }
      if (value.type === "coding_result") {
        code = typeof value.code === "number" && value.code !== 0 ? 1 : 0;
        received = true;
      }
      if (
        value.type === "coding_started" || value.type === "coding_result" ||
        value.type === "llm_start" || value.type === "llm_complete"
      ) {
        if (json) console.log(JSON.stringify(value));
        else if (value.type === "coding_result") {
          console.log(value.text);
          if (value.snapshot) console.error(`Snapshot ${value.snapshot}`);
        } else if (value.type === "coding_started") {
          console.error(`Session ${value.session}`);
        }
      }
    });
  });
}
