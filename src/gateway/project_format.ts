/** @module gateway/project_format */

import { basename, dirname, extname } from "@std/path";
import { parse } from "@std/toml";
import { jailProcessIsolationArgs } from "../exec/jail_command.ts";
import { applyFileEdits, parseFileEdits } from "../exec/sandbox/file_edits.ts";
import {
  discoverProjectClangFormat,
  discoverProjectDeno,
  discoverProjectGofmt,
  discoverProjectRustfmt,
} from "../exec/project_toolchains.ts";
import { projectPath, readProjectText } from "./project_instructions.ts";

/**
 * Extensions handled by `deno fmt`: the upstream web-formatter extensions that
 * the runtime formats stably with `--no-config`. Unlisted extensions are never
 * formatted.
 */
const denoExtensions = new Set([
  "css",
  "scss",
  "less",
  "html",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "ts",
  "tsx",
  "mts",
  "cts",
  "json",
  "jsonc",
  "md",
  "yaml",
  "yml",
]);
const maxBytes = 128 * 1024;
const timeoutMs = 4000;
const bom = "\uFEFF";
const maxManifestBytes = 32 * 1024;
const maxCargoDepth = 16;
type RustEdition = "2015" | "2018" | "2021" | "2024";
/** C-family extensions upstream routes to clang-format (case-sensitive). */
const clangExtensions = new Set([
  "c",
  "cc",
  "cpp",
  "cxx",
  "c++",
  "h",
  "hh",
  "hpp",
  "hxx",
  "h++",
  "ino",
  "C",
  "H",
]);
/** Reproducible predefined clang-format styles, keyed case-insensitively. */
const clangStyles = new Map([
  ["llvm", "LLVM"],
  ["google", "Google"],
  ["chromium", "Chromium"],
  ["mozilla", "Mozilla"],
  ["webkit", "WebKit"],
  ["microsoft", "Microsoft"],
  ["gnu", "GNU"],
]);
const maxClangConfigBytes = 4 * 1024;
const maxClangDepth = 16;

interface FormatterCheckout {
  readonly root: string;
  readonly authorizeRead: (path: string) => Promise<boolean>;
}

/**
 * Accept only a configuration that names one predefined style and nothing
 * else. Any other key, nesting, language section, or inheritance declines,
 * so the repository file is never passed to or interpreted by clang-format.
 */
function clangStyleName(contents: string): string | undefined {
  let style: string | undefined;
  let started = false;
  for (const raw of contents.split(/\r?\n/)) {
    const line = raw.replace(/(?:^|\s)#.*$/, "").trimEnd();
    if (!line) continue;
    if (line === "---" && !started) {
      started = true;
      continue;
    }
    if (line === "..." && style) {
      started = true;
      continue;
    }
    const match = /^BasedOnStyle[ \t]*:[ \t]*(["']?)([A-Za-z]+)\1$/.exec(line);
    if (!match || style) return;
    style = clangStyles.get(match[2].toLowerCase());
    if (!style) return;
    started = true;
  }
  return style;
}

/**
 * Find the nearest independently authorized `.clang-format` above a path and
 * return its predefined style. A nearer `_clang-format`, a sibling of both
 * names, or any unreadable, linked, oversized, or unauthorized candidate
 * declines formatting.
 */
async function clangStyle(
  relative: string,
  checkout: FormatterCheckout,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const directories = dirname(relative).split("/").filter((part) =>
    part !== "."
  );
  if (directories.length > maxClangDepth) return;
  const { root, authorizeRead } = checkout;
  for (let depth = directories.length; depth >= 0; depth--) {
    const parent = directories.slice(0, depth);
    let config: string | undefined;
    for (const name of [".clang-format", "_clang-format"]) {
      signal?.throwIfAborted();
      const candidate = [...parent, name].join("/");
      if (!await authorizeRead(candidate)) return;
      const path = await projectPath(root, candidate, true);
      const present = await Deno.lstat(path).then(
        () => true,
        (error) => {
          if (error instanceof Deno.errors.NotFound) return false;
          throw error;
        },
      );
      if (!present) continue;
      if (name !== ".clang-format") return;
      config = candidate;
    }
    if (!config) continue;
    const contents = await readProjectText(root, config, maxClangConfigBytes);
    if (!await authorizeRead(config)) return;
    signal?.throwIfAborted();
    return clangStyleName(contents);
  }
}

/** Only an unambiguous, independently authorized local crate can select an edition. */
async function rustEdition(
  relative: string,
  checkout: FormatterCheckout,
  signal?: AbortSignal,
): Promise<RustEdition | undefined> {
  const directories = dirname(relative).split("/").filter((part) =>
    part !== "."
  );
  if (directories.length > maxCargoDepth) return;
  const { root, authorizeRead } = checkout;
  let manifest: string | undefined;
  for (let depth = directories.length; depth >= 0; depth--) {
    const parent = directories.slice(0, depth);
    for (const name of ["rustfmt.toml", ".rustfmt.toml", "Cargo.toml"]) {
      signal?.throwIfAborted();
      const candidate = [...parent, name].join("/");
      if (!await authorizeRead(candidate)) return;
      const path = await projectPath(root, candidate, true);
      const present = await Deno.lstat(path).then(
        () => true,
        (error) => {
          if (error instanceof Deno.errors.NotFound) return false;
          throw error;
        },
      );
      if (!present) continue;
      // Never interpret or pass a repository formatter configuration. An
      // additional manifest can change ownership of a nested source file.
      if (name !== "Cargo.toml" || manifest) return;
      manifest = candidate;
    }
  }
  if (!manifest) return "2015";
  const contents = await readProjectText(root, manifest, maxManifestBytes);
  if (!await authorizeRead(manifest)) return;
  signal?.throwIfAborted();
  const cargo = parse(contents);
  const pkg = cargo.package;
  if (
    cargo.workspace !== undefined || !pkg || typeof pkg !== "object" ||
    !("name" in pkg) || typeof pkg.name !== "string" || !pkg.name ||
    "workspace" in pkg
  ) return;
  const edition = "edition" in pkg ? pkg.edition : "2015";
  for (const name of ["lib", "bin", "example", "test", "bench"]) {
    const targets = cargo[name];
    if ((Array.isArray(targets) ? targets : [targets]).some((target) =>
      target && typeof target === "object" && "edition" in target &&
      target.edition !== edition
    )) return;
  }
  if (
    edition === "2015" || edition === "2018" || edition === "2021" ||
    edition === "2024"
  ) {
    return edition;
  }
}

interface Formatter {
  readonly executable: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
}

/** Whether a checkout path has a formatter, without probing any binary. */
export function isProjectFormatPath(relative: string): boolean {
  const extension = extname(relative).slice(1);
  return extension === "go" || extension === "rs" ||
    denoExtensions.has(extension) || clangExtensions.has(extension);
}

async function resolveFormatter(
  extension: string,
  signal?: AbortSignal,
  edition?: RustEdition,
  style?: string,
): Promise<Formatter | undefined> {
  if (clangExtensions.has(extension)) {
    if (!style || !clangStyles.has(style.toLowerCase())) return;
    const executable = await discoverProjectClangFormat(signal);
    return executable
      ? {
        executable,
        // A predefined style never searches for or reads configuration files;
        // the assumed name only selects the language and is never opened.
        args: [
          `--style=${style}`,
          `--assume-filename=/empty/stdin.${extension}`,
        ],
        env: {},
      }
      : undefined;
  }
  if (extension === "go") {
    // Only the gofmt beside the validated offline-build Go root is trusted.
    const executable = await discoverProjectGofmt(signal);
    return executable ? { executable, args: [], env: {} } : undefined;
  }
  if (extension === "rs") {
    if (!edition) return;
    signal?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const discovery = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const rustfmt = await discoverProjectRustfmt(discovery);
    signal?.throwIfAborted();
    if (!rustfmt || discovery.aborted) return;
    return {
      executable: "/usr/bin/prlimit",
      args: [
        "--as=805306368",
        "--cpu=3",
        "--core=0",
        "--",
        "/usr/bin/bwrap",
        ...jailProcessIsolationArgs(true),
        ...rustfmt.mounts.flatMap((
          { host, jail },
        ) => ["--ro-bind", host, jail]),
        "--dir",
        "/empty",
        "--chdir",
        "/empty",
        "--remount-ro",
        "/",
        "--setenv",
        "HOME",
        "/empty",
        "--setenv",
        "XDG_CONFIG_HOME",
        "/empty",
        "--setenv",
        "LD_LIBRARY_PATH",
        "/system:/tools/rust/lib",
        "--",
        rustfmt.executable,
        "--emit",
        "stdout",
        // Stdin mode parses only the supplied text and skips external modules.
        "--edition",
        edition,
      ],
      env: {},
    };
  }
  if (!denoExtensions.has(extension)) return;
  const deno = await discoverProjectDeno(signal);
  // A gateway launched by Deno already runs a trusted interpreter. This also
  // supports source installations on platforms without Linux toolchain discovery.
  const runtime = Deno.execPath();
  const executable = deno?.executable ??
    (/^deno(?:\.exe)?$/i.test(basename(runtime)) ? runtime : undefined);
  return executable
    ? {
      executable,
      args: ["fmt", "--no-config", "--ext", extension, "-"],
      env: { NO_COLOR: "1", DENO_NO_UPDATE_CHECK: "1" },
    }
    : undefined;
}

/** Run one formatter over stdin with a cleared environment and bounded output. */
async function runFormatter(
  formatter: Formatter,
  payload: Uint8Array,
  signal?: AbortSignal,
): Promise<Uint8Array | undefined> {
  const timeout = AbortSignal.timeout(timeoutMs);
  const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const child = new Deno.Command(formatter.executable, {
    args: [...formatter.args],
    // Never execute with the checkout as the working directory.
    cwd: "/",
    clearEnv: true,
    env: { ...formatter.env },
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
    signal: stop,
  }).spawn();
  const writing = (async () => {
    const writer = child.stdin.getWriter();
    try {
      await writer.write(payload);
    } finally {
      await writer.close().catch(() => {});
    }
  })().catch(() => {});
  const chunks: Uint8Array[] = [];
  let size = 0;
  let overflow = false;
  const reader = child.stdout.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        overflow = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Already exited.
        }
        break;
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const [status] = await Promise.all([child.status, writing]);
  if (overflow || !status.success) return;
  const output = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.length;
  }
  return output;
}

/**
 * Format one proposed file text, or return undefined to leave it unchanged.
 * A leading BOM is kept as the proposed text had it; line endings are the
 * formatter's own output.
 */
async function formatText(
  relative: string,
  text: string,
  signal?: AbortSignal,
  checkout?: FormatterCheckout,
  clangCheckout: FormatterCheckout | undefined = checkout,
): Promise<string | undefined> {
  const extension = extname(relative).slice(1);
  if (extension === "rs") signal?.throwIfAborted();
  const clang = clangExtensions.has(extension);
  if (!isProjectFormatPath(relative) || text.length > maxBytes) return;
  const hadBom = text.startsWith(bom);
  const body = hadBom ? text.slice(1) : text;
  const payload = new TextEncoder().encode(body);
  if (payload.length > maxBytes) return;
  try {
    const edition = extension === "rs"
      ? checkout ? await rustEdition(relative, checkout, signal) : "2015"
      : undefined;
    if (clang && !clangCheckout) return;
    const style = clang
      ? await clangStyle(relative, clangCheckout!, signal)
      : undefined;
    if (clang && !style) return;
    const formatter = await resolveFormatter(extension, signal, edition, style);
    signal?.throwIfAborted();
    if (!formatter) return;
    const result = await runFormatter(formatter, payload, signal);
    signal?.throwIfAborted();
    if (!result) return;
    if (
      extension === "rs" && checkout &&
      await rustEdition(relative, checkout, signal) !== edition
    ) return;
    // The configuration must still select the same style after formatting.
    if (clang && await clangStyle(relative, clangCheckout!, signal) !== style) {
      return;
    }
    signal?.throwIfAborted();
    const formatted = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(result);
    if (formatted.includes("\0")) return;
    return hadBom && !formatted.startsWith(bom) ? bom + formatted : formatted;
  } catch {
    signal?.throwIfAborted();
    return;
  }
}

/**
 * Format the final proposed text of a patch path before it is journaled.
 * Returns the text unchanged for unsupported paths or an unavailable or
 * failing trusted formatter. Throws only when the caller's signal aborts.
 */
export async function projectFormattedText(
  relative: string,
  text: string,
  signal?: AbortSignal,
  checkout?: FormatterCheckout,
): Promise<string> {
  return await formatText(relative, text, signal, checkout) ?? text;
}

/** Format a proposed edit through stdin before the sandbox commits it. */
export async function projectFormattedInput(
  root: string,
  relative: string,
  tool: "write_file" | "edit_file",
  input: Record<string, unknown>,
  signal?: AbortSignal,
  authorizeRead?: FormatterCheckout["authorizeRead"],
) {
  if (!isProjectFormatPath(relative)) return input;
  const rust = extname(relative) === ".rs";
  const clang = clangExtensions.has(extname(relative).slice(1));
  if (rust || (clang && authorizeRead)) {
    signal?.throwIfAborted();
    if (!authorizeRead) return input;
    if (tool === "edit_file") {
      const authorized = await authorizeRead(relative).catch(() => false);
      signal?.throwIfAborted();
      if (!authorized) return input;
    }
  }
  let previous: string | undefined;
  let proposed = input.content;
  if (tool === "edit_file") {
    const edits = parseFileEdits(input);
    if (!edits.ok) return input;
    previous = await readProjectText(root, relative, maxBytes).catch(() =>
      undefined
    );
    if (rust || (clang && authorizeRead)) {
      const authorized = await authorizeRead!(relative).catch(() => false);
      signal?.throwIfAborted();
      if (!authorized) return input;
    }
    if (previous === undefined) return input;
    const changed = applyFileEdits(previous, edits.value);
    if (!changed.ok) return input;
    proposed = changed.value;
  }
  if (typeof proposed !== "string") return input;
  const formatted = await formatText(
    relative,
    proposed,
    signal,
    authorizeRead && { root, authorizeRead },
    // Without a scoped authorizer the caller vouches for the whole checkout;
    // the bounded, link-free reads below still apply.
    { root, authorizeRead: authorizeRead ?? (() => Promise.resolve(true)) },
  );
  if (formatted === undefined) return input;
  if (previous === undefined) return { ...input, content: formatted };
  // The whole original file is the exact precondition for the formatted edit.
  return { path: input.path, old_text: previous, new_text: formatted };
}
