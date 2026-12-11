/** Discover package-managed build runtimes without consulting checkout paths or shell state. */
import { dirname, join } from "@std/path";

const linuxbrew = "/home/linuxbrew/.linuxbrew";
const elfMagic = [0x7f, 0x45, 0x4c, 0x46];
const goArch = { x86_64: "amd64", aarch64: "arm64" } as const;
const systemLibDirs = [
  "/usr/lib64",
  "/usr/lib",
  "/usr/lib/x86_64-linux-gnu",
  "/usr/lib/aarch64-linux-gnu",
];
const libraryNames = /^[a-zA-Z0-9_+-][a-zA-Z0-9_.+-]{0,127}$/;
const brewDenoLibraries: Readonly<Record<string, string>> = {
  "libz.so.1": "zlib-ng-compat",
  "libffi.so.8": "libffi",
  "liblcms2.so.2": "little-cms2",
  "libsqlite3.so.0": "sqlite",
  "libgcc_s.so.1": "gcc",
  "libstdc++.so.6": "gcc",
  "libc.so.6": "glibc",
  "libm.so.6": "glibc",
  "libpthread.so.0": "glibc",
  "libdl.so.2": "glibc",
  "librt.so.1": "glibc",
  "ld-linux-x86-64.so.2": "glibc",
  "ld-linux-aarch64.so.1": "glibc",
};

export interface ProjectToolchains {
  readonly deno?: {
    readonly executable: string;
    readonly brewFiles?: readonly { host: string; jail: string }[];
  };
  readonly esbuild?: string;
  readonly rust?: {
    readonly mounts: readonly { host: string; jail: string }[];
  };
  readonly go?: {
    readonly executable: string;
    readonly source: string;
    readonly compiler: string;
    readonly include: string;
    readonly architecture: string;
    readonly goEnv?: string;
    readonly runtime: readonly {
      readonly name: "time" | "wasm" | "fips140";
      readonly path: string;
    }[];
  };
}

function under(root: string, path: string) {
  return path.startsWith(root + "/");
}

async function canonicalFile(
  path: string,
  allowed: (resolved: string) => boolean,
  executable = false,
) {
  try {
    const resolved = await Deno.realPath(path);
    if (!allowed(resolved)) return;
    const info = await Deno.stat(resolved);
    if (!info.isFile || ((info.mode ?? 0) & 0o002)) return;
    if (executable) {
      if (!((info.mode ?? 0) & 0o111)) return;
      using file = await Deno.open(resolved, { read: true });
      const magic = new Uint8Array(elfMagic.length);
      if (
        await file.read(magic) !== elfMagic.length ||
        !elfMagic.every((byte, index) => magic[index] === byte)
      ) return;
    }
    return resolved;
  } catch {
    return;
  }
}

function brewFormula(file: string, root: string, formula: string): boolean {
  const cellar = join(root, "Cellar", formula);
  if (!under(cellar, file)) return false;
  const [version, ...entry] = file.slice(cellar.length + 1).split("/");
  return /^[0-9][a-zA-Z0-9._+-]*$/.test(version) && entry.length > 0;
}

async function brewRoot() {
  const root = await Deno.realPath(linuxbrew).catch(() => undefined);
  if (root === linuxbrew || root === "/var/home/linuxbrew/.linuxbrew") {
    return root;
  }
}

async function elfLinkage(file: string, signal?: AbortSignal) {
  try {
    const result = await new Deno.Command("/usr/bin/readelf", {
      args: ["--program-headers", "--dynamic", "--wide", "--", file],
      cwd: "/",
      clearEnv: true,
      env: { LC_ALL: "C" },
      stdout: "piped",
      stderr: "null",
      signal,
    }).output();
    if (!result.success) return;
    const text = new TextDecoder().decode(result.stdout);
    return {
      interpreter: /Requesting program interpreter: ([^\]]+)\]/.exec(text)?.[1],
      needed: [...text.matchAll(/Shared library: \[([^\]]+)\]/g)].map((match) =>
        match[1]
      ),
      paths: [...text.matchAll(/Library (?:rpath|runpath): \[([^\]]+)\]/g)]
        .flatMap((match) => match[1].split(":"))
        .filter((path) =>
          under(linuxbrew, path) &&
          !path.split("/").some((part) => part === ".." || part === ".")
        ),
    };
  } catch {
    return;
  }
}

async function discoverBrewDeno(
  root: string,
  signal?: AbortSignal,
): Promise<ProjectToolchains["deno"]> {
  const executable = await canonicalFile(
    join(linuxbrew, "opt/deno/bin/deno"),
    (path) => brewFormula(path, root, "deno") && path.endsWith("/bin/deno"),
    true,
  );
  if (!executable) return;
  const link = await elfLinkage(executable, signal);
  if (!link) return;
  const systemLib = (path: string) =>
    systemLibDirs.some((dir) => under(dir, path));
  const files = new Map<string, string>();
  if (link.interpreter && under(linuxbrew, link.interpreter)) {
    if (
      ![
        join(linuxbrew, "lib/ld.so"),
        join(linuxbrew, "lib/ld-linux-x86-64.so.2"),
        join(linuxbrew, "lib/ld-linux-aarch64.so.1"),
      ].includes(link.interpreter)
    ) return;
    const loader = await canonicalFile(
      link.interpreter,
      (path) => systemLib(path) || brewFormula(path, root, "glibc"),
      true,
    );
    if (!loader) return;
    files.set(link.interpreter, loader);
  } else if (
    link.interpreter &&
    !/^\/(?:usr\/)?lib(?:64)?\/[a-zA-Z0-9_./+-]+$/.test(link.interpreter)
  ) return;
  const visited = new Set<string>();
  async function load(
    needed: readonly string[],
    paths: readonly string[],
  ): Promise<boolean> {
    for (const name of needed) {
      if (!libraryNames.test(name) || visited.size >= 32) return false;
      if (visited.has(name)) continue;
      visited.add(name);
      const formula = Object.hasOwn(brewDenoLibraries, name)
        ? brewDenoLibraries[name]
        : undefined;
      let found = false;
      if (formula) {
        for (const path of paths) {
          const jail = join(path, name);
          const host = await canonicalFile(
            jail,
            (file) => brewFormula(file, root, formula),
          );
          if (!host) continue;
          const dependency = await elfLinkage(host, signal);
          if (
            !dependency ||
            !await load(dependency.needed, [
              ...new Set([...dependency.paths, ...paths]),
            ])
          ) return false;
          files.set(jail, host);
          found = true;
          break;
        }
      }
      // The existing system runtime mount already exposes these libraries.
      if (
        !found &&
        !(await Promise.all(
          systemLibDirs.map(async (dir) =>
            await canonicalFile(join(dir, name), systemLib)
          ),
        )).some(Boolean)
      ) return false;
    }
    return true;
  }
  if (!await load(link.needed, link.paths)) return;
  return {
    executable,
    brewFiles: [...files].map(([jail, host]) => ({ jail, host })),
  };
}

async function discoverDeno(
  brew: string | undefined,
  signal?: AbortSignal,
): Promise<ProjectToolchains["deno"]> {
  const system = await canonicalFile(
    "/usr/bin/deno",
    (path) => path === "/usr/bin/deno" || under("/usr/lib/deno", path),
    true,
  ) ??
    await canonicalFile(
      "/usr/local/bin/deno",
      (path) =>
        path === "/usr/local/bin/deno" || under("/usr/local/lib/deno", path),
      true,
    );
  if (system) return { executable: system };
  if (brew) {
    const installed = await discoverBrewDeno(brew, signal);
    if (installed) return installed;
  }
  // Triggerfish's source installer puts Deno in this exact per-user location.
  const home = Deno.env.get("HOME");
  const userRoot = home?.startsWith("/")
    ? await Deno.realPath(home).catch(() => undefined)
    : undefined;
  if (!userRoot || userRoot === "/") return;
  const path = join(userRoot, ".deno/bin/deno");
  const executable = await canonicalFile(
    path,
    (resolved) => resolved === path,
    true,
  );
  return executable ? { executable } : undefined;
}

async function discoverGo(
  brew: string | undefined,
): Promise<ProjectToolchains["go"]> {
  const architecture = goArch[Deno.build.arch];
  if (!architecture) return;
  const isGoExecutable = (path: string) =>
    /^\/usr\/(?:local\/go|lib(?:64)?\/(?:golang|go(?:-[0-9]+\.[0-9]+)?))\/bin\/go$/
      .test(path);
  const paths = [
    "/usr/bin/go",
    "/usr/local/bin/go",
    "/usr/local/go/bin/go",
    "/usr/lib/golang/bin/go",
    "/usr/lib/go/bin/go",
    ...(brew ? [join(linuxbrew, "opt/go/libexec/bin/go")] : []),
  ];
  for (const path of paths) {
    const executable = await canonicalFile(
      path,
      (resolved) =>
        isGoExecutable(resolved) ||
        (!!brew && brewFormula(resolved, brew, "go") &&
          resolved.endsWith("/libexec/bin/go")),
      true,
    );
    if (!executable) continue;
    const root = dirname(dirname(executable));
    const directory = async (relative: string) => {
      const candidate = join(root, relative);
      return await Deno.realPath(candidate).then(async (resolved) =>
        resolved === candidate && (await Deno.stat(resolved)).isDirectory
          ? resolved
          : undefined
      ).catch(() => undefined);
    };
    const source = await directory("src");
    const compiler = await directory(`pkg/tool/linux_${architecture}`);
    const include = await directory("pkg/include");
    if (
      !source || !compiler || !include ||
      !await canonicalFile(
        join(compiler, "compile"),
        (file) => file === join(compiler, "compile"),
        true,
      ) ||
      !await canonicalFile(
        join(compiler, "link"),
        (file) => file === join(compiler, "link"),
        true,
      )
    ) continue;
    const runtime = [];
    for (const name of ["time", "wasm", "fips140"] as const) {
      const path = await directory("lib/" + name);
      if (path) runtime.push({ name, path });
    }
    const goEnv = join(root, "go.env");
    return {
      executable,
      source,
      compiler,
      include,
      architecture,
      runtime,
      goEnv: await canonicalFile(goEnv, (file) => file === goEnv),
    };
  }
}

async function discoverEsbuild(brew: string | undefined, signal?: AbortSignal) {
  const executable = await canonicalFile(
    "/usr/bin/esbuild",
    (path) => path === "/usr/bin/esbuild",
    true,
  ) ??
    await canonicalFile(
      "/usr/local/bin/esbuild",
      (path) => path === "/usr/local/bin/esbuild",
      true,
    ) ??
    (brew &&
      await canonicalFile(
        join(linuxbrew, "bin/esbuild"),
        (path) =>
          (brewFormula(path, brew, "esbuild") &&
            path.endsWith("/bin/esbuild")) ||
          path === join(brew, "lib/node_modules/esbuild/bin/esbuild"),
        true,
      ));
  if (!executable) return;
  const linker = await elfLinkage(executable, signal);
  // This optional compiler is a standalone ELF artifact. It never imports npm.
  if (linker && !linker.interpreter && !linker.needed.length) return executable;
}

const rustTargets = {
  x86_64: "x86_64-unknown-linux-gnu",
  aarch64: "aarch64-unknown-linux-gnu",
} as const;

async function stableRustRoot() {
  const target = rustTargets[Deno.build.arch];
  const home = Deno.env.get("HOME");
  if (!target || !home?.startsWith("/")) return;
  const user = await Deno.realPath(home).catch(() => undefined);
  if (!user || user === "/") return;
  return { target, root: join(user, ".rustup/toolchains", "stable-" + target) };
}

/** Use installed stable binaries directly, without exposing rustup or Cargo state. */
async function discoverRust(
  signal?: AbortSignal,
): Promise<ProjectToolchains["rust"]> {
  const installation = await stableRustRoot();
  if (!installation) return;
  const { root, target } = installation;
  const targetRoot = join("lib/rustlib", target);
  const targetLib = join(root, targetRoot, "lib");
  const linkers = [
    join(targetRoot, "bin/rust-lld"),
    join(targetRoot, "bin/gcc-ld/ld.lld"),
  ];
  const files = new Map<string, string>();

  async function need(path: string, executable = false): Promise<boolean> {
    if (files.has(path)) return true;
    if (files.size >= 32) return false;
    const location = join(root, path);
    const host = await canonicalFile(
      location,
      (resolved) => resolved === location,
      executable,
    );
    if (!host || ((await Deno.stat(host)).mode ?? 0) & 0o022) return false;
    const linkage = await elfLinkage(host, signal);
    if (
      !linkage || (linkage.interpreter &&
        !/^\/(?:usr\/)?lib(?:64)?\/[a-zA-Z0-9_./+-]+$/.test(
          linkage.interpreter,
        ))
    ) return false;
    files.set(path, host);
    for (const name of linkage.needed) {
      if (!libraryNames.test(name)) return false;
      if (/^(?:librustc_driver-|libLLVM.*rust-)/.test(name)) {
        if (!await need(join("lib", name))) return false;
      } else {
        const present = await Promise.all(
          systemLibDirs.map((dir) =>
            canonicalFile(
              join(dir, name),
              (resolved) => systemLibDirs.some((base) => under(base, resolved)),
            )
          ),
        );
        if (!present.some(Boolean)) return false;
      }
    }
    return true;
  }

  try {
    if (await Deno.realPath(targetLib) !== targetLib) return;
    const lib = await Deno.stat(targetLib);
    if (!lib.isDirectory || ((lib.mode ?? 0) & 0o022)) return;
    const libraries: string[] = [];
    for await (const entry of Deno.readDir(targetLib)) {
      signal?.throwIfAborted();
      if (!/^lib[\w-]+\.(?:rlib|rmeta|so)$/.test(entry.name)) continue;
      if (!entry.isFile || libraries.length >= 256) return;
      const info = await Deno.lstat(join(targetLib, entry.name));
      if (!info.isFile || ((info.mode ?? 0) & 0o022)) return;
      libraries.push(entry.name);
    }
    if (
      !libraries.some((name) => /^libstd-[a-f0-9]+\.rlib$/.test(name)) ||
      !await need("bin/rustc", true) || !await need("bin/cargo", true)
    ) return;
    for (const linker of linkers) {
      const path = join(root, linker);
      if (
        await Deno.lstat(path).catch(() => undefined) &&
        !await need(linker, true)
      ) return;
    }
    for (const library of libraries) {
      files.set(join(targetRoot, "lib", library), join(targetLib, library));
    }
    return {
      mounts: [...files].map(([path, host]) => ({
        host,
        jail: join("/tools/rust", path),
      })),
    };
  } catch {
    return;
  }
}

/** Resolve only the trusted Deno runtime needed by an offline script. */
export async function discoverProjectDeno(signal?: AbortSignal) {
  if (Deno.build.os !== "linux") return;
  return await discoverDeno(await brewRoot(), signal);
}

/**
 * Resolve gofmt only from the same validated Go root the offline build uses.
 * The binary must be the exact `bin/gofmt` ELF beside that root's `go`.
 */
export async function discoverProjectGofmt(signal?: AbortSignal) {
  if (Deno.build.os !== "linux") return;
  const go = await discoverGo(await brewRoot());
  signal?.throwIfAborted();
  if (!go) return;
  const path = join(dirname(dirname(go.executable)), "bin/gofmt");
  return await canonicalFile(path, (resolved) => resolved === path, true);
}

/**
 * Resolve a package-installed clang-format ELF without consulting PATH, the
 * checkout, or shell state. Only distribution, `/usr/local`, and Homebrew
 * clang-format/llvm formula locations are accepted, and the canonical binary
 * must not be group or world writable.
 */
export async function discoverProjectClangFormat(signal?: AbortSignal) {
  if (Deno.build.os !== "linux") return;
  const brew = await brewRoot();
  const system = (path: string) =>
    path === "/usr/bin/clang-format" ||
    /^\/usr\/lib(?:64)?\/llvm(?:-?[0-9]{1,3})?\/bin\/clang-format$/.test(path);
  const candidates: [string, (resolved: string) => boolean][] = [
    ["/usr/bin/clang-format", system],
    ["/usr/local/bin/clang-format", (path) =>
      path === "/usr/local/bin/clang-format"],
  ];
  if (brew) {
    for (const formula of ["clang-format", "llvm"]) {
      candidates.push([
        join(linuxbrew, "opt", formula, "bin/clang-format"),
        (path) =>
          brewFormula(path, brew, formula) && path.endsWith("/bin/clang-format"),
      ]);
    }
  }
  for (const [path, allowed] of candidates) {
    signal?.throwIfAborted();
    const executable = await canonicalFile(path, allowed, true);
    if (!executable) continue;
    try {
      if (((await Deno.stat(executable)).mode ?? 0) & 0o022) continue;
    } catch {
      continue;
    }
    const linkage = await elfLinkage(executable, signal);
    if (!linkage) continue;
    const interpreter = linkage.interpreter;
    if (
      interpreter && (interpreter.includes("/../") ||
        !(/^\/(?:usr\/)?lib(?:64)?\/[a-zA-Z0-9_./+-]+$/.test(interpreter) ||
          (brew && under(linuxbrew, interpreter))))
    ) continue;
    if (!linkage.needed.every((name) => libraryNames.test(name))) continue;
    return executable;
  }
}

/** Find the stable native rustfmt and its exact runtime files for an empty jail. */
export async function discoverProjectRustfmt(signal?: AbortSignal) {
  if (Deno.build.os !== "linux") return;
  const installation = await stableRustRoot();
  if (!installation) return;
  const { root } = installation;
  const executable = "/tools/rust/bin/rustfmt";
  const mounts = new Map<string, string>();
  const vettedSystemPath = (path: string) =>
    systemLibDirs.some((base) => under(base, path));
  const vettedToolPath = async (path: string, executable = false) => {
    const file = await canonicalFile(path, (resolved) => resolved === path, executable);
    if (file && !((await Deno.stat(file)).mode! & 0o022)) return file;
  };

  async function add(host: string, jail: string): Promise<boolean> {
    if (mounts.has(jail)) return mounts.get(jail) === host;
    if (mounts.size >= 32) return false;
    signal?.throwIfAborted();
    const linkage = await elfLinkage(host, signal);
    if (!linkage) return false;
    mounts.set(jail, host);
    if (linkage.interpreter) {
      const path = linkage.interpreter;
      if (!/^\/(?:usr\/)?lib(?:64)?\/[a-zA-Z0-9_./+-]+$/.test(path) ||
        path.includes("/../")) return false;
      const loader = await canonicalFile(path, vettedSystemPath, true);
      if (!loader || !await add(loader, path)) return false;
    }
    for (const name of linkage.needed) {
      if (!libraryNames.test(name)) return false;
      if (/^(?:librustc_driver-|libLLVM.*rust-)/.test(name)) {
        const relative = join("lib", name);
        const file = await vettedToolPath(join(root, relative));
        if (!file || !await add(file, join("/tools/rust", relative))) return false;
      } else {
        let file: string | undefined;
        for (const base of systemLibDirs) {
          file = await canonicalFile(join(base, name), vettedSystemPath);
          if (file) break;
        }
        if (!file || !await add(file, join("/system", name))) return false;
      }
    }
    return true;
  }

  const rustfmt = await vettedToolPath(join(root, "bin/rustfmt"), true);
  if (!rustfmt || !await add(rustfmt, executable)) return;
  return { executable, mounts: [...mounts].map(([jail, host]) => ({ host, jail })) };
}

export async function discoverProjectToolchains(
  signal?: AbortSignal,
): Promise<ProjectToolchains> {
  if (Deno.build.os !== "linux") return {};
  const brew = await brewRoot();
  const [deno, go, esbuild, rust] = await Promise.all([
    discoverDeno(brew, signal),
    discoverGo(brew),
    discoverEsbuild(brew, signal),
    discoverRust(signal),
  ]);
  signal?.throwIfAborted();
  return { deno, go, esbuild, rust };
}
