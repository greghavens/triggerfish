/** Language intelligence over a read-only snapshot of the authorized checkout. */
import { dirname, join } from "@std/path";
import { isCodingPath } from "../core/coding_config.ts";
import type { ToolDefinition } from "../core/types/tool.ts";
import type { JailSnapshot } from "../exec/memory_jail.ts";
import { redactCredentialText } from "../core/logger/redactor.ts";

const methods = {
  hover: "textDocument/hover",
  definition: "textDocument/definition",
  references: "textDocument/references",
  implementation: "textDocument/implementation",
  typeDefinition: "textDocument/typeDefinition",
  symbols: "textDocument/documentSymbol",
  workspaceSymbols: "workspace/symbol",
  diagnostics: "textDocument/diagnostic",
} as const;

export const codeLspTool: ToolDefinition = {
  name: "code_lsp",
  description:
    "Query the local language server for semantic information about a repository file. Positions use one-based lines and UTF-16 columns.",
  parameters: {
    operation: {
      type: "string",
      enum: Object.keys(methods),
      description: "Language server query.",
      required: true,
    },
    path: {
      type: "string",
      description: "Source file beginning with repo/.",
      required: true,
    },
    line: {
      type: "number",
      description: "One-based line for a position query.",
    },
    column: {
      type: "number",
      description: "One-based column for a position query.",
    },
    query: {
      type: "string",
      description: "Name to look up for workspaceSymbols.",
    },
  },
};

interface Server {
  executable: string;
  args: string[];
  language: string;
}

async function selectServer(path: string): Promise<Server | undefined> {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  const js: Record<string, string> = {
    ts: "typescript",
    tsx: "typescriptreact",
    mts: "typescript",
    cts: "typescript",
    js: "javascript",
    jsx: "javascriptreact",
    mjs: "javascript",
    cjs: "javascript",
  };
  if (Object.hasOwn(js, extension)) {
    const home = Deno.env.get("HOME");
    for (
      const binary of [
        "/usr/bin/deno",
        "/usr/local/bin/deno",
        ...(home ? [join(home, ".deno", "bin", "deno")] : []),
      ]
    ) {
      if ((await Deno.stat(binary).catch(() => undefined))?.isFile) {
        return {
          executable: await Deno.realPath(binary),
          args: ["lsp"],
          language: js[extension],
        };
      }
    }
  }
  const languages: Record<string, [string, string, string[]]> = {
    c: ["clangd", "c", []],
    cpp: ["clangd", "cpp", []],
    h: ["clangd", "cpp", []],
    hpp: ["clangd", "cpp", []],
    cc: ["clangd", "cpp", []],
    cxx: ["clangd", "cpp", []],
    rs: ["rust-analyzer", "rust", []],
    go: ["gopls", "go", []],
    py: ["pylsp", "python", []],
  };
  if (!Object.hasOwn(languages, extension)) return;
  const [name, language, args] = languages[extension];
  const executable = "/usr/bin/" + name;
  if ((await Deno.stat(executable).catch(() => undefined))?.isFile) {
    return { executable, language, args };
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const frameLimit = 4 * 1024 * 1024;

interface RpcMessage {
  id?: number | string;
  method?: string;
  result?: unknown;
  error?: { message: string };
  params?: { uri?: string; diagnostics?: unknown[] };
}

async function* messages(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<RpcMessage> {
  let buffer = new Uint8Array(0);
  let expected: number | undefined;
  for await (const chunk of stream) {
    const combined = new Uint8Array(buffer.length + chunk.length);
    combined.set(buffer);
    combined.set(chunk, buffer.length);
    buffer = combined;
    while (buffer.length) {
      if (expected === undefined) {
        const header = decoder.decode(buffer.subarray(0, 4096));
        const end = header.indexOf("\r\n\r\n");
        if (end < 0 && buffer.length < 4096) break;
        const match = /^Content-Length:\s*(\d+)\s*$/im.exec(
          header.slice(0, end),
        );
        if (end === -1 || !match || Number(match[1]) > frameLimit) {
          throw Error("Invalid language server frame.");
        }
        expected = Number(match[1]);
        buffer = buffer.subarray(end + 4);
      }
      if (buffer.length < expected) break;
      yield JSON.parse(decoder.decode(buffer.subarray(0, expected)));
      buffer = buffer.subarray(expected);
      expected = undefined;
    }
  }
  throw Error("The language server closed the connection.");
}

async function queryServer(
  child: Deno.ChildProcess,
  path: string,
  language: string,
  text: string,
  operation: keyof typeof methods,
  params: object,
) {
  const writer = child.stdin.getWriter();
  const replies = messages(child.stdout);
  async function send(message: object) {
    const body = encoder.encode(JSON.stringify({ jsonrpc: "2.0", ...message }));
    await writer.write(
      encoder.encode("Content-Length: " + body.length + "\r\n\r\n"),
    );
    await writer.write(body);
  }
  const uri = "file:///repo/" +
    path.split("/").map(encodeURIComponent).join("/");
  async function receive(id: number | "diagnostics"): Promise<unknown> {
    for (;;) {
      const { value, done } = await replies.next();
      if (done) throw Error("Language server disconnected.");
      if (value.method && value.id !== undefined) {
        await send({
          id: value.id,
          error: { code: -32601, message: "Client method unsupported" },
        });
      } else if (
        id === "diagnostics" &&
        value.method === "textDocument/publishDiagnostics" &&
        value.params?.uri === uri
      ) {
        return value.params.diagnostics;
      } else if (value.id === id) {
        if (value.error) {
          throw Error(
            "This language server could not perform the requested operation.",
          );
        }
        return value.result;
      }
    }
  }
  try {
    await send({
      id: 1,
      method: "initialize",
      params: {
        rootUri: "file:///repo",
        processId: null,
        capabilities: {
          textDocument: { publishDiagnostics: {}, diagnostic: {} },
        },
        workspaceFolders: [{ name: "repo", uri: "file:///repo" }],
        initializationOptions: { enable: true },
      },
    });
    const init = await receive(1) as {
      capabilities?: { diagnosticProvider?: unknown };
    } | null;
    await send({ method: "initialized", params: {} });
    await send({
      method: "textDocument/didOpen",
      params: { textDocument: { uri, languageId: language, version: 1, text } },
    });
    if (
      operation === "diagnostics" && !init?.capabilities?.diagnosticProvider
    ) return await receive("diagnostics");
    await send({
      id: 2,
      method: methods[operation],
      params: {
        ...(operation !== "workspaceSymbols" && { textDocument: { uri } }),
        ...params,
      },
    });
    return await receive(2);
  } finally {
    writer.releaseLock();
    await replies.return(undefined);
  }
}

/** The runtime supplies only files admitted by the caller's classification and read policies. */
export async function runCodeLsp(
  _repository: string,
  input: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
  snapshot?: JailSnapshot,
): Promise<string> {
  const { path, operation, line, column } = input;
  if (
    !isCodingPath(path) || typeof operation !== "string" ||
    !Object.hasOwn(methods, operation)
  ) return "Choose a repository file and an LSP operation.";
  const file = snapshot?.files.find((item) => item.path === path);
  if (!snapshot || !file || file.data.length > frameLimit) {
    return "The source file is unavailable in the authorized workspace snapshot.";
  }
  const positional = !["symbols", "workspaceSymbols", "diagnostics"].includes(
    operation,
  );
  const position = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 1;
  if (positional && (!position(line) || !position(column))) {
    return "Supply a one-based line and column.";
  }
  if (Deno.build.os !== "linux") {
    return "The local language server requires Linux workspace isolation.";
  }
  const server = await selectServer(path);
  if (!server) {
    return "No supported language server is installed for this file.";
  }
  const lifetime = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(signal ? [signal] : []),
  ]);
  const stage = await Deno.makeTempDir({
    dir: "/dev/shm",
    prefix: "triggerfish-lsp-",
  });
  try {
    for (const item of snapshot.files) {
      lifetime.throwIfAborted();
      if (!isCodingPath(item.path)) throw Error("Invalid snapshot file.");
      const target = join(stage, item.path);
      await Deno.mkdir(dirname(target), { recursive: true, mode: 0o700 });
      await Deno.writeFile(target, item.data, {
        createNew: true,
        mode: 0o600,
        signal: lifetime,
      });
    }
    // Expose the selected server, the system runtime and this invocation's read-only files.
    // Project settings and compiler plugins execute inside the same empty network namespace.
    const child = new Deno.Command("/usr/bin/bwrap", {
      clearEnv: true,
      signal: lifetime,
      args: [
        "--unshare-all",
        "--unshare-user",
        "--disable-userns",
        "--die-with-parent",
        "--new-session",
        "--cap-drop",
        "ALL",
        "--ro-bind",
        "/usr",
        "/usr",
        "--ro-bind",
        "/bin",
        "/bin",
        "--ro-bind-try",
        "/lib",
        "/lib",
        "--ro-bind-try",
        "/lib64",
        "/lib64",
        "--ro-bind",
        server.executable,
        "/tool/server",
        "--ro-bind",
        stage,
        "/repo",
        "--proc",
        "/proc",
        "--dev",
        "/dev",
        "--size",
        "134217728",
        "--tmpfs",
        "/tmp",
        "--remount-ro",
        "/",
        "--chdir",
        "/repo",
        "--setenv",
        "HOME",
        "/tmp",
        "--setenv",
        "PATH",
        "/usr/bin:/bin",
        "--setenv",
        "DENO_DIR",
        "/tmp/deno",
        "--",
        "/tool/server",
        ...server.args,
      ],
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    try {
      const result = await queryServer(
        child,
        path,
        server.language,
        decoder.decode(file.data),
        operation as keyof typeof methods,
        {
          ...(positional &&
            {
              position: {
                line: Number(line) - 1,
                character: Number(column) - 1,
              },
            }),
          ...(operation === "references" &&
            { context: { includeDeclaration: true } }),
          ...(operation === "workspaceSymbols" &&
            { query: String(input.query ?? "").slice(0, 256) }),
        },
      );
      return redactCredentialText(
        JSON.stringify(result ?? null).slice(0, 64_000),
      );
    } finally {
      try {
        child.kill("SIGKILL");
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
      await child.status;
      await child.stdin.close().catch(() => {});
    }
  } catch (err) {
    if (signal?.aborted) throw err;
    return lifetime.aborted
      ? "The language server timed out."
      : "The language server could not complete this request in the workspace sandbox.";
  } finally {
    await Deno.remove(stage, { recursive: true });
  }
}
