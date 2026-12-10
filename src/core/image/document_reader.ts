/// <reference lib="dom" />
/**
 * Validates document requests and supervises the disposable parser worker.
 *
 * @module
 */

import { basename, fromFileUrl } from "@std/path";
import {
  type DocumentRequest,
  type DocumentResult,
  runDocumentWorker,
} from "./document_processing.ts";

const maxRequestBytes = 15 * 1024 * 1024;
const maxDecoderMemory = 512 * 1024 * 1024;

/** Runs in a disposable process. The parser itself has no filesystem or network permissions. */
export async function runDocumentReader(): Promise<void> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of Deno.stdin.readable) {
    size += chunk.length;
    if (size > maxRequestBytes) {
      throw Error("Attachment exceeds the document size limit.");
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  const request: DocumentRequest = JSON.parse(new TextDecoder().decode(bytes));
  if (
    request.mode !== "read" || typeof request.data !== "string" ||
    !Number.isSafeInteger(request.textLimit) || request.textLimit < 0 ||
    request.textLimit > 24_000 ||
    !Number.isSafeInteger(request.imageLimit) || request.imageLimit < 0 ||
    request.imageLimit > 4 * 1024 * 1024
  ) {
    throw Error("Invalid document budget.");
  }
  const font = request.data.startsWith("JVBERi0")
    ? undefined
    : await Deno.readFile(
      new URL("./fonts/LiberationSans-Regular.ttf", import.meta.url),
    );
  const svgWasm = request.name?.toLowerCase().endsWith(".svg")
    ? await Deno.readFile(new URL("./assets/resvg.wasm", import.meta.url))
    : undefined;
  const worker = new Worker(
    new URL("./document_worker.ts", import.meta.url).href,
    {
      type: "module",
      deno: { permissions: "none" },
    },
  );
  const baseline = Deno.memoryUsage().rss;
  const limit = setInterval(() => {
    if (Deno.memoryUsage().rss - baseline > maxDecoderMemory) Deno.exit(1);
  }, 25);
  try {
    const result = await runDocumentWorker(worker, {
      ...request,
      font,
      svgWasm,
    });
    const output = new TextEncoder().encode(JSON.stringify(result));
    let written = 0;
    while (written < output.length) {
      written += await Deno.stdout.write(output.subarray(written));
    }
  } finally {
    clearInterval(limit);
  }
}

/** Keep native allocator failure, parser timeouts and competing parses out of the gateway process. */
export function inspectDocumentBytes(
  request: DocumentRequest,
  signal?: AbortSignal,
): Promise<DocumentResult> {
  return navigator.locks.request(
    "triggerfish.document-decoder",
    { signal },
    async () => {
      signal?.throwIfAborted();
      const exe = Deno.execPath();
      const source = /^deno(?:\.exe)?$/i.test(basename(exe));
      const args = source
        ? [
          "run",
          "--cached-only",
          "--no-prompt",
          "--config",
          fromFileUrl(new URL("../../../deno.json", import.meta.url)),
          "--allow-read=" + fromFileUrl(new URL("./", import.meta.url)),
          "--unstable-worker-options",
          fromFileUrl(import.meta.url),
        ]
        : ["--document-reader"];
      const env: Record<string, string> = {};
      for (
        const key of [
          "SystemRoot",
          "WINDIR",
          "HOME",
          "USERPROFILE",
          "DENO_DIR",
          "XDG_CACHE_HOME",
          "LOCALAPPDATA",
          "PATH",
        ]
      ) {
        const value = Deno.env.get(key);
        if (value) env[key] = value;
      }
      const child = new Deno.Command(exe, {
        args,
        clearEnv: true,
        env,
        stdin: "piped",
        stdout: "piped",
        stderr: "null",
      }).spawn();
      const kill = () => {
        try {
          child.kill("SIGKILL");
        } catch { /* Already exited. */ }
      };
      const deadline = setTimeout(kill, 45_000);
      signal?.addEventListener("abort", kill, { once: true });
      const writer = child.stdin.getWriter();
      try {
        const writing = (async () => {
          try {
            await writer.write(
              new TextEncoder().encode(JSON.stringify(request)),
            );
          } finally {
            await writer.close();
          }
        })();
        const [output] = await Promise.all([child.output(), writing]);
        signal?.throwIfAborted();
        if (!output.success) {
          throw Error(
            "Document exceeds the available decoding resources.",
          );
        }
        return JSON.parse(
          new TextDecoder().decode(output.stdout),
        ) as DocumentResult;
      } finally {
        clearTimeout(deadline);
        signal?.removeEventListener("abort", kill);
        kill();
        await child.status;
      }
    },
  );
}

if (import.meta.main) await runDocumentReader();
